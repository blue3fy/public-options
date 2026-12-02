---
name: public-options
description: >-
  Use when a research or options seat needs a free public US underlying quote
  or options chain (expiry, strike, right, bid, ask, mid, IV, volume, open
  interest). Call the public-options MCP tools. Label every number
  quote=public-delayed. Never invent quotes. Never treat results as IBKR
  executable quotes or fills. Never place orders.
---

# Public delayed US quotes and options chains

Use this plugin's MCP tools when a research or options seat needs a public US underlying last or an options chain. All successful results are delayed public website data, not IBKR executable quotes.

## When to call which tool

- `get_quote` — look up one underlying. Returns `Quote = { ticker, as_of, last, currency }` plus `quote: "public-delayed"`.
- `list_expiries` — list option expiration dates (`YYYY-MM-DD`) for one US ticker.
- `get_chain` — fetch contracts for one expiry, or a band of at most two expiries. Returns `OptionContract = { ticker, expiry, right, strike, bid, ask, mid, last, iv, volume, open_interest }` records. `mid` is `(bid+ask)/2` when both bid and ask are greater than 0; otherwise the contract last, or null. Bid, ask, volume, and open interest come from unofficial delayed Nasdaq JSON. `iv` is merged from unofficial delayed Yahoo Finance via yfinance when a non-placeholder value exists; otherwise `iv` is null.

## Rules

- Call only these tools. They use unofficial delayed Nasdaq.com market-activity JSON for quotes and chain rows, and unofficial delayed Yahoo options data via yfinance for IV only. Neither is an official developer API, and neither is IBKR.
- Never invent last, bid, ask, mid, IV, volume, open interest, expiry, or as-of times. If a tool errors or `ok` is false, report the error and do not substitute another source or made-up numbers.
- Always label numbers `quote=public-delayed`. Do not present public mids or IVs as IBKR-tradable or as fills. This plugin cannot place orders.
- `iv` may be null for some or all contracts: the Nasdaq chain has no IV, and Yahoo placeholder IVs are left null. Report the subset that has IV. Do not compute or guess missing IV.
- `currency` may be null when the upstream quote omits it; do not assume USD.
- `last` on a quote is the primary public print for the reported market status (including pre- or post-market when that is what the source shows). A regular-session close, when provided, is a separate field. Do not mix them silently.
- Scope is US equities and liquid ETFs. Most HK and other non-US underlyings are expected to fail.
- Keep fetches small: one ticker, then `list_expiries` if needed, then `get_chain` for one expiry or at most two. Do not bulk-scan large universes through these tools.
- The plugin needs a local `.venv` with `yfinance` (see the plugin README). If IV merge fails, contracts are still usable but `iv` will be null.
