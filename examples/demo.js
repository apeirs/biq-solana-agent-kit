#!/usr/bin/env node
// Runs the plugin through a real SolanaAgentKit agent, without an LLM.
//
//   npm run demo                                   free: live prices of every action, nothing signed
//   npm run demo -- --pay brief                    one paid call: market brief, $0.01 USDC on Solana
//   npm run demo -- --pay network                  Solana network activity, $0.03
//   npm run demo -- --pay seller --url <x402 url>  vet an x402 seller before paying it, $0.05
//   npm run demo -- --pre-swap                     the agent decides whether to swap now: brief + trade gate, $0.06
//
// The wallet is a Solana CLI keypair file, given by path only: BIQ_SOLANA_KEYPAIR=path or --keypair path.
import fs from "node:fs";
import os from "node:os";
import { Keypair } from "@solana/web3.js";
import { KeypairWallet, SolanaAgentKit, executeAction } from "solana-agent-kit";
import BIQPlugin, { BIQError } from "../src/index.js";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? "") : undefined;
};
const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";

function loadKeypair(file) {
  const p = file.replace(/^~(?=\/)/, os.homedir());
  let raw;
  try {
    raw = fs.readFileSync(p, "utf8");
  } catch (e) {
    throw new BIQError(`cannot read the keypair file (${e.code})`, { code: "NO_WALLET" });
  }
  try {
    const bytes = JSON.parse(raw);
    if (!Array.isArray(bytes) || bytes.length !== 64) throw new Error();
    return Keypair.fromSecretKey(Uint8Array.from(bytes));
  } catch {
    throw new BIQError("the keypair file is not a Solana CLI keypair (a JSON array of 64 numbers)", { code: "NO_WALLET" });
  }
}

function makeAgent(needWallet) {
  const file = flag("--keypair") || process.env.BIQ_SOLANA_KEYPAIR;
  if (!file && needWallet)
    throw new BIQError("paid calls need a wallet: set BIQ_SOLANA_KEYPAIR to a Solana CLI keypair file holding a little USDC (no SOL needed)", { code: "NO_WALLET" });
  // Quotes sign nothing, so without a keypair the demo uses a throwaway one.
  const kp = file ? loadKeypair(file) : Keypair.generate();
  const agent = new SolanaAgentKit(new KeypairWallet(kp, RPC), RPC, {}).use(BIQPlugin);
  return { agent, hasWallet: Boolean(file) };
}

const act = (agent, name) => agent.actions.find((a) => a.name === name);

async function run(agent, name, input) {
  const r = await executeAction(act(agent, name), agent, input);
  if (r.status !== "success") throw new BIQError(`${name}: ${r.message}`, { code: r.code, charged: r.code === "PAID_BUT_FAILED" });
  if (r.tx) console.error(`[x402] ${name}: paid ${r.paid} USDC on Solana | tx ${r.tx} | ${r.explorer}`);
  return r;
}

const fmtPct = (v) => (typeof v === "number" ? (v >= 0 ? "+" : "") + v.toFixed(2) + "%" : "n/a");

function printBrief(r) {
  console.log(`Market brief, as of ${r.asOf}`);
  const price = (v) => (typeof v !== "number" ? "n/a" : v.toLocaleString("en-US", { maximumFractionDigits: v < 10 ? 4 : 2 }));
  for (const c of r.coins || []) console.log(`  ${c.symbol.toUpperCase().padEnd(4)} $${price(c.price).padStart(10)}  24h ${fmtPct(c.change24h).padStart(7)}  7d ${fmtPct(c.change7d).padStart(7)}`);
  for (const f of r.flags || []) console.log(`  flag: ${f}`);
}

async function main() {
  const pay = flag("--pay");
  const preSwap = args.includes("--pre-swap");
  const { agent, hasWallet } = makeAgent(Boolean(pay || preSwap));
  console.log(`agent wallet ${agent.wallet.publicKey.toBase58()}${hasWallet ? "" : " (throwaway: quotes only)"}`);

  if (!pay && !preSwap) {
    console.log("Live prices (free 402 quotes, nothing signed):");
    const probes = [
      ["BIQ_MARKET_BRIEF", {}],
      ["BIQ_NETWORK_ACTIVITY", { chain: "solana" }],
      ["BIQ_TRADE_GATE", { hours: 6 }],
      ["BIQ_X402_SELLER_CHECK", { payTo: "473o2o4QaubXvvAFr9jikTCEirA6xhpzMSBxJpbTocLf" }],
    ];
    for (const [name, input] of probes) {
      const r = await run(agent, name, { ...input, quoteOnly: true });
      console.log(`  ${name.padEnd(22)} ${r.price} USDC on ${r.network} -> ${r.payTo}`);
    }
    if (hasWallet) console.log(JSON.stringify(await run(agent, "BIQ_SPEND_STATUS", {}), null, 2));
    console.log("Pay for one: npm run demo -- --pay brief   (needs BIQ_SOLANA_KEYPAIR)");
    return 0;
  }

  if (preSwap) {
    // The story: the agent wants to swap SOL now. It checks its budget, buys a brief and the event calendar, then decides.
    const budget = await run(agent, "BIQ_SPEND_STATUS", {});
    console.log(`budget: ${budget.usdcBalance} USDC in wallet, ${budget.remainingToday} left today (cap ${budget.dailyCap})`);
    const brief = await run(agent, "BIQ_MARKET_BRIEF", {});
    printBrief(brief);
    const gate = await run(agent, "BIQ_TRADE_GATE", { hours: Number(flag("--hours") || 6) });
    const sol = (brief.coins || []).find((c) => c.symbol === "sol");
    const why = [];
    if (gate.verdict === "WAIT") why.push(...gate.blocking.map((b) => `${b.title} (${b.when})`));
    if (sol && typeof sol.change24h === "number" && Math.abs(sol.change24h) >= 8) why.push(`SOL moved ${fmtPct(sol.change24h)} in 24h`);
    console.log(why.length ? `DECISION: HOLD the swap. ${why.join("; ")}` : `DECISION: SWAP OK. No high-importance event in the next ${gate.windowHours}h${gate.next ? `; next: ${gate.next.title} (${gate.next.when})` : ""}.`);
    console.log("(demo only: no swap is sent)");
    return 0;
  }

  if (pay === "brief") printBrief(await run(agent, "BIQ_MARKET_BRIEF", {}));
  else if (pay === "network") {
    const r = await run(agent, "BIQ_NETWORK_ACTIVITY", { chain: flag("--chain") || "solana" });
    console.log(`${r.title} (refreshed ${r.refreshedAt})`);
    for (const m of r.metrics) console.log(`  ${m.title.padEnd(32)} ${String(m.latest).padStart(16)} ${m.unit || ""}  7d ${fmtPct(m.change7dPct)}`);
  } else if (pay === "gate") console.log(JSON.stringify(await run(agent, "BIQ_TRADE_GATE", { hours: Number(flag("--hours") || 6) }), null, 2));
  else if (pay === "seller") {
    const url = flag("--url");
    const r = await run(agent, "BIQ_X402_SELLER_CHECK", url ? { url } : { payTo: flag("--payto"), network: flag("--network") });
    console.log(`${r.verdict}: payee ${r.payTo} on ${r.network}; grade ${r.grade ?? "n/a"}, score ${r.score ?? "n/a"}, rank ${r.rank ?? "n/a"}`);
    if (r.uptime7d != null) console.log(`  7-day uptime ${Math.round(r.uptime7d * 100)}%, ${r.daysOfHistory} day(s) of history`);
    for (const x of r.notIndexed || []) console.log(`  not indexed (free 404, not charged): ${x}`);
    for (const x of r.reasons || []) console.log(`  - ${x}`);
  } else throw new BIQError(`unknown --pay ${JSON.stringify(pay)}: use brief, network, gate or seller`, { code: "BAD_INPUT" });
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`error: ${e.message}`);
    process.exit(e.charged ? 1 : 2);
  },
);
