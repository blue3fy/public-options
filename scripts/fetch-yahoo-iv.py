#!/usr/bin/env python3
"""Fetch unofficial delayed implied volatility from Yahoo Finance via yfinance.

Prints a JSON object to stdout. Does not invent IV. Yahoo's failed-solver
placeholders (values extremely close to 2^{-n}, including the ~1e-5 floor)
are returned as null.
"""

from __future__ import annotations

import argparse
import json
import math
import sys


def is_yahoo_placeholder_iv(value) -> bool:
    if value is None:
        return True
    try:
        iv = float(value)
    except (TypeError, ValueError):
        return True
    if not math.isfinite(iv) or iv <= 1e-4:
        return True
    # yfinance/Yahoo often returns 2^{-n} plus a ~1e-5 epsilon when the
    # implied-vol solver does not produce a real value (common when bid/ask are 0).
    for n in range(0, 16):
        base = 2.0 ** (-n)
        if abs(iv - base) < 2e-5:
            return True
    return False


def load_yfinance():
    try:
        import yfinance as yf
    except ImportError as exc:
        raise SystemExit(
            json.dumps(
                {
                    "ok": False,
                    "error": "yfinance is not installed in this Python. From the plugin root: python3 -m venv .venv && .venv/bin/pip install -r requirements.txt",
                    "detail": str(exc),
                }
            )
        )
    return yf


def yahoo_symbol(ticker: str) -> str:
    # Nasdaq class-B symbols use a dot (BRK.B); Yahoo uses a hyphen (BRK-B).
    if "." in ticker and "-" not in ticker:
        return ticker.replace(".", "-")
    return ticker


def contract_iv(row) -> float | None:
    raw = row.get("impliedVolatility") if hasattr(row, "get") else row["impliedVolatility"]
    if is_yahoo_placeholder_iv(raw):
        return None
    return float(raw)


def extract_side(df, right: str) -> list[dict]:
    out = []
    if df is None or getattr(df, "empty", True):
        return out
    for _, row in df.iterrows():
        strike = row.get("strike")
        try:
            strike_n = float(strike)
        except (TypeError, ValueError):
            continue
        if not math.isfinite(strike_n):
            continue
        out.append({"right": right, "strike": strike_n, "iv": contract_iv(row)})
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description="Fetch unofficial delayed Yahoo IV via yfinance.")
    parser.add_argument("ticker")
    parser.add_argument("expiries", nargs="+", help="Expiration dates YYYY-MM-DD")
    args = parser.parse_args()
    ticker = args.ticker.strip().upper()
    expiries = args.expiries
    yf = load_yfinance()
    symbol = yahoo_symbol(ticker)
    try:
        session = yf.Ticker(symbol)
        version = getattr(yf, "__version__", None)
        results = []
        notes = [
            "Yahoo Finance has no official public API. IV is unofficial and delayed.",
            "Values extremely close to 2^{-n} (Yahoo failed-solver placeholders) are left null.",
        ]
        for expiry in expiries:
            try:
                chain = session.option_chain(expiry)
            except Exception as exc:
                results.append({"expiry": expiry, "ok": False, "error": str(exc), "contracts": []})
                continue
            contracts = extract_side(chain.calls, "C") + extract_side(chain.puts, "P")
            provided = sum(1 for c in contracts if c["iv"] is not None)
            results.append(
                {
                    "expiry": expiry,
                    "ok": True,
                    "contracts": contracts,
                    "iv_count": provided,
                    "row_count": len(contracts),
                }
            )
        payload = {
            "ok": any(item.get("ok") for item in results),
            "ticker": ticker,
            "yahoo_symbol": symbol,
            "quote": "public-delayed",
            "source": f"yfinance {version} unofficial delayed Yahoo Finance v7/finance/options",
            "library": "yfinance",
            "library_version": version,
            "results": results,
            "notes": notes,
        }
        if not payload["ok"]:
            payload["error"] = "yfinance returned no option chain for the requested expiries."
        json.dump(payload, sys.stdout, allow_nan=False)
        sys.stdout.write("\n")
        return 0 if payload["ok"] else 2
    except Exception as exc:
        json.dump(
            {
                "ok": False,
                "ticker": ticker,
                "yahoo_symbol": symbol,
                "quote": "none",
                "error": str(exc),
            },
            sys.stdout,
        )
        sys.stdout.write("\n")
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
