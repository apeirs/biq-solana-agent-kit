// Blockchain IQ plugin for Solana Agent Kit: market intel the agent pays for itself, in USDC on Solana.
import { z } from "zod";
import { API, BIQError, NETWORK, PAY_TO, biqGet, caps, decodeHeader, ledgerPath, spentToday, usd, usdcBalance } from "./payer.js";

export * from "./payer.js";

const ET = "America/New_York";

/** Plugin options, set with BIQPlugin.configure({...}) or env vars (BIQ_MAX_USD_PER_CALL, BIQ_MAX_USD_PER_DAY, BIQ_LEDGER). */
const settings = {};

function payOpts(agent, input) {
  return {
    ...settings,
    wallet: agent.wallet,
    connection: agent.connection,
    rpcUrl: settings.rpcUrl ?? agent.connection?.rpcEndpoint,
    quoteOnly: Boolean(input?.quoteOnly),
  };
}

function paidResult(receipt) {
  if (!receipt) return { paid: null };
  if (receipt.quoteOnly) return { quoteOnly: true, price: receipt.usd, payTo: receipt.payTo, network: receipt.network };
  return { paid: receipt.usd, tx: receipt.tx, explorer: receipt.explorer };
}

/** Milliseconds UTC for a wall-clock time in US Eastern. */
export function etToUtc(date, hh = 0, mm = 0) {
  const [y, m, d] = date.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const offsetAt = (t) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", { timeZone: ET, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
        .formatToParts(new Date(t))
        .map((x) => [x.type, x.value]),
    );
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - t;
  };
  let t = guess - offsetAt(guess);
  t = guess - offsetAt(t);
  return t;
}

function human(ms) {
  const s = Math.floor(Math.abs(ms) / 1000);
  const txt = `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  return ms >= 0 ? `in ${txt}` : `${txt} ago`;
}

/** GO / WAIT: does an event of importance >= minImportance fall in [now - behindHours, now + hours]? */
export function tradeGate(events, now, hours, behindHours = 1, minImportance = 3) {
  const lo = now - behindHours * 3600_000;
  const hi = now + hours * 3600_000;
  const blocking = [];
  const upcoming = [];
  for (const e of events || []) {
    if (Number(e.importance || 0) < minImportance || !/^\d{4}-\d{2}-\d{2}$/.test(e.date || "")) continue;
    let start, end;
    if (/^\d{2}:\d{2}$/.test(e.time || "")) {
      const [h, m] = e.time.split(":").map(Number);
      start = end = etToUtc(e.date, h, m);
    } else {
      start = etToUtc(e.date);
      const [y, mo, d] = e.date.split("-").map(Number);
      end = etToUtc(new Date(Date.UTC(y, mo - 1, d + 1)).toISOString().slice(0, 10));
    }
    const item = {
      title: e.title,
      category: e.category,
      importance: e.importance,
      date: e.date,
      timeET: e.time ?? null,
      startUtc: new Date(start).toISOString(),
      when: e.time ? human(start - now) : `all day ${e.date} ET`,
      source: e.sourceUrl || e.source || null,
    };
    if (start <= hi && end >= lo) blocking.push(item);
    else if (start > hi) upcoming.push([start, item]);
  }
  upcoming.sort((a, b) => a[0] - b[0]);
  return { verdict: blocking.length ? "WAIT" : "GO", blocking, next: upcoming[0]?.[1] ?? null };
}

/** PASS / CAUTION / AVOID from an /x402-seller-history body. */
export function sellerVerdict(history) {
  const d = history?.data || {};
  const days = d.days || [];
  const s = d.summary || {};
  const latest = s.latest || days.at(-1) || {};
  const last = days.at(-1) || {};
  const grade = latest.grade ?? null;
  const uptime = last.uptime7d;
  const reasons = [];
  const weekAgo = days.length >= 7 ? days.at(-7).grade : null;
  if (grade === "F") reasons.push("latest grade F: its endpoints did not return a valid x402 quote on the probe day");
  else if (grade === "C" || grade === "D") reasons.push(`latest grade ${grade}: partial x402 conformance`);
  if (typeof uptime === "number" && uptime < 0.9) reasons.push(`7-day uptime ${Math.round(uptime * 100)}% (under 90%)`);
  if (weekAgo && grade && grade > weekAgo) reasons.push(`grade fell from ${weekAgo} to ${grade} over the last 7 days`);
  if (days.length < 7) reasons.push(`only ${days.length} day(s) of history`);
  const verdict = grade === "F" ? "AVOID" : !reasons.length && (grade === "A" || grade === "B") ? "PASS" : "CAUTION";
  return { verdict, grade, score: latest.score ?? null, rank: latest.rank ?? null, uptime7d: uptime ?? null, daysOfHistory: days.length, reasons };
}

/** Free, unpaid probe of any x402 URL: its quote options (nothing is signed). */
export async function probeQuote(url, fetchImpl = globalThis.fetch) {
  fetchImpl ??= globalThis.fetch;
  let r;
  try {
    r = await fetchImpl(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new BIQError(`cannot reach ${url}: ${e?.message ?? e}`, { code: "NETWORK" });
  }
  if (r.status !== 402) throw new BIQError(`${url} answered HTTP ${r.status}, not an x402 402 quote`, { code: "NOT_X402", status: r.status });
  let q = decodeHeader(r.headers.get("payment-required"));
  if (!q) {
    try {
      q = JSON.parse(await r.text());
    } catch {
      q = null;
    }
  }
  const accepts = (q?.accepts || []).filter((a) => a && typeof a.payTo === "string").map((a) => ({ scheme: a.scheme, network: a.network, amount: a.amount ?? a.maxAmountRequired, asset: a.asset, payTo: a.payTo }));
  if (!accepts.length) throw new BIQError(`${url} returned 402 without a readable x402 quote`, { code: "NOT_X402" });
  return { x402Version: q.x402Version ?? null, accepts };
}

const quoteOnly = z.boolean().optional().describe("true: return the live price only; nothing is signed or paid");

export const marketBriefAction = {
  name: "BIQ_MARKET_BRIEF",
  similes: ["crypto market brief", "what is the market doing", "sol price and risk flags", "market overview before trading"],
  description:
    "Buys the Blockchain IQ market brief ($0.01, paid by the agent's wallet in USDC on Solana over x402): BTC, ETH, SOL and XRP price with 24h/7d/30d moves, scheduled market-moving events in the next 48 hours, and risk flags. Use as the first call of a trading or portfolio decision.",
  examples: [
    [
      {
        input: {},
        output: { status: "success", paid: "$0.01", tx: "5x…", coins: [{ symbol: "sol", price: 73.5, change24h: 2.9 }], flags: [] },
        explanation: "The agent pays one cent in USDC on Solana and gets a fresh market brief",
      },
    ],
  ],
  schema: z.object({ quoteOnly }),
  handler: async (agent, input) => {
    const { data, receipt } = await biqGet("/brief", {}, payOpts(agent, input));
    if (!data) return paidResult(receipt);
    const b = data.data || {};
    return { ...paidResult(receipt), asOf: b.asOf, coins: b.coins, events: b.events, flags: b.flags, disclaimer: data.disclaimer };
  },
};

export const networkActivityAction = {
  name: "BIQ_NETWORK_ACTIVITY",
  similes: ["solana network activity", "is solana busy", "chain activity", "on-chain metrics for solana"],
  description:
    "Buys one blockchain's weekly activity from Blockchain IQ ($0.03, paid in USDC on Solana): every metric's latest value and 7-day change (transactions, active addresses, fees, new accounts...), ranked tables such as busiest tokens, and the analyst's read. Defaults to Solana; any of 21 chains by symbol or slug.",
  examples: [
    [
      {
        input: { chain: "solana" },
        output: { status: "success", paid: "$0.03", metrics: [{ title: "Transactions", latest: 1, change7dPct: 2.1 }] },
        explanation: "The agent checks whether Solana activity is rising or falling this week",
      },
    ],
  ],
  schema: z.object({
    chain: z.string().regex(/^[a-z0-9-]{2,40}$/).default("solana").describe("chain symbol or dashboard slug, e.g. solana, ethereum, bitcoin"),
    quoteOnly,
  }),
  handler: async (agent, input) => {
    const { data, receipt } = await biqGet(`/network/${encodeURIComponent(input.chain ?? "solana")}`, {}, payOpts(agent, input));
    if (!data) return paidResult(receipt);
    const n = data.data || {};
    return {
      ...paidResult(receipt),
      chain: n.chain,
      title: n.title,
      refreshedAt: n.refreshedAt,
      metrics: (n.metrics || []).map((m) => ({ panel: m.panelSlug, title: m.title, unit: m.unit, latest: m.latest?.v ?? null, asOf: m.latest?.t ?? null, change7dPct: m.change7dPct ?? null })),
      rankings: (n.rankings || []).map((r) => ({ title: r.title, top: (r.top || []).slice(0, 5) })),
      analystReads: n.analystReads,
    };
  },
};

export const tradeGateAction = {
  name: "BIQ_TRADE_GATE",
  similes: ["is it safe to trade now", "event risk before swap", "check macro calendar before trading", "cpi fomc jobs release soon"],
  description:
    "Before a swap or position change: buys Blockchain IQ's event-risk calendar ($0.05, paid in USDC on Solana) and returns GO, or WAIT if a high-importance event (CPI, jobs, FOMC, Treasury, dated crypto/regulatory milestone) falls between 1 hour ago and `hours` ahead.",
  examples: [
    [
      {
        input: { hours: 6 },
        output: { status: "success", verdict: "WAIT", blocking: [{ title: "Consumer Price Index (CPI)", when: "in 2h 30m" }], paid: "$0.05" },
        explanation: "A CPI print lands within the window, so the agent holds its swap",
      },
    ],
  ],
  schema: z.object({
    hours: z.number().min(1).max(72).default(6).describe("look-ahead window in hours"),
    minImportance: z.number().int().min(1).max(3).default(3).describe("lowest event importance that blocks (1-3)"),
    quoteOnly,
  }),
  handler: async (agent, input) => {
    const hours = input.hours ?? 6;
    const minImportance = input.minImportance ?? 3;
    const days = Math.min(90, Math.max(7, Math.ceil(hours / 24) + 1)); // same price; a week also names the next event
    const { data, receipt } = await biqGet("/event-risk", { days, minImportance }, payOpts(agent, input));
    if (!data) return paidResult(receipt);
    const g = tradeGate(data.data?.events, Date.now(), hours, 1, minImportance);
    return { ...paidResult(receipt), ...g, windowHours: hours };
  },
};

export const sellerCheckAction = {
  name: "BIQ_X402_SELLER_CHECK",
  similes: ["is this x402 endpoint safe to pay", "check x402 seller", "vet a paid api before paying", "x402 conformance grade"],
  description:
    "Before the agent pays any x402 seller: probes the seller's URL for free (nothing signed) to read its payee, then buys that payee's record in the Blockchain IQ x402 Conformance Index ($0.05, paid in USDC on Solana) and returns PASS, CAUTION or AVOID with grade, score, rank and uptime. Pass `url`, or `payTo` (+ `network`).",
  examples: [
    [
      {
        input: { url: "https://www.blockchainiq.co/api/x402/v1/brief" },
        output: { status: "success", verdict: "PASS", grade: "A", score: 100, paid: "$0.05" },
        explanation: "The seller answers x402 correctly and has been up, so paying it is reasonable",
      },
    ],
  ],
  schema: z.object({
    url: z.string().url().optional().describe("the x402 endpoint the agent is considering paying"),
    payTo: z.string().min(20).max(64).optional().describe("seller payee address, if already known"),
    network: z.string().optional().describe("CAIP-2 network of payTo; defaults to the probe's Solana option, else its first"),
    days: z.number().int().min(7).max(90).default(30),
    quoteOnly,
  }),
  handler: async (agent, input) => {
    if (!input.payTo && !input.url) throw new BIQError("pass url (the x402 endpoint to vet) or payTo", { code: "BAD_INPUT" });
    let options;
    let candidates = [{ payTo: input.payTo, network: input.network || NETWORK }];
    if (!input.payTo) {
      options = (await probeQuote(input.url, settings.fetch)).accepts;
      // Solana option first (or the requested network), then the seller's other rails: the index may cover only some networks.
      const rank = (o) => (o.network === (input.network || NETWORK) ? 0 : 1);
      const seen = new Set();
      candidates = [...options].sort((a, b) => rank(a) - rank(b)).filter((o) => !seen.has(o.network + o.payTo) && seen.add(o.network + o.payTo));
    }
    const notIndexed = [];
    for (const { payTo, network } of candidates) {
      try {
        const { data, receipt } = await biqGet("/x402-seller-history", { payTo, network, days: input.days ?? 30 }, payOpts(agent, input));
        const out = { payTo, network, ...(options ? { options } : {}), ...(notIndexed.length ? { notIndexed } : {}) };
        if (!data) return { ...out, ...paidResult(receipt) };
        return { ...out, ...paidResult(receipt), ...sellerVerdict(data) };
      } catch (e) {
        if (!(e instanceof BIQError && e.status === 404 && !e.charged)) throw e;
        notIndexed.push(`${payTo} on ${network}`); // 404 = unknown payee, not charged; try the next rail
      }
    }
    return {
      payTo: candidates[0].payTo,
      network: candidates[0].network,
      ...(options ? { options } : {}),
      verdict: "CAUTION",
      reasons: [`no payee of this seller is in the Blockchain IQ x402 index (${notIndexed.join("; ")}); not charged`],
    };
  },
};

export const spendStatusAction = {
  name: "BIQ_SPEND_STATUS",
  similes: ["how much have I spent on data", "x402 budget left", "biq spend today"],
  description:
    "Free: the agent's Blockchain IQ x402 budget — USDC on Solana in its wallet, spent today, per-call and daily caps and what is left, plus the pinned payee. Call before planning paid research.",
  examples: [[{ input: {}, output: { status: "success", usdcBalance: "$0.95", spentToday: "$0.05", dailyCap: "$1.00", remainingToday: "$0.95" }, explanation: "Budget check, nothing paid" }]],
  schema: z.object({}),
  handler: async (agent) => {
    const owner = agent.wallet.publicKey.toBase58();
    const { perCall, daily } = caps(settings);
    const file = ledgerPath(settings);
    const spent = spentToday(file);
    const bal = await usdcBalance(agent.connection, owner);
    return {
      wallet: owner,
      usdcBalance: bal === null ? null : usd(bal),
      spentToday: usd(spent),
      perCallCap: usd(perCall),
      dailyCap: usd(daily),
      remainingToday: usd(spent >= daily ? 0n : daily - spent),
      ledger: file,
      payee: PAY_TO,
      network: NETWORK,
      api: API,
    };
  },
};

export const actions = [marketBriefAction, networkActivityAction, tradeGateAction, sellerCheckAction, spendStatusAction];

/** Solana Agent Kit plugin. `agent.use(BIQPlugin)`; methods are on `agent.methods`. */
const BIQPlugin = {
  name: "biq",
  methods: {
    /** Raw access: biqGet(agent, "/brief", {}, { quoteOnly }) -> { data, receipt } */
    biqGet: (agent, p, params, opts = {}) => biqGet(p, params, { ...payOpts(agent, opts), ...opts }),
    biqMarketBrief: (agent, input = {}) => marketBriefAction.handler(agent, input),
    biqNetworkActivity: (agent, input = {}) => networkActivityAction.handler(agent, networkActivityAction.schema.parse(input)),
    biqTradeGate: (agent, input = {}) => tradeGateAction.handler(agent, tradeGateAction.schema.parse(input)),
    biqSellerCheck: (agent, input = {}) => sellerCheckAction.handler(agent, sellerCheckAction.schema.parse(input)),
    biqSpendStatus: (agent) => spendStatusAction.handler(agent),
  },
  actions,
  /** Optional: maxUsdPerCall, maxUsdPerDay (dollar strings), ledger (path), rpcUrl. */
  configure(opts = {}) {
    caps({ ...settings, ...opts }); // validate now, not at payment time
    Object.assign(settings, opts);
    return this;
  },
  initialize(agent) {
    if (!agent?.wallet?.publicKey) throw new BIQError("BIQPlugin needs an agent with a wallet", { code: "NO_WALLET" });
  },
};

export default BIQPlugin;
