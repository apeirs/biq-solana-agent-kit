# biq-solana-agent-kit

A [Solana Agent Kit](https://github.com/sendaifun/solana-agent-kit) plugin that lets a Solana agent buy its own
market intelligence from [Blockchain IQ](https://www.blockchainiq.co) and pay for it itself: per call, over
[x402](https://x402.org), in **USDC on Solana**, signed by the agent's own wallet. No API key, no account,
and no SOL needed, because the x402 facilitator pays the network fee.

The agent can then answer questions like these before it spends money:

| Action | Question it answers | Blockchain IQ resource | Price |
|---|---|---|---|
| `BIQ_MARKET_BRIEF` | What is the market doing right now? BTC/ETH/SOL/XRP moves, events in the next 48 h, risk flags | `/brief` | $0.01 |
| `BIQ_NETWORK_ACTIVITY` | Is Solana (or any of 21 chains) getting busier or quieter this week? | `/network/{chain}` | $0.03 |
| `BIQ_TRADE_GATE` | Is a CPI, jobs, FOMC or other high-importance release about to land? **GO** or **WAIT** | `/event-risk` | $0.05 |
| `BIQ_X402_SELLER_CHECK` | Is this x402 endpoint I'm about to pay a conforming seller? **PASS**, **CAUTION** or **AVOID** | `/x402-seller-history` | $0.05 |
| `BIQ_SPEND_STATUS` | How much USDC do I hold, how much have I spent today, what is left under my caps? | none (local + RPC) | free |

Every paid action takes `quoteOnly: true`, which returns the live price and signs nothing.

## Quickstart (about 5 minutes, $0.01)

Needs Node.js 20.10+ and git. For the paid call you need a Solana CLI keypair file whose wallet holds at least
$0.01 of USDC on Solana (no SOL needed). Use a small, dedicated wallet.

```bash
git clone https://github.com/apeirs/biq-solana-agent-kit
cd biq-solana-agent-kit
npm install

npm test                      # 62 offline tests: no network, nothing paid

npm run demo                  # free: live prices of every action from real 402 quotes, nothing signed

export BIQ_SOLANA_KEYPAIR=~/.config/solana/id.json   # path to your keypair file; the key is never printed
npm run demo -- --pay brief   # the paid call: $0.01 USDC on Solana
```

The paid call prints its settlement transaction, then the brief (real output from a fresh clone, 2026-12-01):

```
agent wallet 6wwcSGHpPouSuouu6Mk5h8ANGYP5Lx4LTSzWUyPyiUDu
[x402] BIQ_MARKET_BRIEF: paid $0.01 USDC on Solana | tx 5GLNJjf8UZFrKKeQi3U6LZRXihksTYKYDwNpWUKmPqrm6jRscA8qHJEJH7XHasiseg4HBGdQxCS4p5xYSUD9yvxe | https://solscan.io/tx/5GLNJjf8UZFrKKeQi3U6LZRXihksTYKYDwNpWUKmPqrm6jRscA8qHJEJH7XHasiseg4HBGdQxCS4p5xYSUD9yvxe
Market brief, as of 2026-12-01T15:44:32.805Z
  BTC  $ 60,858.69  24h  +3.05%  7d  +1.52%
  ETH  $  1,695.56  24h  +3.55%  7d  +0.89%
  SOL  $     73.15  24h  +3.53%  7d  +5.07%
  XRP  $    0.9522  24h  +2.10%  7d  +3.11%
```

Node may print `bigint: Failed to load bindings, pure JS will be used`. That comes from a dependency of
`@solana/web3.js` when npm skips its native build; it is harmless.

## The pre-swap check

The demo's main scenario is an agent that wants to swap SOL now. It checks its budget for free, buys the brief
and the event calendar, and decides ($0.06):

```
$ npm run demo -- --pre-swap
budget: $0.99 USDC in wallet, $0.29 left today (cap $0.30)
[x402] BIQ_MARKET_BRIEF: paid $0.01 USDC on Solana | tx 4ZDdEBwbHgCpi28Yj8kR1Fsi5pPwK9p6J5wDPJyjSUxr7XmMjrs6XxXXrvPDqEVYq8VrQr4tK56kUnNMMUgMnNMZ | ...
Market brief, as of 2026-12-01T15:41:06.416Z
  SOL  $     73.02  24h  +3.35%  7d  +4.89%
  ...
[x402] BIQ_TRADE_GATE: paid $0.05 USDC on Solana | tx 337jh2ybgExiakPKpwddnhYfDsbypak6YxJT3fCgkWcs9cZD77zUFfCVZ2tijgTuPAx4zMNHq9CbWdF1mzZkkddf | ...
DECISION: SWAP OK. No high-importance event in the next 6h.
(demo only: no swap is sent)
```

Other demo calls:

```bash
npm run demo -- --pay network                 # $0.03  Solana's weekly activity: transactions, fees, token transfers...
npm run demo -- --pay gate --hours 12         # $0.05  GO / WAIT with the blocking events
npm run demo -- --pay seller --url https://www.blockchainiq.co/api/x402/v1/brief    # $0.05
# PASS: payee 0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e on eip155:8453; grade A, score 100, rank 6
```

The seller check reads the target's 402 quote for free, then looks its payee up in Blockchain IQ's x402
Conformance Index. It tries the seller's Solana payee first; an unknown payee answers 404 and is not charged,
so it falls through to the seller's other rails until one is indexed.

## Use it in your agent

```js
import { KeypairWallet, SolanaAgentKit, createLangchainTools, executeAction } from "solana-agent-kit";
import BIQPlugin from "biq-solana-agent-kit";

const agent = new SolanaAgentKit(new KeypairWallet(keypair, rpcUrl), rpcUrl, {}).use(BIQPlugin);

// From code:
const gate = await agent.methods.biqTradeGate(agent, { hours: 6 });          // { verdict: "GO" | "WAIT", blocking, next, tx, ... }
// As an action (what an LLM tool call runs):
const brief = await executeAction(agent.actions.find((a) => a.name === "BIQ_MARKET_BRIEF"), agent, {});
// As LLM tools, alongside the kit's own actions:
const tools = createLangchainTools(agent, agent.actions);
```

The plugin pays with `agent.wallet`, so it works with any Solana Agent Kit wallet (keypair, or an embedded
wallet that implements `signTransaction`). The secret key never reaches this code.

Optional settings, by code or environment:

| `BIQPlugin.configure({...})` | Environment | Default |
|---|---|---|
| `maxUsdPerCall` | `BIQ_MAX_USD_PER_CALL` | `0.05` (hard ceiling $1.00) |
| `maxUsdPerDay` | `BIQ_MAX_USD_PER_DAY` | `1.00` per UTC day |
| `ledger` | `BIQ_LEDGER` | `~/.biq-x402/solana-receipts.jsonl` |
| `rpcUrl` | `SOLANA_RPC_URL` (demo) | the agent's RPC |

## How a payment is made, and what it refuses

1. **Ask unpaid.** GET the resource. 200 = free, returned as is. Any status but 402 is an error and nothing is signed.
2. **Check the quote against local pins** ([`src/payer.js`](src/payer.js)): x402 version 2; the quote's resource URL is
   exactly the one requested; exactly one option on Solana mainnet (`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`);
   scheme `exact`; asset Circle USDC (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`); payee Blockchain IQ's
   published Solana address (`473o2o4QaubXvvAFr9jikTCEirA6xhpzMSBxJpbTocLf`); price at or under the per-call cap;
   today's committed spend plus this price at or under the daily cap; a valid facilitator fee payer that is not
   our wallet; enough USDC in the wallet.
3. **Build the transaction with Coinbase's reference x402 SVM client** (`@x402/svm`): compute budget, one SPL
   `TransferChecked` to the payee's USDC account, a memo, the facilitator as fee payer.
4. **Inspect before signing.** The wallet adapter decodes the message and refuses anything else: no lookup tables,
   no other programs, exactly one transfer, from our USDC account, of the pinned mint, to the payee's USDC account,
   for exactly the quoted amount with 6 decimals, and our wallet is not the fee payer. Only then does
   `agent.wallet` partially sign. Nothing is broadcast by the agent; the facilitator settles it.
5. **Pay once.** Retry the GET once with `PAYMENT-SIGNATURE`. 200 + `PAYMENT-RESPONSE` = paid, and the settlement
   signature comes back. There is no second payment attempt, ever. Payments in one process run one at a time, so
   concurrent tool calls cannot both slip under the daily cap.
6. **Ledger.** Each attempt is written as `pending` before it is sent, then `paid`, `failed` (provably not charged,
   released from the cap) or `unknown` (network error after sending; counted against the cap).

### Errors

Actions return Solana Agent Kit's `{ status: "error", message, code }`. Every message says whether money moved.

| code | meaning | charged? |
|---|---|---|
| `QUOTE_REFUSED` | the quote failed a pin (payee, mint, network, resource, price over cap...) | no, nothing signed |
| `TX_REFUSED` | the transaction to sign was not exactly the quoted payment | no, nothing signed |
| `DAILY_CAP` | this call would pass the daily cap | no |
| `LOW_BALANCE` | the wallet holds less USDC than the price | no |
| `NO_WALLET`, `BAD_INPUT`, `VALIDATION_ERROR`, `BAD_CONFIG` | setup or input problems | no |
| `NETWORK`, `HTTP_<status>` | the API was unreachable or answered an error before payment | no |
| `PAYMENT_REJECTED` | the API refused the payment (for example insufficient funds) | no |
| `PAID_BUT_FAILED` | settled, then the API failed; the message carries the tx signature | **yes** |
| `UNKNOWN_SETTLEMENT` | the network dropped after the payment was sent; check the wallet before retrying | maybe |

The demo exits 0 on success, 2 on an error with nothing charged, 1 if a payment settled before the error.

## Tests

`npm test` runs 62 tests with Node's built-in runner, fully offline. A local fake Solana RPC serves the USDC mint,
a blockhash and balances, and a fake Blockchain IQ seller checks each payment the way a facilitator would: it decodes
the real transaction built by `@x402/svm`, verifies our ed25519 signature, and checks the fee payer, destination and
amount. Covered: every quote pin, transaction inspection (wrong amount, destination, decimals, extra transfers or
programs, our wallet as fee payer), the full paid flow through `SolanaAgentKit` and `executeAction`, quote-only,
free resources, errors before and after settlement, no retry on rejection, the daily cap including concurrent
calls, low balance, the trade-gate time maths across daylight saving, seller verdicts and rail fallback, and a scan
that fails if any committed file looks like a keypair.

## Proof

Paid calls from this code on 2026-12-01, all from wallet `6wwcSGHpPouSuouu6Mk5h8ANGYP5Lx4LTSzWUyPyiUDu`, each
confirmed on Solana mainnet with the USDC moving to Blockchain IQ's account `A4jNgu8MK1BpNNrDESJyirTxju6EnXsevPWKGME9rkfq`:

| Action | Price | Transaction |
|---|---|---|
| `BIQ_MARKET_BRIEF` | $0.01 | [qyHbpnpJ…bwQaz4](https://solscan.io/tx/qyHbpnpJ787iNLAJ2ZKGrsEyc8e6BAFmUpdhEBJURQ2FxtjLc1Cp9tAz1d1vc2iXzqRkxqgKBafX4HtgLbwQaz4) |
| `BIQ_MARKET_BRIEF` (pre-swap) | $0.01 | [4ZDdEBwb…MgnNMZ](https://solscan.io/tx/4ZDdEBwbHgCpi28Yj8kR1Fsi5pPwK9p6J5wDPJyjSUxr7XmMjrs6XxXXrvPDqEVYq8VrQr4tK56kUnNMMUgMnNMZ) |
| `BIQ_TRADE_GATE` (pre-swap) | $0.05 | [337jh2yb…zkkddf](https://solscan.io/tx/337jh2ybgExiakPKpwddnhYfDsbypak6YxJT3fCgkWcs9cZD77zUFfCVZ2tijgTuPAx4zMNHq9CbWdF1mzZkkddf) |
| `BIQ_NETWORK_ACTIVITY` | $0.03 | [BqHbiMiY…YpPpwv](https://solscan.io/tx/BqHbiMiYRpjU126Uvt9BJtRWtDuueLUepntF3WoRodeN21aXR1otHrvLVxqZHTcmNhcrrWREodkVHSE64YpPpwv) |
| `BIQ_MARKET_BRIEF` (fresh clone, README steps) | $0.01 | [5GLNJjf8…D9yvxe](https://solscan.io/tx/5GLNJjf8UZFrKKeQi3U6LZRXihksTYKYDwNpWUKmPqrm6jRscA8qHJEJH7XHasiseg4HBGdQxCS4p5xYSUD9yvxe) |
| `BIQ_X402_SELLER_CHECK` | $0.05 | [3Lkian8n…eZ93Fo](https://solscan.io/tx/3Lkian8nSFTNbHjjHGwsLQq7rG7Cv7EX8CoQXsEEMGdqpjwYVsRjfjjGEEXNFEyohhw56W6QBD5i4KEWeKeZ93Fo) |

## Notes

- Built for the Blockchain IQ Happy Holidays Build Contest (Solana Agent Kit slot), by apeir with AI assistance.
- Pinned to `solana-agent-kit` 2.0.10, `@x402/svm` 2.32.0, `@solana/web3.js` 1.99.0, `@solana/kit` 8.6.0.
- Blockchain IQ data is market data and analysis, not investment advice. The demo never sends a swap.
- License: [MIT](LICENSE).
