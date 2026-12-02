# Public US quotes and options-chain plugin — domain types

Locked in this file before any other plugin files were created, then refined only against live responses from the endpoints named below. Yahoo has no official public API.

## Locked types

Quote = { ticker, as_of, last, currency }

OptionContract = { ticker, expiry, right, strike, bid, ask, mid, last, iv, volume, open_interest }

Tools are organized around these two shapes, not around raw upstream JSON dumps. Every successful tool payload also includes `quote: "public-delayed"` and `as_of`. `currency` is null when the Nasdaq quote omits it; `iv` is null when Yahoo/yfinance does not provide a non-placeholder implied volatility. Neither field is invented. `right` is `C` or `P`. `expiry` is `YYYY-MM-DD`. `mid` is `(bid+ask)/2` when both bid and ask are numbers greater than 0; otherwise `mid` is the contract `last`, or null if that is also missing. These are public delayed (or otherwise non-executable website) quotes, never IBKR executable quotes or fills. The plugin places no orders.

## Upstream actually used (verified live; unofficial)

### Quotes, strikes, bid/ask, volume, open interest — Nasdaq

Nasdaq.com market-activity JSON, not a documented official Nasdaq developer API:

- Underlying quote: `GET https://api.nasdaq.com/api/quote/{symbol}/info?assetclass={stocks|etf}`
- Options chain and expiry list: `GET https://api.nasdaq.com/api/quote/{symbol}/option-chain?assetclass={stocks|etf}&excode=oprac&callput=callput&money={at|all}&type=all&fromdate={YYYY-MM-DD|all}&todate={YYYY-MM-DD}`

`assetclass` is required. Equities use `stocks`; liquid ETFs such as SPY use `etf`. A symbol that is wrong for the class returns `rCode` 400 `"Symbol not exists."`. The plugin tries `stocks` then `etf`. Nasdaq equity class symbols use a dot in class-B tickers (for example `BRK.B`), not a hyphen.

Quote fields come from `data.primaryData` (current public print and `lastTradeTimestamp`, which may be pre- or post-market) and, when present, `data.secondaryData` (regular-session close). `primaryData.currency` was null in live checks. Chain rows pair a call and a put on one strike; missing bid, ask, last, volume, or open interest appear as `null` or `"--"`. The Nasdaq chain table has no implied volatility. `get_chain` keeps these Nasdaq rows as the contract body and merges `iv` from Yahoo when available.

`list_expiries` uses one near-the-money (`money=at`) `fromdate=all` chain request and reads `expirygroup` labels, so it does not download every strike. `get_chain` requests `money=all` for one expiry, or at most two expiries in an inclusive band.

### Implied volatility — yfinance / unofficial Yahoo options

Re-checked in this environment: raw Yahoo options HTTP is still not a stable zero-dep interface. `https://query1.finance.yahoo.com/v7/finance/options/AAPL` and the query2 twin returned HTTP 429. `https://query1.finance.yahoo.com/v1/test/getcrumb` and the query2 crumb URL also returned HTTP 429 after a finance.yahoo.com cookie visit. (An earlier check saw HTTP 401 `Invalid Crumb` on the options URLs.)

yfinance 1.7.0, installed in a plugin-local `.venv` (not system-wide), did return option chains with an `impliedVolatility` field. It calls unofficial delayed Yahoo endpoints:

- `https://query2.finance.yahoo.com/v7/finance/options/{symbol}`
- `https://query2.finance.yahoo.com/v7/finance/options/{symbol}?date={unix_expiration}`

`get_chain` merges that IV onto Nasdaq contracts by `(expiry, right, strike)`. Yahoo has no official public API; all merged IVs are still `quote=public-delayed`. Yahoo class-B symbols use a hyphen (`BRK-B`).

Yahoo often emits failed-solver placeholders extremely close to `2^{-n}` (including a ~1e-5 floor), especially when its own bid/ask are 0. Those placeholders are left as `iv: null`; they are not passed through and are not replaced with a computed IV. After hours, some near-term expiries therefore have few or no non-null IVs, while a later expiry may have a subset. A failed or missing yfinance install leaves every `iv` null and notes the error; the Nasdaq chain is still returned.

## Alternatives checked and not used as the chain source

- Yahoo `v8/finance/chart` still returns an unofficial delayed underlying last without a chain.
- CBOE delayed JSON (`https://cdn.cboe.com/api/global/delayed_quotes/quotes/AAPL.json` and `.../options/AAPL.json`, redirected to `cdn-api.cboe.com`) returned Cloudflare 403 in this environment.

## Fair access

No public documented rate limit was found for `api.nasdaq.com`. Yahoo/yfinance is rate-limited in practice (429s on raw HTTP). The server throttles Nasdaq requests, sends a descriptive User-Agent, caps `get_chain` at two expiries, and does not scan large universes. Scope is US equities and liquid ETFs; most non-US symbols are expected to fail.
