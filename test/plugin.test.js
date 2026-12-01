import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import { KeypairWallet, SolanaAgentKit, executeAction } from "solana-agent-kit";
import BIQPlugin, { etToUtc, sellerVerdict, tradeGate } from "../src/index.js";
import { FAKE_TX, fakeRpc, fakeSeller, quote, tmpLedger } from "./helpers.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("trade gate", () => {
  test("US Eastern times convert across daylight saving", () => {
    assert.equal(new Date(etToUtc("2026-12-01", 10, 0)).toISOString(), "2026-12-01T15:00:00.000Z");
    assert.equal(new Date(etToUtc("2026-07-01", 8, 30)).toISOString(), "2026-07-01T12:30:00.000Z");
  });
  const now = Date.parse("2026-12-01T13:00:00Z"); // 08:00 ET
  test("WAIT when a high-importance release is inside the window", () => {
    const g = tradeGate([{ date: "2026-12-01", time: "10:00", title: "JOLTS", importance: 3 }], now, 6);
    assert.equal(g.verdict, "WAIT");
    assert.equal(g.blocking[0].when, "in 2h 00m");
  });
  test("WAIT for a release that landed under an hour ago", () => {
    assert.equal(tradeGate([{ date: "2026-12-01", time: "07:30", title: "x", importance: 3 }], now, 6).verdict, "WAIT");
  });
  test("GO with the next event named when the window is clear", () => {
    const g = tradeGate([{ date: "2026-12-02", time: "08:30", title: "CPI", importance: 3 }, { date: "2026-12-01", time: "09:00", title: "minor", importance: 2 }], now, 6);
    assert.equal(g.verdict, "GO");
    assert.equal(g.next.title, "CPI");
  });
  test("an untimed event blocks its whole ET day", () => {
    assert.equal(tradeGate([{ date: "2026-12-01", time: null, title: "index change", importance: 3 }], now, 1).verdict, "WAIT");
    assert.equal(tradeGate([{ date: "2026-12-02", time: null, title: "later", importance: 3 }], now, 1).verdict, "GO");
  });
});

describe("seller verdict", () => {
  const days = (n, g, up = 0.99) => Array.from({ length: n }, (_, i) => ({ day: `2026-11-${String(i + 1).padStart(2, "0")}`, grade: g, score: 100, rank: 6, uptime7d: up }));
  test("PASS for a steady grade A seller", () => assert.equal(sellerVerdict({ data: { days: days(30, "A") } }).verdict, "PASS"));
  test("AVOID for grade F", () => assert.equal(sellerVerdict({ data: { days: days(30, "F") } }).verdict, "AVOID"));
  test("CAUTION for low uptime or short history", () => {
    assert.equal(sellerVerdict({ data: { days: days(30, "A", 0.8) } }).verdict, "CAUTION");
    assert.equal(sellerVerdict({ data: { days: days(3, "A") } }).verdict, "CAUTION");
  });
});

describe("Solana Agent Kit plugin", () => {
  let rpc;
  before(async () => (rpc = await fakeRpc()));
  after(() => rpc.close());

  const makeAgent = (sellerOpts) => {
    const kp = Keypair.generate();
    const agent = new SolanaAgentKit(new KeypairWallet(kp, rpc.url), rpc.url, {}).use(BIQPlugin);
    const seller = fakeSeller({ payer: kp.publicKey.toBase58(), ...sellerOpts });
    BIQPlugin.configure({ fetch: seller.fetch, ledger: tmpLedger(), maxUsdPerCall: "0.05", maxUsdPerDay: "1.00" });
    return { agent, seller };
  };

  test("registers five actions and their methods", () => {
    const { agent } = makeAgent();
    assert.deepEqual(agent.actions.map((a) => a.name), ["BIQ_MARKET_BRIEF", "BIQ_NETWORK_ACTIVITY", "BIQ_TRADE_GATE", "BIQ_X402_SELLER_CHECK", "BIQ_SPEND_STATUS"]);
    for (const m of ["biqGet", "biqMarketBrief", "biqNetworkActivity", "biqTradeGate", "biqSellerCheck", "biqSpendStatus"]) assert.equal(typeof agent.methods[m], "function");
    for (const a of agent.actions) assert.ok(a.description.length > 40 && a.similes.length && a.examples.length);
  });
  test("BIQ_MARKET_BRIEF pays through the agent's own wallet", async () => {
    const body = { data: { asOf: "2026-12-01T00:00:00Z", coins: [{ symbol: "sol", price: 73.5, change24h: 2.9 }], events: [], flags: [] } };
    const { agent, seller } = makeAgent({ body });
    const r = await executeAction(agent.actions[0], agent, {});
    assert.equal(r.status, "success");
    assert.equal(r.tx, FAKE_TX);
    assert.equal(r.coins[0].symbol, "sol");
    assert.equal(seller.calls.length, 2);
  });
  test("quoteOnly returns the price and pays nothing", async () => {
    const { agent, seller } = makeAgent();
    const r = await executeAction(agent.actions.find((a) => a.name === "BIQ_TRADE_GATE"), agent, { quoteOnly: true, hours: 6 });
    assert.equal(r.price, "$0.01");
    assert.ok(seller.calls.every((c) => !c.paid));
    assert.match(seller.calls[0].url, /event-risk\?days=7&minImportance=3$/);
  });
  test("bad input is a validation error, not a payment", async () => {
    const { agent, seller } = makeAgent();
    const r = await executeAction(agent.actions.find((a) => a.name === "BIQ_TRADE_GATE"), agent, { hours: 500 });
    assert.equal(r.code, "VALIDATION_ERROR");
    assert.equal(seller.calls.length, 0);
  });
  test("seller check: an unknown payee is CAUTION and not charged", async () => {
    const { agent, seller } = makeAgent({ mode: "404-after-pay" });
    const r = await executeAction(agent.actions.find((a) => a.name === "BIQ_X402_SELLER_CHECK"), agent, { payTo: "473o2o4QaubXvvAFr9jikTCEirA6xhpzMSBxJpbTocLf" });
    assert.equal(r.verdict, "CAUTION");
    assert.match(r.reasons[0], /not charged/);
    assert.equal(seller.calls.filter((c) => c.paid).length, 1);
  });
  test("seller check probes the url for free, then falls back to the seller's other rail if the Solana payee is not indexed", async () => {
    const kp = Keypair.generate();
    const agent = new SolanaAgentKit(new KeypairWallet(kp, rpc.url), rpc.url, {}).use(BIQPlugin);
    const payer = kp.publicKey.toBase58();
    const history = { data: { days: Array.from({ length: 30 }, (_, i) => ({ day: `2026-11-${String(i + 1).padStart(2, "0")}`, grade: "A", score: 100, rank: 6, uptime7d: 0.99 })) } };
    const indexed = fakeSeller({ payer, body: history });
    const unknown = fakeSeller({ payer, mode: "404-after-pay" });
    const target = "https://seller.example/api/data";
    const probes = [];
    const fetch = async (url, init) => {
      if (url === target) {
        probes.push(init?.headers?.["PAYMENT-SIGNATURE"] ?? null);
        return new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(quote(target))).toString("base64") } });
      }
      return (new URL(url).searchParams.get("network").startsWith("solana:") ? unknown : indexed).fetch(url, init);
    };
    BIQPlugin.configure({ fetch, ledger: tmpLedger() });
    const r = await executeAction(agent.actions.find((a) => a.name === "BIQ_X402_SELLER_CHECK"), agent, { url: target });
    assert.equal(r.verdict, "PASS");
    assert.equal(r.network, "eip155:8453");
    assert.equal(r.notIndexed.length, 1);
    assert.equal(r.paid, "$0.01");
    assert.deepEqual(probes, [null]);
  });
  test("seller check needs a url or a payee", async () => {
    const { agent } = makeAgent();
    const r = await executeAction(agent.actions.find((a) => a.name === "BIQ_X402_SELLER_CHECK"), agent, {});
    assert.equal(r.status, "error");
    assert.equal(r.code, "BAD_INPUT");
  });
  test("an error after settlement surfaces the tx to the agent", async () => {
    const { agent } = makeAgent({ mode: "paid-500" });
    const r = await executeAction(agent.actions[0], agent, {});
    assert.equal(r.status, "error");
    assert.equal(r.code, "PAID_BUT_FAILED");
    assert.ok(r.message.includes(FAKE_TX));
  });
  test("BIQ_SPEND_STATUS reports balance, spend and caps for free", async () => {
    const { agent, seller } = makeAgent();
    await executeAction(agent.actions[0], agent, {});
    const r = await executeAction(agent.actions.find((a) => a.name === "BIQ_SPEND_STATUS"), agent, {});
    assert.equal(r.usdcBalance, "$1.00");
    assert.equal(r.spentToday, "$0.01");
    assert.equal(r.remainingToday, "$0.99");
    assert.equal(seller.calls.length, 2);
  });
});

describe("repository hygiene", () => {
  test("no committed file holds a keypair or private key", () => {
    let files;
    try {
      files = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
    } catch {
      files = [];
    }
    if (!files.length) return; // not a git checkout
    const keypairArray = /\[\s*(\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/;
    for (const f of files) {
      const text = fs.readFileSync(path.join(ROOT, f), "utf8");
      assert.ok(!keypairArray.test(text), `${f} looks like it holds a keypair`);
      assert.ok(!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text), `${f} holds a PEM private key`);
    }
  });
});
