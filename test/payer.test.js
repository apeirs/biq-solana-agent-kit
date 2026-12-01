import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, describe, test } from "node:test";
import { Connection, Keypair, PublicKey, SystemProgram, TransactionMessage, TransactionInstruction } from "@solana/web3.js";
import { KeypairWallet } from "solana-agent-kit";
import {
  API, BIQError, PAY_TO, USDC_MINT, assertPaymentMessage, associatedTokenAddress, biqGet, buildUrl, caps, checkQuote,
  sameResource, spentToday, toAtomic, usd, walletSigner,
} from "../src/payer.js";
import { FAKE_TX, FEE_PAYER, fakeRpc, fakeSeller, quote, tmpLedger } from "./helpers.js";

const URL_BRIEF = API + "/brief";
const solOption = (q) => q.accepts.find((a) => a.network.startsWith("solana:"));

describe("amounts and caps", () => {
  test("usd formats atomic USDC", () => {
    assert.equal(usd(10000n), "$0.01");
    assert.equal(usd("50000"), "$0.05");
    assert.equal(usd(1_000_000n), "$1.00");
    assert.equal(usd(12345n), "$0.012345");
  });
  test("toAtomic parses dollars exactly and rejects junk", () => {
    assert.equal(toAtomic("0.05", "x"), 50000n);
    assert.equal(toAtomic("1", "x"), 1_000_000n);
    for (const bad of ["-1", "0", "abc", "0.0000001", "1e3"]) assert.throws(() => toAtomic(bad, "x"), BIQError);
  });
  test("caps default to $0.05 per call and $1.00 per day, and per call never exceeds $1.00", () => {
    assert.deepEqual(caps({}, {}), { perCall: 50000n, daily: 1_000_000n });
    assert.equal(caps({ maxUsdPerCall: "5" }, {}).perCall, 1_000_000n);
    assert.equal(caps({}, { BIQ_MAX_USD_PER_CALL: "0.01" }).perCall, 10000n);
  });
});

describe("checkQuote pins", () => {
  const payer = Keypair.generate().publicKey.toBase58();
  const ok = () => quote(URL_BRIEF);
  test("accepts Blockchain IQ's real Solana option", () => {
    const a = checkQuote(ok(), URL_BRIEF, 50000n, payer);
    assert.equal(a.payTo, PAY_TO);
    assert.equal(a.asset, USDC_MINT);
  });
  const cases = {
    "x402 v1": (q) => (q.x402Version = 1),
    "another resource": (q) => (q.resource.url = API + "/networks"),
    "another payee": (q) => (solOption(q).payTo = Keypair.generate().publicKey.toBase58()),
    "another mint": (q) => (solOption(q).asset = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"),
    "another scheme": (q) => (solOption(q).scheme = "upto"),
    "price above cap": (q) => (solOption(q).amount = "50001"),
    "non-integer amount": (q) => (solOption(q).amount = "0.01"),
    "zero amount": (q) => (solOption(q).amount = "0"),
    "no fee payer": (q) => delete solOption(q).extra.feePayer,
    "our wallet as fee payer": (q) => (solOption(q).extra.feePayer = payer),
    "huge timeout": (q) => (solOption(q).maxTimeoutSeconds = 86400),
    "no Solana option": (q) => (q.accepts = q.accepts.filter((a) => !a.network.startsWith("solana:"))),
    "two Solana options": (q) => q.accepts.push({ ...solOption(q) }),
    "devnet instead of mainnet": (q) => (solOption(q).network = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"),
  };
  for (const [name, mutate] of Object.entries(cases)) {
    test(`refuses ${name}`, () => {
      const q = ok();
      mutate(q);
      assert.throws(() => checkQuote(q, URL_BRIEF, 50000n, payer), (e) => e instanceof BIQError && e.code === "QUOTE_REFUSED");
    });
  }
  test("refuses garbage", () => {
    for (const q of [null, "x", [], {}]) assert.throws(() => checkQuote(q, URL_BRIEF, 50000n, payer), BIQError);
  });
  test("resource match ignores query order but not values", () => {
    assert.ok(sameResource(API + "/event-risk?days=1&minImportance=3", API + "/event-risk?minImportance=3&days=1"));
    assert.ok(!sameResource(API + "/event-risk?days=1", API + "/event-risk?days=2"));
    assert.ok(!sameResource("https://evil.example/api/x402/v1/brief", URL_BRIEF));
    assert.equal(buildUrl("/x", { a: 1, b: undefined }), API + "/x?a=1");
  });
});

describe("daily ledger", () => {
  test("pending attempts count, provably failed ones are released, other days ignored", () => {
    const f = tmpLedger();
    const now = new Date("2026-12-01T12:00:00Z");
    const rows = [
      { id: "a", utc: "2026-12-01T01:00:00Z", status: "pending", atomic: "10000" },
      { id: "a", utc: "2026-12-01T01:00:01Z", status: "paid", tx: "x" },
      { id: "b", utc: "2026-12-01T02:00:00Z", status: "pending", atomic: "50000" },
      { id: "b", utc: "2026-12-01T02:00:01Z", status: "failed" },
      { id: "c", utc: "2026-12-01T03:00:00Z", status: "pending", atomic: "30000" },
      { id: "c", utc: "2026-12-01T03:00:01Z", status: "unknown" },
      { id: "d", utc: "2026-11-30T23:59:59Z", status: "pending", atomic: "990000" },
    ];
    fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join("\n") + "\n{torn");
    assert.equal(spentToday(f, now), 40000n);
  });
  test("a missing ledger is zero", () => assert.equal(spentToday(tmpLedger()), 0n));
});

describe("transaction inspection before signing", () => {
  const kp = Keypair.generate();
  const owner = kp.publicKey.toBase58();
  const accept = solOption(quote(URL_BRIEF));
  const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  const transfer = ({ amount = 10000n, dest = associatedTokenAddress(PAY_TO), decimals = 6 } = {}) => {
    const data = Buffer.alloc(10);
    data[0] = 12;
    data.writeBigUInt64LE(amount, 1);
    data[9] = decimals;
    return new TransactionInstruction({
      programId: TOKEN,
      keys: [
        { pubkey: new PublicKey(associatedTokenAddress(owner)), isSigner: false, isWritable: true },
        { pubkey: new PublicKey(USDC_MINT), isSigner: false, isWritable: false },
        { pubkey: new PublicKey(dest), isSigner: false, isWritable: true },
        { pubkey: kp.publicKey, isSigner: true, isWritable: false },
      ],
      data,
    });
  };
  const memo = new TransactionInstruction({ programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), keys: [], data: Buffer.from("abc") });
  const msg = (ixs, feePayer = FEE_PAYER) =>
    new TransactionMessage({ payerKey: new PublicKey(feePayer), recentBlockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", instructions: ixs }).compileToV0Message().serialize();

  test("passes the exact payment", () => {
    const s = assertPaymentMessage(msg([transfer(), memo]), { owner, accept });
    assert.equal(s.to, associatedTokenAddress(PAY_TO));
  });
  const bad = {
    "a different amount": () => msg([transfer({ amount: 10001n }), memo]),
    "a different destination": () => msg([transfer({ dest: associatedTokenAddress(Keypair.generate().publicKey.toBase58()) })]),
    "wrong decimals": () => msg([transfer({ decimals: 9 })]),
    "two transfers": () => msg([transfer(), transfer()]),
    "an extra SOL transfer": () => msg([transfer(), SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })]),
    "our wallet as fee payer": () => msg([transfer()], owner),
    "no transfer": () => msg([memo]),
  };
  for (const [name, build] of Object.entries(bad)) {
    test(`refuses ${name}`, () => {
      assert.throws(() => assertPaymentMessage(build(), { owner, accept }), (e) => e.code === "TX_REFUSED");
    });
  }
  test("the wallet adapter signs only after the check and returns a 64-byte signature", async () => {
    let signed = 0;
    const wallet = { publicKey: kp.publicKey, signTransaction: async (t) => (signed++, t.sign([kp]), t) };
    const sig = await walletSigner(wallet, (b) => assertPaymentMessage(b, { owner, accept })).signTransactions([{ messageBytes: msg([transfer()]) }]);
    assert.equal(sig[0][owner].length, 64);
    await assert.rejects(walletSigner(wallet, (b) => assertPaymentMessage(b, { owner, accept })).signTransactions([{ messageBytes: msg([transfer({ amount: 1n })]) }]), /refused to sign/);
    assert.equal(signed, 1);
  });
});

describe("biqGet end to end (fake seller, fake RPC, real @x402/svm transaction)", () => {
  let rpc;
  before(async () => (rpc = await fakeRpc()));
  after(() => rpc.close());
  const setup = (sellerOpts = {}, extra = {}) => {
    const kp = Keypair.generate();
    const wallet = new KeypairWallet(kp, rpc.url);
    const seller = fakeSeller({ payer: kp.publicKey.toBase58(), ...sellerOpts });
    const ledger = tmpLedger();
    const opts = { wallet, connection: new Connection(rpc.url), rpcUrl: rpc.url, fetch: seller.fetch, ledger, ...extra };
    return { kp, wallet, seller, ledger, opts };
  };
  const rows = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

  test("pays once and returns data plus a receipt", async () => {
    const { seller, ledger, opts, kp } = setup();
    const { data, receipt } = await biqGet("/brief", {}, opts);
    assert.deepEqual(data.data, { ok: true });
    assert.equal(receipt.tx, FAKE_TX);
    assert.equal(receipt.usd, "$0.01");
    assert.equal(receipt.payer, kp.publicKey.toBase58());
    assert.equal(receipt.explorer, `https://solscan.io/tx/${FAKE_TX}`);
    assert.deepEqual(seller.calls.map((c) => c.paid), [false, true]);
    assert.deepEqual(rows(ledger).map((r) => r.status), ["pending", "paid"]);
    assert.equal(spentToday(ledger), 10000n);
  });
  test("quoteOnly signs nothing and makes one request", async () => {
    const { seller, ledger, opts } = setup();
    const { data, receipt } = await biqGet("/brief", {}, { ...opts, quoteOnly: true });
    assert.equal(data, null);
    assert.equal(receipt.usd, "$0.01");
    assert.equal(seller.calls.length, 1);
    assert.deepEqual(rows(ledger), []);
  });
  test("a free resource is returned without paying", async () => {
    const { seller, opts } = setup({ mode: "free" });
    const { receipt } = await biqGet("/sample", {}, opts);
    assert.equal(receipt, null);
    assert.equal(seller.calls.length, 1);
  });
  test("an HTTP error before payment is reported as not charged", async () => {
    const { opts } = setup({ mode: "error-500" });
    await assert.rejects(biqGet("/brief", {}, opts), (e) => e.status === 500 && !e.charged && /not charged/.test(e.message));
  });
  test("a quote for another payee is refused before anything is signed", async () => {
    const evil = Keypair.generate().publicKey.toBase58();
    const { seller, ledger, opts } = setup({ quoteFor: (u) => quote(u, { payTo: evil }) });
    await assert.rejects(biqGet("/brief", {}, opts), /pinned Solana payee/);
    assert.equal(seller.calls.length, 1);
    assert.deepEqual(rows(ledger), []);
  });
  test("a price above the per-call cap is refused", async () => {
    const { seller, opts } = setup({ amount: "250000" });
    await assert.rejects(biqGet("/dashboards/solana", {}, opts), /above your cap of \$0.05/);
    assert.equal(seller.calls.length, 1);
  });
  test("a rejected payment is not retried and is released from the daily cap", async () => {
    const { seller, ledger, opts } = setup({ mode: "reject" });
    await assert.rejects(biqGet("/brief", {}, opts), (e) => e.code === "PAYMENT_REJECTED" && !e.charged && /insufficient_funds/.test(e.message));
    assert.equal(seller.calls.length, 2);
    assert.deepEqual(rows(ledger).map((r) => r.status), ["pending", "failed"]);
    assert.equal(spentToday(ledger), 0n);
  });
  test("a server error after settlement is reported as charged with the tx", async () => {
    const { ledger, opts } = setup({ mode: "paid-500" });
    await assert.rejects(biqGet("/brief", {}, opts), (e) => e.charged && e.tx === FAKE_TX && e.code === "PAID_BUT_FAILED");
    assert.equal(spentToday(ledger), 10000n);
  });
  test("the daily cap stops a call before signing", async () => {
    const { seller, opts } = setup({}, { maxUsdPerDay: "0.015" });
    await biqGet("/brief", {}, opts);
    await assert.rejects(biqGet("/brief", {}, opts), (e) => e.code === "DAILY_CAP");
    assert.equal(seller.calls.length, 3);
  });
  test("concurrent calls cannot both pass the daily cap", async () => {
    const { opts } = setup({}, { maxUsdPerDay: "0.01" });
    const r = await Promise.allSettled([biqGet("/brief", {}, opts), biqGet("/brief", {}, opts)]);
    assert.deepEqual(r.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(r.find((x) => x.status === "rejected").reason.code, "DAILY_CAP");
  });
  test("a wallet without enough USDC is told so before signing", async () => {
    const poor = await fakeRpc({ balance: 5000n });
    try {
      const { seller, opts } = setup({}, { connection: new Connection(poor.url), rpcUrl: poor.url });
      await assert.rejects(biqGet("/brief", {}, opts), (e) => e.code === "LOW_BALANCE" && /holds \$0.005 USDC/.test(e.message));
      assert.equal(seller.calls.length, 1);
    } finally {
      await poor.close();
    }
  });
  test("paying needs a wallet", async () => {
    const { opts } = setup();
    await assert.rejects(biqGet("/brief", {}, { ...opts, wallet: undefined }), (e) => e.code === "NO_WALLET");
  });
  test("the network error message never contains key material", async () => {
    const { opts, kp } = setup();
    const err = await biqGet("/brief", {}, { ...opts, fetch: async () => { throw new TypeError("fetch failed"); } }).catch((e) => e);
    assert.equal(err.code, "NETWORK");
    assert.ok(!err.message.includes(Buffer.from(kp.secretKey).toString("hex").slice(0, 16)));
  });
});
