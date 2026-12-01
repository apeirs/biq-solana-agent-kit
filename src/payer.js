// Pinned x402 payer for the Blockchain IQ API: USDC on Solana mainnet, x402 v2 "exact" scheme.
//
// One call:
//   1. GET the resource unpaid. 200 = free, returned as is. 402 = a price quote. Anything else
//      is an error and nothing is signed.
//   2. Check the quote against local pins: x402 v2, the exact resource URL we asked for, scheme
//      "exact" on Solana mainnet, Circle USDC, Blockchain IQ's Solana payee, a price at or under
//      the per-call cap, and today's spend plus this price at or under the daily cap.
//   3. Build the payment transaction with @x402/svm (Coinbase's reference x402 SVM client):
//      ComputeBudget + one SPL TransferChecked to the payee's USDC account + a memo, fee paid by
//      the facilitator. Before the agent's wallet signs, the message is decoded and checked
//      again: one transfer, pinned mint, the payee's token account, exactly the quoted amount,
//      and our wallet is not the fee payer. The wallet partially signs; nothing is broadcast here.
//   4. Retry the GET once with PAYMENT-SIGNATURE. 200 + PAYMENT-RESPONSE = paid; the settlement
//      signature is returned and logged. There is never a second payment attempt.
//
// The agent's wallet (any Solana Agent Kit BaseWallet) signs; the secret key never enters this file.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PublicKey, VersionedMessage, VersionedTransaction } from "@solana/web3.js";
import { ExactSvmScheme } from "@x402/svm/exact/client";

export const API = "https://www.blockchainiq.co/api/x402/v1";
export const NETWORK = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"; // Solana mainnet (CAIP-2)
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"; // Circle USDC on Solana
export const PAY_TO = "473o2o4QaubXvvAFr9jikTCEirA6xhpzMSBxJpbTocLf"; // Blockchain IQ (catalog paymentRails)
export const USDC_DECIMALS = 6;
export const HARD_MAX_ATOMIC = 1_000_000n; // no setting can raise one call above 1.00 USDC
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const UA = "biq-solana-agent-kit/1.0 (+https://github.com/apeirs/biq-solana-agent-kit)";

export class BIQError extends Error {
  /** `charged` says whether a payment settled before the failure. */
  constructor(message, { charged = false, status, code = "BIQ_ERROR", tx } = {}) {
    super(message);
    this.name = "BIQError";
    this.charged = charged;
    this.status = status;
    this.code = code;
    this.tx = tx;
  }
}

export function usd(atomic) {
  const n = BigInt(atomic);
  const whole = n / 1_000_000n;
  let frac = (n % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  if (frac.length < 2) frac = frac.padEnd(2, "0");
  return `$${whole}.${frac}`;
}

export function toAtomic(text, name) {
  const s = String(text).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new BIQError(`${name} must be a dollar amount like 0.05, got ${JSON.stringify(text)}`, { code: "BAD_CONFIG" });
  const [w, f = ""] = s.split(".");
  const atomic = BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, "0"));
  if (atomic <= 0n) throw new BIQError(`${name} must be above zero`, { code: "BAD_CONFIG" });
  return atomic;
}

/** Per-call and daily caps in atomic USDC. Defaults: $0.05 per call, $1.00 per UTC day. */
export function caps(opts = {}, env = process.env) {
  const perCall = toAtomic(opts.maxUsdPerCall ?? env.BIQ_MAX_USD_PER_CALL ?? "0.05", "maxUsdPerCall (BIQ_MAX_USD_PER_CALL)");
  const daily = toAtomic(opts.maxUsdPerDay ?? env.BIQ_MAX_USD_PER_DAY ?? "1.00", "maxUsdPerDay (BIQ_MAX_USD_PER_DAY)");
  return { perCall: perCall < HARD_MAX_ATOMIC ? perCall : HARD_MAX_ATOMIC, daily };
}

export function ledgerPath(opts = {}, env = process.env) {
  return opts.ledger ?? env.BIQ_LEDGER ?? path.join(os.homedir(), ".biq-x402", "solana-receipts.jsonl");
}

function readLedger(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw new BIQError(`cannot read the spend ledger ${file}: ${e.code}`, { code: "LEDGER" });
  }
  const rows = [];
  for (const line of text.split("\n")) {
    try {
      if (line.trim()) rows.push(JSON.parse(line));
    } catch {
      /* skip a torn line */
    }
  }
  return rows;
}

/**
 * Atomic USDC committed today (UTC). Every payment attempt counts from the moment it is sent;
 * only an attempt that ended provably uncharged ("failed") is released.
 */
export function spentToday(file, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  const failed = new Set();
  const attempts = [];
  for (const r of readLedger(file)) {
    if (r.status === "failed") failed.add(r.id);
    else if (r.status === "pending" && String(r.utc || "").startsWith(day)) attempts.push(r);
  }
  return attempts.filter((r) => !failed.has(r.id)).reduce((s, r) => s + BigInt(r.atomic || 0), 0n);
}

export function appendLedger(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(row) + "\n");
}

export function buildUrl(p, params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null) q.append(k, String(v));
  const qs = q.toString();
  return API + p + (qs ? "?" + qs : "");
}

/** True if two URLs name the same resource (query order ignored). */
export function sameResource(a, b) {
  let ua, ub;
  try {
    ua = new URL(a);
    ub = new URL(b);
  } catch {
    return false;
  }
  const norm = (u) => [...u.searchParams.entries()].map(([k, v]) => k + "=" + v).sort().join("&");
  return (
    ua.protocol === ub.protocol &&
    ua.host.toLowerCase() === ub.host.toLowerCase() &&
    ua.pathname.replace(/\/+$/, "") === ub.pathname.replace(/\/+$/, "") &&
    norm(ua) === norm(ub)
  );
}

export function decodeHeader(value) {
  if (!value) return null;
  try {
    const v = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

function isPubkey(s) {
  try {
    return typeof s === "string" && new PublicKey(s).toBase58() === s;
  } catch {
    return false;
  }
}

/** Validates an unpaid 402 quote; returns the one Solana USDC option we may pay. Throws BIQError otherwise. */
export function checkQuote(quote, url, maxAtomic, payer) {
  const refuse = (m) => {
    throw new BIQError("refused: " + m, { code: "QUOTE_REFUSED" });
  };
  if (!quote || typeof quote !== "object" || quote.x402Version !== 2) refuse("the 402 quote is not x402 version 2");
  const res = quote.resource;
  if (!res || typeof res !== "object" || !sameResource(String(res.url ?? ""), url))
    refuse("the 402 quote is for a different resource than the one requested");
  const sol = (Array.isArray(quote.accepts) ? quote.accepts : []).filter((a) => a && typeof a === "object" && a.network === NETWORK);
  if (sol.length !== 1) refuse("the quote has no single USDC-on-Solana option");
  const a = sol[0];
  if (a.scheme !== "exact") refuse(`scheme ${JSON.stringify(a.scheme)} is not "exact"`);
  if (a.asset !== USDC_MINT) refuse(`asset ${a.asset} is not Circle USDC on Solana (${USDC_MINT})`);
  if (a.payTo !== PAY_TO) refuse(`payee ${a.payTo} is not Blockchain IQ's pinned Solana payee ${PAY_TO}`);
  if (typeof a.amount !== "string" || !/^\d+$/.test(a.amount) || BigInt(a.amount) <= 0n) refuse("the quoted amount is not a positive integer");
  if (BigInt(a.amount) > maxAtomic)
    refuse(`price ${usd(a.amount)} is above your cap of ${usd(maxAtomic)} per call (raise maxUsdPerCall / BIQ_MAX_USD_PER_CALL to allow it)`);
  const t = a.maxTimeoutSeconds;
  if (!Number.isInteger(t) || t < 1 || t > 600) refuse("the quote's maxTimeoutSeconds is out of range");
  const feePayer = a.extra?.feePayer;
  if (!isPubkey(feePayer)) refuse("the quote names no valid facilitator fee payer (extra.feePayer)");
  if (payer && feePayer === payer) refuse("the quote asks our own wallet to be the fee payer");
  if ([PAY_TO, USDC_MINT].includes(feePayer)) refuse("the quote's fee payer is the payee or the mint");
  return a;
}

export function associatedTokenAddress(owner, mint = USDC_MINT) {
  return PublicKey.findProgramAddressSync(
    [new PublicKey(owner).toBuffer(), new PublicKey(TOKEN_PROGRAM).toBuffer(), new PublicKey(mint).toBuffer()],
    new PublicKey(ATA_PROGRAM),
  )[0].toBase58();
}

/**
 * Decodes the transaction message the wallet is about to sign and refuses anything but the
 * payment the quote describes. Returns a short summary. Throws BIQError.
 */
export function assertPaymentMessage(messageBytes, { owner, accept }) {
  const refuse = (m) => {
    throw new BIQError("refused to sign: " + m, { code: "TX_REFUSED" });
  };
  let msg;
  try {
    msg = VersionedMessage.deserialize(Uint8Array.from(messageBytes));
  } catch {
    refuse("the payment transaction does not decode");
  }
  if (msg.addressTableLookups?.length) refuse("the payment transaction uses address lookup tables");
  const keys = msg.staticAccountKeys.map((k) => k.toBase58());
  if (keys[0] !== accept.extra.feePayer) refuse("the fee payer is not the quote's facilitator");
  if (keys[0] === owner) refuse("our wallet would pay the network fee");
  const ownerIndex = keys.indexOf(owner);
  if (ownerIndex < 0 || ownerIndex >= msg.header.numRequiredSignatures) refuse("our wallet is not a signer of this transaction");
  const source = associatedTokenAddress(owner, accept.asset);
  const dest = associatedTokenAddress(accept.payTo, accept.asset);
  let transfers = 0;
  for (const ix of msg.compiledInstructions) {
    const prog = keys[ix.programIdIndex];
    const accts = ix.accountKeyIndexes.map((i) => keys[i]);
    const data = Buffer.from(ix.data);
    if (prog === COMPUTE_BUDGET_PROGRAM) {
      // 2 = SetComputeUnitLimit, 3 = SetComputeUnitPrice; cap the priority fee the facilitator pays
      if (data[0] === 3 && data.length >= 9 && data.readBigUInt64LE(1) > 5_000_000n) refuse("compute unit price is unreasonable");
      if (data[0] !== 2 && data[0] !== 3) refuse("unexpected compute budget instruction");
      continue;
    }
    if (prog === MEMO_PROGRAM) {
      if (accts.length) refuse("the memo instruction carries accounts");
      continue;
    }
    if (prog === TOKEN_PROGRAM) {
      // TransferChecked: [12, amount u64 LE, decimals u8]; accounts: source, mint, destination, authority
      if (data.length !== 10 || data[0] !== 12) refuse("a token instruction other than TransferChecked");
      if (accts[0] !== source) refuse("the transfer does not come from our USDC account");
      if (accts[1] !== USDC_MINT) refuse("the transfer is not USDC");
      if (accts[2] !== dest) refuse("the transfer does not go to Blockchain IQ's USDC account");
      if (accts[3] !== owner) refuse("the transfer authority is not our wallet");
      if (data.readBigUInt64LE(1) !== BigInt(accept.amount)) refuse("the transfer amount differs from the quote");
      if (data[9] !== USDC_DECIMALS) refuse("the transfer decimals are not USDC's");
      transfers++;
      continue;
    }
    refuse(`unexpected program ${prog} in the payment transaction`);
  }
  if (transfers !== 1) refuse("the payment transaction must hold exactly one transfer");
  return { from: source, to: dest, amount: accept.amount, feePayer: keys[0] };
}

/**
 * Adapts a Solana Agent Kit wallet (web3.js BaseWallet) to the @solana/kit signer @x402/svm uses.
 * `check(messageBytes)` runs before the wallet is asked to sign.
 */
export function walletSigner(wallet, check) {
  const owner = wallet.publicKey.toBase58();
  return Object.freeze({
    address: owner,
    async signTransactions(transactions) {
      const out = [];
      for (const tx of transactions) {
        check?.(tx.messageBytes);
        const message = VersionedMessage.deserialize(Uint8Array.from(tx.messageBytes));
        const signed = await wallet.signTransaction(new VersionedTransaction(message));
        const i = message.staticAccountKeys.findIndex((k) => k.toBase58() === owner);
        const sig = signed?.signatures?.[i];
        if (!sig || sig.length !== 64 || sig.every((b) => b === 0)) throw new BIQError("the agent wallet did not sign the payment", { code: "SIGN_FAILED" });
        out.push(Object.freeze({ [owner]: Uint8Array.from(sig) }));
      }
      return out;
    },
  });
}

/** USDC (atomic) held by `owner` on Solana, or null if the RPC cannot say. */
export async function usdcBalance(connection, owner) {
  try {
    const r = await connection.getParsedTokenAccountsByOwner(new PublicKey(owner), { mint: new PublicKey(USDC_MINT) });
    return r.value.reduce((s, a) => s + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n);
  } catch {
    return null;
  }
}

async function http(fetchImpl, url, headers, timeoutMs) {
  let r;
  try {
    r = await fetchImpl(url, { headers: { "User-Agent": UA, Accept: "application/json", ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    return { error: e?.name === "TimeoutError" ? "timed out" : e?.cause?.code || e?.message || String(e) };
  }
  const body = await r.text().catch(() => "");
  return { status: r.status, headers: r.headers, body };
}

function errorText(body) {
  try {
    const d = JSON.parse(body);
    return String(d.error ?? d.message ?? JSON.stringify(d)).slice(0, 300);
  } catch {
    return String(body).slice(0, 300);
  }
}

function parseJson(body, what) {
  try {
    return JSON.parse(body);
  } catch {
    throw new BIQError(`${what} returned a body that is not JSON`, { code: "BAD_RESPONSE" });
  }
}

let queue = Promise.resolve();
/** Runs payments one at a time in this process, so two concurrent calls cannot both pass the daily cap. */
function serial(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

/**
 * GET one Blockchain IQ resource, paying for it in Solana USDC if it is paid.
 *
 * opts: wallet (BaseWallet, required to pay), connection (web3.js Connection, for balance check
 *       and RPC url), rpcUrl, quoteOnly, maxUsdPerCall, maxUsdPerDay, ledger, fetch, timeoutMs.
 * Returns { data, receipt } — receipt is null for a free resource; with quoteOnly it is
 * { quoteOnly: true, url, atomic, usd } and nothing is signed.
 */
export function biqGet(p, params, opts = {}) {
  return opts.quoteOnly ? biqGetInner(p, params, opts) : serial(() => biqGetInner(p, params, opts));
}

async function biqGetInner(p, params, opts) {
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const url = buildUrl(p, params);
  const first = await http(fetchImpl, url, {}, timeoutMs);
  if (first.error) throw new BIQError(`network error reaching ${new URL(url).host}: ${first.error} (not charged)`, { code: "NETWORK" });
  if (first.status === 200) return { data: parseJson(first.body, p), receipt: null };
  if (first.status !== 402)
    throw new BIQError(`HTTP ${first.status} from ${p}: ${errorText(first.body)} (not charged)`, { status: first.status, code: "HTTP_" + first.status });

  const quote = decodeHeader(first.headers.get("payment-required")) ?? (first.body.startsWith("{") ? parseJson(first.body, p) : null);
  const { perCall, daily } = caps(opts);
  const owner = opts.wallet?.publicKey?.toBase58?.();
  const accept = checkQuote(quote, url, perCall, owner);
  const amount = BigInt(accept.amount);
  if (opts.quoteOnly) return { data: null, receipt: { quoteOnly: true, url, atomic: accept.amount, usd: usd(amount), network: NETWORK, payTo: PAY_TO } };

  if (!owner) throw new BIQError("no wallet: pass the agent's wallet to pay (agent.wallet)", { code: "NO_WALLET" });
  const ledger = ledgerPath(opts);
  const today = spentToday(ledger);
  if (today + amount > daily)
    throw new BIQError(`refused: ${usd(today)} already committed today; ${usd(amount)} more would pass the daily cap of ${usd(daily)} (maxUsdPerDay / BIQ_MAX_USD_PER_DAY)`, {
      code: "DAILY_CAP",
    });
  if (opts.connection) {
    const bal = await usdcBalance(opts.connection, owner);
    if (bal !== null && bal < amount)
      throw new BIQError(`wallet ${owner} holds ${usd(bal)} USDC on Solana; this call costs ${usd(amount)}. Fund it with USDC on Solana (no SOL needed: the facilitator pays the fee)`, {
        code: "LOW_BALANCE",
      });
  }

  const signer = walletSigner(opts.wallet, (bytes) => assertPaymentMessage(bytes, { owner, accept }));
  const scheme = new ExactSvmScheme(signer, { rpcUrl: opts.rpcUrl ?? opts.connection?.rpcEndpoint, transactionVersions: [0] });
  let partial;
  try {
    partial = await scheme.createPaymentPayload(2, accept);
  } catch (e) {
    if (e instanceof BIQError) throw e;
    throw new BIQError(`could not build the payment: ${e?.message ?? e} (not charged)`, { code: "BUILD_FAILED" });
  }
  const payment = { x402Version: 2, resource: quote.resource, accepted: accept, payload: partial.payload };
  const header = Buffer.from(JSON.stringify(payment)).toString("base64");

  const id = randomUUID();
  const base = { id, url, atomic: accept.amount, usd: usd(amount), network: NETWORK, payer: owner };
  appendLedger(ledger, { ...base, utc: new Date().toISOString(), status: "pending" });
  const second = await http(fetchImpl, url, { "PAYMENT-SIGNATURE": header }, timeoutMs);
  if (second.error) {
    appendLedger(ledger, { id, utc: new Date().toISOString(), status: "unknown", error: second.error });
    throw new BIQError(
      `network error after sending the payment (${second.error}); it may have settled. Check ${owner} on https://solscan.io before retrying; it counts against today's cap`,
      { code: "UNKNOWN_SETTLEMENT" },
    );
  }
  const settled = decodeHeader(second.headers.get("payment-response")) ?? decodeHeader(second.headers.get("x-payment-response")) ?? {};
  const tx = settled.success && typeof settled.transaction === "string" && settled.transaction ? settled.transaction : null;
  if (second.status !== 200) {
    const detail = decodeHeader(second.headers.get("payment-required"))?.error ?? errorText(second.body);
    appendLedger(ledger, { id, utc: new Date().toISOString(), status: tx ? "paid" : "failed", tx, error: second.status });
    throw new BIQError(`HTTP ${second.status} after payment: ${detail} (${tx ? "charged, tx " + tx : "not charged"})`, {
      charged: Boolean(tx),
      status: second.status,
      code: tx ? "PAID_BUT_FAILED" : "PAYMENT_REJECTED",
      tx,
    });
  }
  const receipt = { ...base, utc: new Date().toISOString(), tx, explorer: tx ? `https://solscan.io/tx/${tx}` : null };
  appendLedger(ledger, { ...receipt, status: "paid" });
  let data;
  try {
    data = JSON.parse(second.body);
  } catch {
    throw new BIQError(`paid ${usd(amount)} (tx ${tx}) but the response is not JSON`, { charged: true, code: "PAID_BUT_FAILED", tx });
  }
  return { data, receipt };
}
