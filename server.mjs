#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

const SERVER_NAME = "public-options";
const SERVER_VERSION = "0.1.0";
const PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26"]);
const DEFAULT_PROTOCOL = "2024-11-05";
const MIN_INTERVAL_MS = 400;
const DEFAULT_UA = "public-options-plugin/0.1 (research data-entry; public delayed quotes only)";
const QUOTE_LABEL = "public-delayed";
const BASE = "https://api.nasdaq.com/api/quote";
const ASSET_CLASSES = ["stocks", "etf"];
const MAX_CHAIN_EXPIRIES = 2;
const MONTHS = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  sept: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

loadEnvFile(resolve(process.cwd(), ".env"));

let lastRequestAt = 0;
const assetClassCache = new Map();

function loadEnvFile(path) {
  if (!existsSync(path)) return;
  const text = readFileSync(path, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] == null || process.env[key] === "") {
      process.env[key] = value;
    }
  }
}

function userAgent() {
  const ua = (process.env.PUBLIC_OPTIONS_USER_AGENT || "").trim();
  if (!ua || /^\$\{[A-Za-z0-9_]+\}$/.test(ua)) return DEFAULT_UA;
  return ua;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function throttle() {
  const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
}

function normalizeTicker(value) {
  const raw = String(value ?? "").trim().toUpperCase();
  if (!raw) throw new Error("ticker is required.");
  if (/\s/.test(raw)) throw new Error("ticker must be a single symbol.");
  return raw;
}

function tickerCandidates(ticker) {
  const out = [ticker];
  if (ticker.includes("-") && !ticker.includes(".")) out.push(ticker.replace(/-/g, "."));
  else if (ticker.includes(".") && !ticker.includes("-")) out.push(ticker.replace(/\./g, "-"));
  return out;
}

function parseNumber(value) {
  if (value == null) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  let s = String(value).trim();
  if (!s || s === "--" || s === "N/A" || s === "NA" || /^n\/?a$/i.test(s)) return null;
  s = s.replace(/[$,]/g, "").replace(/\*$/, "").trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function midPrice(bid, ask, last) {
  if (bid != null && ask != null && bid > 0 && ask > 0) return (bid + ask) / 2;
  return last;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function isoDate(year, month, day) {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function parseExpiryGroup(label) {
  const m = String(label ?? "").trim().match(/^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})$/);
  if (!m) return null;
  const month = MONTHS[m[1].toLowerCase()];
  const day = Number(m[2]);
  const year = Number(m[3]);
  if (!month || day < 1 || day > 31) return null;
  return isoDate(year, month, day);
}

function parseIsoDate(value) {
  const s = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw new Error("expiry must be YYYY-MM-DD.");
  }
  const year = Number(s.slice(0, 4));
  const month = Number(s.slice(5, 7));
  const day = Number(s.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw new Error("expiry must be a valid calendar date (YYYY-MM-DD).");
  }
  return s;
}

function nyOffsetMs(instant) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(dtf.formatToParts(new Date(instant)).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  );
  return asUtc - instant;
}

function nyWallToIso(year, month, day, hour, minute) {
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  let instant = wallAsUtc;
  for (let i = 0; i < 3; i++) {
    instant = wallAsUtc - nyOffsetMs(instant);
  }
  const offsetMin = nyOffsetMs(instant) / 60000;
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const offH = Math.floor(abs / 60);
  const offM = abs % 60;
  return `${isoDate(year, month, day)}T${pad2(hour)}:${pad2(minute)}:00${sign}${pad2(offH)}:${pad2(offM)}`;
}

function parseNasdaqTimestamp(raw) {
  if (raw == null) return null;
  const s = String(raw).replace(/^Closed at\s+/i, "").trim();
  const m = s.match(/^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})(?:\s+(\d{1,2}):(\d{2})\s*(AM|PM))?(?:\s+ET)?$/i);
  if (!m) return null;
  const month = MONTHS[m[1].toLowerCase()];
  const day = Number(m[2]);
  const year = Number(m[3]);
  if (!month || !year || day < 1 || day > 31) return null;
  if (!m[4]) return isoDate(year, month, day);
  let hour = Number(m[4]);
  const minute = Number(m[5]);
  const ap = m[6].toUpperCase();
  if (ap === "AM") {
    if (hour === 12) hour = 0;
  } else if (hour !== 12) {
    hour += 12;
  }
  return nyWallToIso(year, month, day, hour, minute);
}

function nasdaqErrorMessage(payload, fallback) {
  const msgs = payload?.status?.bCodeMessage;
  if (Array.isArray(msgs) && msgs.length) {
    return msgs.map((m) => m.errorMessage || m.error || JSON.stringify(m)).join("; ");
  }
  return fallback;
}

async function nasdaqFetch(url) {
  await throttle();
  const res = await fetch(url, {
    headers: {
      "User-Agent": userAgent(),
      Accept: "application/json, */*",
      "Accept-Language": "en-US,en;q=0.9",
    },
  });
  const body = await res.text();
  let json = null;
  try {
    json = JSON.parse(body);
  } catch {
    json = null;
  }
  if (!res.ok) {
    const snippet = body.replace(/\s+/g, " ").trim().slice(0, 400);
    const err = new Error(`HTTP ${res.status} ${res.statusText} for ${url}${snippet ? `: ${snippet}` : ""}`);
    err.status = res.status;
    err.url = url;
    throw err;
  }
  const rCode = json?.status?.rCode;
  if (rCode != null && rCode !== 200) {
    const err = new Error(nasdaqErrorMessage(json, `Nasdaq rCode ${rCode} for ${url}`));
    err.status = rCode;
    err.url = url;
    throw err;
  }
  if (!json || typeof json !== "object") {
    throw new Error(`Non-JSON response from ${url}: ${body.replace(/\s+/g, " ").trim().slice(0, 200)}`);
  }
  return { url, json };
}

function quoteFromInfo(ticker, assetClass, data) {
  const primary = data?.primaryData || {};
  const secondary = data?.secondaryData || {};
  const asOf = parseNasdaqTimestamp(primary.lastTradeTimestamp) || null;
  const sessionCloseAsOf = parseNasdaqTimestamp(secondary.lastTradeTimestamp) || null;
  const notes = [];
  if (primary.currency == null || primary.currency === "") {
    notes.push("currency is null because the upstream quote omitted it; it was not assumed.");
  }
  if (data?.marketStatus) {
    notes.push(`last is the primary public print for market_status=${data.marketStatus}.`);
  }
  if (secondary.lastSalePrice) {
    notes.push("session_close is the secondary/regular-session close when the source provided one.");
  }
  notes.push("quote is public-delayed website data, not an IBKR executable quote.");
  return {
    ok: true,
    quote: QUOTE_LABEL,
    ticker,
    as_of: asOf,
    last: parseNumber(primary.lastSalePrice),
    currency: primary.currency == null || primary.currency === "" ? null : String(primary.currency),
    market_status: data?.marketStatus || null,
    session_close: parseNumber(secondary.lastSalePrice),
    session_close_as_of: sessionCloseAsOf,
    name: data?.companyName || null,
    asset_class: assetClass,
    source: "api.nasdaq.com unofficial delayed website JSON",
    source_timestamp_raw: primary.lastTradeTimestamp || null,
    notes,
  };
}

async function fetchInfo(symbol, assetClass) {
  const url = `${BASE}/${encodeURIComponent(symbol)}/info?assetclass=${assetClass}`;
  const { json } = await nasdaqFetch(url);
  const data = json.data;
  if (!data || !data.primaryData) {
    throw new Error(`missing primaryData for ${symbol}/${assetClass}`);
  }
  return { ticker: data.symbol || symbol, assetClass, info: data };
}

async function resolveListing(ticker) {
  const cached = assetClassCache.get(ticker);
  if (cached) {
    const fresh = await fetchInfo(cached.ticker, cached.assetClass);
    return fresh;
  }
  const errors = [];
  for (const symbol of tickerCandidates(ticker)) {
    for (const assetClass of ASSET_CLASSES) {
      try {
        const listing = await fetchInfo(symbol, assetClass);
        const key = { ticker: listing.ticker, assetClass: listing.assetClass };
        assetClassCache.set(ticker, key);
        assetClassCache.set(listing.ticker, key);
        return listing;
      } catch (err) {
        errors.push(`${symbol}/${assetClass}: ${err.message}`);
      }
    }
  }
  const err = new Error(`No public Nasdaq quote for ${ticker}. ${errors.join(" | ")}`);
  err.status = 404;
  throw err;
}

async function getQuote(tickerArg) {
  const requested = normalizeTicker(tickerArg);
  const listing = await resolveListing(requested);
  return quoteFromInfo(listing.ticker, listing.assetClass, listing.info);
}

function chainUrl(ticker, assetClass, { money, fromdate, todate }) {
  const params = new URLSearchParams({
    assetclass: assetClass,
    excode: "oprac",
    callput: "callput",
    money,
    type: "all",
    fromdate,
  });
  if (todate) params.set("todate", todate);
  return `${BASE}/${encodeURIComponent(ticker)}/option-chain?${params.toString()}`;
}

function parseChainRows(ticker, rows) {
  const expiries = [];
  const contracts = [];
  let currentGroup = null;
  let currentExpiry = null;
  for (const row of rows || []) {
    if (row?.expirygroup) {
      currentGroup = row.expirygroup;
      currentExpiry = parseExpiryGroup(row.expirygroup);
      if (currentExpiry && !expiries.includes(currentExpiry)) expiries.push(currentExpiry);
    }
    const strike = parseNumber(row?.strike);
    if (strike == null) continue;
    for (const side of [
      { right: "C", prefix: "c_" },
      { right: "P", prefix: "p_" },
    ]) {
      const bid = parseNumber(row[`${side.prefix}Bid`]);
      const ask = parseNumber(row[`${side.prefix}Ask`]);
      const last = parseNumber(row[`${side.prefix}Last`]);
      contracts.push({
        ticker,
        expiry: currentExpiry,
        right: side.right,
        strike,
        bid,
        ask,
        mid: midPrice(bid, ask, last),
        last,
        iv: null,
        volume: parseNumber(row[`${side.prefix}Volume`]),
        open_interest: parseNumber(row[`${side.prefix}Openinterest`]),
      });
    }
  }
  return { expiries, contracts };
}

async function fetchChain(listing, { money, fromdate, todate }) {
  const url = chainUrl(listing.ticker, listing.assetClass, { money, fromdate, todate });
  const { json } = await nasdaqFetch(url);
  const table = json?.data?.table || {};
  const parsed = parseChainRows(listing.ticker, table.rows || []);
  return { url, data: json.data, ...parsed };
}


function pluginPython() {
  const env = (process.env.PUBLIC_OPTIONS_PYTHON || "").trim();
  if (env && !/^\$\{[A-Za-z0-9_]+\}$/.test(env) && existsSync(env)) return env;
  const local = resolve(process.cwd(), ".venv/bin/python");
  if (existsSync(local)) return local;
  const local3 = resolve(process.cwd(), ".venv/bin/python3");
  if (existsSync(local3)) return local3;
  return null;
}

function strikeKey(right, strike) {
  return `${right}:${Number(strike)}`;
}

function runPythonJson(python, args, timeoutMs = 90000) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(python, args, {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`IV helper timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const trimmed = stdout.trim();
      if (!trimmed) {
        reject(new Error(`IV helper produced no JSON (exit ${code}): ${stderr.trim().slice(0, 400)}`));
        return;
      }
      try {
        resolvePromise(JSON.parse(trimmed));
      } catch (err) {
        reject(new Error(`IV helper returned non-JSON (exit ${code}): ${trimmed.slice(0, 300)}`));
      }
    });
  });
}

async function fetchYahooIv(ticker, expiries) {
  const python = pluginPython();
  if (!python) {
    return {
      ok: false,
      error:
        "No plugin Python with yfinance. From the plugin root run: python3 -m venv .venv && .venv/bin/pip install -r requirements.txt",
      byExpiry: new Map(),
    };
  }
  const script = resolve(process.cwd(), "scripts/fetch-yahoo-iv.py");
  if (!existsSync(script)) {
    return { ok: false, error: "missing scripts/fetch-yahoo-iv.py", byExpiry: new Map() };
  }
  const data = await runPythonJson(python, [script, ticker, ...expiries]);
  const byExpiry = new Map();
  for (const result of data.results || []) {
    const map = new Map();
    for (const row of result.contracts || []) {
      if (row?.right && row.strike != null && row.iv != null) {
        map.set(strikeKey(row.right, row.strike), row.iv);
      }
    }
    byExpiry.set(result.expiry, { ok: result.ok, error: result.error, map, iv_count: result.iv_count, row_count: result.row_count });
  }
  return {
    ok: !!data.ok,
    error: data.error,
    source: data.source,
    notes: data.notes || [],
    byExpiry,
  };
}

function mergeYahooIv(contracts, ivFetch) {
  let merged = 0;
  let missing = 0;
  for (const contract of contracts) {
    const entry = ivFetch.byExpiry.get(contract.expiry);
    const iv = entry?.map.get(strikeKey(contract.right, contract.strike));
    if (typeof iv === "number" && Number.isFinite(iv)) {
      contract.iv = iv;
      merged += 1;
    } else {
      contract.iv = null;
      missing += 1;
    }
  }
  return { merged, missing };
}

async function listExpiries(tickerArg) {
  const requested = normalizeTicker(tickerArg);
  const listing = await resolveListing(requested);
  const quote = quoteFromInfo(listing.ticker, listing.assetClass, listing.info);
  const chain = await fetchChain(listing, { money: "at", fromdate: "all" });
  return {
    ok: true,
    quote: QUOTE_LABEL,
    ticker: listing.ticker,
    as_of: quote.as_of,
    last: quote.last,
    currency: quote.currency,
    market_status: quote.market_status,
    session_close: quote.session_close,
    expiries: chain.expiries,
    source: quote.source,
    notes: [
      ...quote.notes,
      "expiries come from expirygroup labels on a near-the-money fromdate=all chain request.",
    ],
  };
}

async function getChain({ ticker: tickerArg, expiry, expiry_to, money }) {
  const requested = normalizeTicker(tickerArg);
  const start = parseIsoDate(expiry);
  const end = expiry_to == null || expiry_to === "" ? start : parseIsoDate(expiry_to);
  if (end < start) throw new Error("expiry_to must be on or after expiry.");
  const moneyValue = money == null || money === "" ? "all" : String(money).toLowerCase();
  if (moneyValue !== "all" && moneyValue !== "at") {
    throw new Error("money must be 'all' (every strike) or 'at' (near the money).");
  }
  const listing = await resolveListing(requested);
  const quote = quoteFromInfo(listing.ticker, listing.assetClass, listing.info);

  let expiriesUsed;
  let notesExtra = [];
  if (start === end) {
    expiriesUsed = [start];
  } else {
    const listed = await fetchChain(listing, { money: "at", fromdate: start, todate: end });
    const inBand = listed.expiries.filter((d) => d >= start && d <= end);
    if (inBand.length === 0) {
      const err = new Error(`No expiries found between ${start} and ${end} for ${listing.ticker}.`);
      err.status = 404;
      throw err;
    }
    if (inBand.length > MAX_CHAIN_EXPIRIES) {
      expiriesUsed = inBand.slice(0, MAX_CHAIN_EXPIRIES);
      notesExtra.push(
        `expiry band ${start}..${end} has ${inBand.length} expiries; capped at ${MAX_CHAIN_EXPIRIES}: ${expiriesUsed.join(", ")}.`
      );
    } else {
      expiriesUsed = inBand;
    }
  }

  const contracts = [];
  for (const day of expiriesUsed) {
    const slice = await fetchChain(listing, { money: moneyValue, fromdate: day, todate: day });
    const forDay = slice.contracts.filter((c) => c.expiry === day);
    if (forDay.length === 0) {
      const err = new Error(`No contracts found for ${listing.ticker} ${day}.`);
      err.status = 404;
      throw err;
    }
    contracts.push(...forDay);
  }

  let ivFetch;
  try {
    ivFetch = await fetchYahooIv(listing.ticker, expiriesUsed);
  } catch (err) {
    ivFetch = { ok: false, error: err.message, byExpiry: new Map(), notes: [] };
  }
  const { merged, missing } = mergeYahooIv(contracts, ivFetch);
  if (!ivFetch.ok) {
    notesExtra.push(
      `iv merge from unofficial delayed Yahoo/yfinance failed: ${ivFetch.error || "unknown error"}. iv left null; it was not invented.`
    );
  } else {
    notesExtra.push(
      `iv merged from ${ivFetch.source || "yfinance unofficial delayed Yahoo options"} onto Nasdaq bid/ask/volume/open_interest rows: ${merged} of ${merged + missing} contracts had a non-placeholder IV; the rest are null.`
    );
    notesExtra.push(...(ivFetch.notes || []));
  }

  return {
    ok: true,
    quote: QUOTE_LABEL,
    ticker: listing.ticker,
    as_of: quote.as_of,
    last: quote.last,
    underlying_last: quote.last,
    currency: quote.currency,
    market_status: quote.market_status,
    session_close: quote.session_close,
    expiries_used: expiriesUsed,
    contracts,
    source: quote.source,
    iv_source: ivFetch.ok ? ivFetch.source : null,
    notes: [
      ...quote.notes,
      ...notesExtra,
    ],
  };
}

const TOOLS = [
  {
    name: "get_quote",
    description:
      "Fetch a public-delayed US underlying quote (ticker, as_of, last, currency) from unofficial Nasdaq.com market-activity JSON. Not an IBKR executable quote. last is the primary public print for the reported market status.",
    inputSchema: {
      type: "object",
      properties: {
        ticker: { type: "string", description: "US equity or liquid ETF symbol (for example AAPL or SPY)." },
      },
      required: ["ticker"],
      additionalProperties: false,
    },
  },
  {
    name: "list_expiries",
    description:
      "List public option expiration dates (YYYY-MM-DD) for one US ticker from unofficial Nasdaq.com delayed option-chain JSON. Returns quote=public-delayed and as_of with the expiry list.",
    inputSchema: {
      type: "object",
      properties: {
        ticker: { type: "string", description: "US equity or liquid ETF symbol." },
      },
      required: ["ticker"],
      additionalProperties: false,
    },
  },
  {
    name: "get_chain",
    description:
      "Fetch a public-delayed options chain for one expiry, or an inclusive band of at most two expiries. Returns OptionContract records (expiry, right C/P, strike, bid, ask, mid, last, iv, volume, open_interest). Bid/ask/volume/open interest come from unofficial delayed Nasdaq JSON; iv is merged from unofficial delayed Yahoo Finance via yfinance when present, otherwise null (Yahoo placeholder IVs are left null). mid is (bid+ask)/2 when both are >0, else last. Not IBKR-tradable. No orders.",
    inputSchema: {
      type: "object",
      properties: {
        ticker: { type: "string", description: "US equity or liquid ETF symbol." },
        expiry: { type: "string", description: "Expiration date YYYY-MM-DD (required)." },
        expiry_to: {
          type: "string",
          description: "Optional inclusive end of a small expiry band (YYYY-MM-DD). The tool caps the band at two expiries.",
        },
        money: {
          type: "string",
          description: "Strike window: 'all' (default, every strike) or 'at' (near the money).",
        },
      },
      required: ["ticker", "expiry"],
      additionalProperties: false,
    },
  },
];

async function callTool(name, args = {}) {
  switch (name) {
    case "get_quote":
      return getQuote(args.ticker);
    case "list_expiries":
      return listExpiries(args.ticker);
    case "get_chain":
      if (!args.ticker) throw new Error("get_chain requires ticker.");
      if (!args.expiry) throw new Error("get_chain requires expiry (YYYY-MM-DD).");
      return getChain(args);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function result(id, payload) {
  send({ jsonrpc: "2.0", id, result: payload });
}

function rpcError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function toolResult(id, data, isError = false) {
  result(id, {
    content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
    isError,
  });
}

async function handle(message) {
  if (message.jsonrpc !== "2.0" || !message.method) return;
  const { id, method, params } = message;
  const isNotification = id === undefined;
  try {
    if (method === "initialize") {
      const requested = params?.protocolVersion;
      const protocolVersion = PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL;
      result(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
      return;
    }
    if (method === "notifications/initialized" || method === "notifications/cancelled") return;
    if (isNotification) return;
    if (method === "ping") {
      result(id, {});
      return;
    }
    if (method === "tools/list") {
      result(id, { tools: TOOLS });
      return;
    }
    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments ?? {};
      try {
        const data = await callTool(name, args);
        toolResult(id, data, false);
      } catch (err) {
        toolResult(id, { ok: false, quote: "none", error: err.message, status: err.status, url: err.url }, true);
      }
      return;
    }
    rpcError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (!isNotification) rpcError(id, -32603, err.message);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  handle(message);
});
rl.on("close", () => process.exit(0));
