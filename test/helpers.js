// Offline fixtures: a fake Solana RPC (local HTTP) and a fake Blockchain IQ seller (an injected fetch).
// The fake seller verifies the payment transaction the way a facilitator would before "settling".
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { API, NETWORK, PAY_TO, USDC_MINT, associatedTokenAddress } from "../src/payer.js";

export const FEE_PAYER = "BENrLoUbndxoNMUS5JXApGMtNykLjFXXixMtpDwDR9SP";
export const FAKE_TX = "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi8nzEvQh6fE3xYzN6rWm7kTqv7XLCBz1C5Hkk7oZpZ9Lmr";

export function tmpLedger() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "biq-test-")), "receipts.jsonl");
}

export function quote(url, overrides = {}, extraAccepts = []) {
  return {
    x402Version: 2,
    error: "Payment required",
    resource: { url, description: "fixture", mimeType: "application/json" },
    accepts: [
      { scheme: "exact", network: "eip155:8453", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } },
      { scheme: "exact", network: NETWORK, amount: "10000", asset: USDC_MINT, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { feePayer: FEE_PAYER }, ...overrides },
      ...extraAccepts,
    ],
  };
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

function verifyEd25519(pub, msg, sig) {
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(pub)]);
  return crypto.verify(null, Buffer.from(msg), crypto.createPublicKey({ key: spki, format: "der", type: "spki" }), Buffer.from(sig));
}

/** Checks a PAYMENT-SIGNATURE header like a facilitator would. Returns an error string or null. */
export function facilitatorCheck(header, expected) {
  const p = JSON.parse(Buffer.from(header, "base64").toString());
  if (p.x402Version !== 2 || p.accepted?.network !== NETWORK) return "bad payload envelope";
  const tx = VersionedTransaction.deserialize(Buffer.from(p.payload.transaction, "base64"));
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  if (keys[0] !== FEE_PAYER) return "fee payer";
  const i = keys.indexOf(expected.payer);
  if (!verifyEd25519(new PublicKey(expected.payer).toBytes(), tx.message.serialize(), tx.signatures[i])) return "payer signature invalid";
  if (tx.signatures[0].some((b) => b !== 0)) return "fee payer slot should be unsigned";
  const t = tx.message.compiledInstructions.find((ix) => keys[ix.programIdIndex] === "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  const data = Buffer.from(t.data);
  if (keys[t.accountKeyIndexes[2]] !== associatedTokenAddress(PAY_TO)) return "destination";
  if (data.readBigUInt64LE(1) !== BigInt(expected.amount)) return "amount";
  return null;
}

/**
 * A fake seller. `mode`: "ok" | "reject" | "paid-500" | "free" | "error-500" | "404-after-pay".
 * Records every request in `calls`.
 */
export function fakeSeller({ mode = "ok", payer, amount = "10000", quoteFor, body = { source: "Blockchain IQ", data: { ok: true } } } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const headers = init.headers || {};
    calls.push({ url, paid: Boolean(headers["PAYMENT-SIGNATURE"]) });
    const res = (status, b, h = {}) => new Response(typeof b === "string" ? b : JSON.stringify(b), { status, headers: h });
    if (mode === "free") return res(200, body);
    if (mode === "error-500") return res(500, { error: "upstream down" });
    const q = quoteFor ? quoteFor(url) : quote(url, { amount });
    if (!headers["PAYMENT-SIGNATURE"]) return res(402, q, { "PAYMENT-REQUIRED": b64(q) });
    const problem = facilitatorCheck(headers["PAYMENT-SIGNATURE"], { payer, amount });
    if (problem) return res(402, { error: problem }, { "PAYMENT-REQUIRED": b64({ ...q, error: "invalid payment: " + problem }) });
    if (mode === "reject") return res(402, {}, { "PAYMENT-REQUIRED": b64({ ...q, error: "insufficient_funds" }) });
    if (mode === "404-after-pay") return res(404, { error: "unknown wallet" });
    const settle = { "PAYMENT-RESPONSE": b64({ success: true, transaction: FAKE_TX, network: NETWORK, payer }) };
    if (mode === "paid-500") return res(500, { error: "boom" }, settle);
    return res(200, body, settle);
  };
  return { fetch, calls };
}

/** A local fake Solana RPC: the USDC mint account, a blockhash, and the payer's USDC balance. */
export async function fakeRpc({ balance = 1_000_000n } = {}) {
  const mint = Buffer.alloc(82);
  mint.writeUInt32LE(1, 0);
  mint.writeBigUInt64LE(10n ** 15n, 36);
  mint[44] = 6; // decimals
  mint[45] = 1; // initialized
  const methods = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const r = JSON.parse(raw);
      methods.push(r.method);
      const ctx = { context: { slot: 1, apiVersion: "2.0.0" } };
      let result;
      if (r.method === "getAccountInfo")
        result = { ...ctx, value: { data: [mint.toString("base64"), "base64"], executable: false, lamports: 1_000_000_000, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", rentEpoch: 0, space: 82 } };
      else if (r.method === "getLatestBlockhash") result = { ...ctx, value: { blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", lastValidBlockHeight: 3090 } };
      else if (r.method === "getTokenAccountsByOwner")
        result = {
          ...ctx,
          value: [
            {
              pubkey: Keypair.generate().publicKey.toBase58(),
              account: {
                data: { program: "spl-token", parsed: { type: "account", info: { mint: USDC_MINT, owner: r.params[0], tokenAmount: { amount: String(balance), decimals: 6, uiAmount: Number(balance) / 1e6, uiAmountString: String(Number(balance) / 1e6) }, state: "initialized", isNative: false } }, space: 165 },
                executable: false,
                lamports: 2039280,
                owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
                rentEpoch: 0,
                space: 165,
              },
            },
          ],
        };
      else return res.end(JSON.stringify({ jsonrpc: "2.0", id: r.id, error: { code: -32601, message: "not mocked" } }));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: r.id, result }));
    });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${server.address().port}`, methods, close: () => new Promise((ok) => server.close(ok)) };
}

export { API };
