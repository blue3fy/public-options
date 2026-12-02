#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
const notes = [];

function readJson(name) {
  return JSON.parse(readFileSync(resolve(root, name), "utf8"));
}

function fail(msg) {
  failures.push(msg);
  console.error(`FAIL: ${msg}`);
}

function ok(msg) {
  notes.push(msg);
  console.log(`OK: ${msg}`);
}

const plugin = readJson("plugin.json");
if (plugin.$schema !== "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json") fail("plugin.json $schema");
else ok("plugin.json $schema");
if (!/^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(plugin.name)) fail(`plugin name ${plugin.name}`);
else ok(`plugin name ${plugin.name}`);
const allowedPlugin = new Set(["$schema", "name", "version", "description", "author", "homepage", "repository", "license", "keywords", "extensions"]);
for (const key of Object.keys(plugin)) {
  if (!allowedPlugin.has(key)) fail(`plugin.json unknown field ${key}`);
}
if (!plugin.version || !plugin.description || !plugin.author?.name) fail("plugin.json missing version, description, or author.name");
else ok("plugin.json required metadata");

const mcp = readJson("mcp.json");
if (mcp.$schema !== "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json") fail("mcp.json $schema");
else ok("mcp.json $schema");
if (JSON.stringify(Object.keys(mcp).sort()) !== JSON.stringify(["$schema", "mcpServers"].sort())) {
  fail(`mcp.json top-level keys ${Object.keys(mcp)}`);
} else ok("mcp.json top-level keys");
const server = mcp.mcpServers?.["public-options"];
if (!server || server.type !== "stdio" || server.command !== "node") fail("mcp server type/command");
else ok("mcp stdio command is node");
if (JSON.stringify(server.args) !== JSON.stringify(["./server.mjs"])) fail("mcp args");
else ok("mcp args ./server.mjs");
if (server.cwd !== "${PLUGIN_ROOT}") fail("mcp cwd");
else ok("mcp cwd ${PLUGIN_ROOT}");
if (server.env?.PUBLIC_OPTIONS_USER_AGENT !== "${PUBLIC_OPTIONS_USER_AGENT}") fail("mcp env PUBLIC_OPTIONS_USER_AGENT placeholder");
else ok("mcp env uses ${PUBLIC_OPTIONS_USER_AGENT} placeholder");
if (server.env?.PUBLIC_OPTIONS_PYTHON !== "${PUBLIC_OPTIONS_PYTHON}") fail("mcp env PUBLIC_OPTIONS_PYTHON placeholder");
else ok("mcp env uses ${PUBLIC_OPTIONS_PYTHON} placeholder");

if (!existsSync(resolve(root, "skills/public-options/SKILL.md"))) fail("missing skill");
else ok("skill at skills/public-options/SKILL.md");
if (!existsSync(resolve(root, "server.mjs"))) fail("missing server.mjs");
else ok("server.mjs present");
if (!existsSync(resolve(root, "DESIGN.md"))) fail("missing DESIGN.md");
else ok("DESIGN.md present");

const gitignore = readFileSync(resolve(root, ".gitignore"), "utf8");
if (!/^(\s*)\.env$/m.test(gitignore)) fail(".gitignore does not ignore .env");
else ok(".gitignore ignores .env");

const trackedFiles = [
  "plugin.json",
  "mcp.json",
  "server.mjs",
  "README.md",
  "DESIGN.md",
  "skills/public-options/SKILL.md",
  ".env.example",
  "scripts/prove-local.mjs",
  "scripts/fetch-yahoo-iv.py",
  "requirements.txt",
];
if (!existsSync(resolve(root, "scripts/fetch-yahoo-iv.py"))) fail("missing scripts/fetch-yahoo-iv.py");
else ok("IV helper scripts/fetch-yahoo-iv.py present");
if (!existsSync(resolve(root, "requirements.txt"))) fail("missing requirements.txt");
else ok("requirements.txt present");

function ensureVenv() {
  const py = resolve(root, ".venv/bin/python");
  const req = resolve(root, "requirements.txt");
  if (!existsSync(py)) {
    const created = spawnSync("python3", ["-m", "venv", resolve(root, ".venv")], { cwd: root, stdio: "inherit" });
    if (created.status !== 0) {
      fail("failed to create plugin .venv");
      return;
    }
  }
  const check = spawnSync(py, ["-c", "import yfinance; print(yfinance.__version__)"], {
    encoding: "utf8",
    cwd: root,
  });
  if (check.status !== 0) {
    const inst = spawnSync(py, ["-m", "pip", "install", "-r", req], { cwd: root, stdio: "inherit" });
    if (inst.status !== 0) {
      fail("failed to install requirements into plugin .venv");
      return;
    }
  }
  const verified = spawnSync(py, ["-c", "import yfinance; print(yfinance.__version__)"], {
    encoding: "utf8",
    cwd: root,
  });
  const version = (verified.stdout || "").trim();
  if (verified.status === 0 && version) ok(`plugin .venv yfinance ${version}`);
  else fail("yfinance missing from plugin .venv after install");
}

ensureVenv();
const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
for (const name of trackedFiles) {
  const text = readFileSync(resolve(root, name), "utf8");
  const emails = text.match(emailRe) || [];
  if (emails.length) fail(`tracked file ${name} contains an email: ${emails.join(", ")}`);
}

class McpClient {
  constructor() {
    this.buf = "";
    this.pending = new Map();
    this.child = spawn("node", ["./server.mjs"], {
      cwd: root,
      env: process.env,
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id != null && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      }
    });
    this.nextId = 1;
  }

  request(method, params) {
    const id = this.nextId++;
    const p = new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }, 90000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
    });
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return p;
  }

  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  close() {
    try {
      this.child.stdin.end();
    } catch {}
    this.child.kill();
  }
}

function parseTool(result) {
  const text = result?.content?.[0]?.text || "";
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { isError: !!result?.isError, data };
}

function midCheck(c) {
  if (c.bid != null && c.ask != null && c.bid > 0 && c.ask > 0) {
    return c.mid === (c.bid + c.ask) / 2;
  }
  return c.mid === c.last || (c.mid == null && c.last == null);
}

async function runMcp() {
  const client = new McpClient();
  try {
    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "prove-local", version: "0.1.0" },
    });
    if (init.protocolVersion !== "2024-11-05") fail(`protocolVersion ${init.protocolVersion}`);
    else ok(`initialize protocolVersion ${init.protocolVersion}`);
    if (init.serverInfo?.name !== "public-options") fail("serverInfo.name");
    else ok(`serverInfo ${init.serverInfo.name}@${init.serverInfo.version}`);
    client.notify("notifications/initialized");

    const listed = await client.request("tools/list");
    const names = (listed.tools || []).map((t) => t.name).sort();
    const expected = ["get_chain", "get_quote", "list_expiries"];
    if (JSON.stringify(names) !== JSON.stringify(expected)) fail(`tools ${names}`);
    else ok(`tools/list ${names.join(", ")}`);

    const quoted = parseTool(
      await client.request("tools/call", { name: "get_quote", arguments: { ticker: "AAPL" } })
    );
    if (quoted.isError) fail(`get_quote error ${JSON.stringify(quoted.data)}`);
    else {
      const q = quoted.data;
      const lastOk = typeof q.last === "number" && Number.isFinite(q.last);
      if (q.ok === true && q.quote === "public-delayed" && q.ticker === "AAPL" && q.as_of && lastOk) {
        ok(`get_quote AAPL last=${q.last} as_of=${q.as_of} market_status=${q.market_status} session_close=${q.session_close} currency=${q.currency}`);
      } else fail(`get_quote unexpected ${JSON.stringify(quoted.data).slice(0, 800)}`);
    }

    const expiriesRes = parseTool(
      await client.request("tools/call", { name: "list_expiries", arguments: { ticker: "AAPL" } })
    );
    if (expiriesRes.isError) fail(`list_expiries error ${JSON.stringify(expiriesRes.data)}`);
    else {
      const e = expiriesRes.data;
      const dates = e.expiries || [];
      const allIso = dates.length > 0 && dates.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
      if (e.ok === true && e.quote === "public-delayed" && e.ticker === "AAPL" && e.as_of && allIso) {
        ok(`list_expiries AAPL n=${dates.length} first=${dates[0]} last=${dates[dates.length - 1]}`);
      } else fail(`list_expiries unexpected ${JSON.stringify(expiriesRes.data).slice(0, 800)}`);
    }

    const expiryList = expiriesRes.isError ? [] : expiriesRes.data.expiries || [];
    // Prefer a full strike list (money=all). Near-term expiries may have all-null
    // IV after hours because Yahoo placeholders are dropped; try a few dates.
    const toTry = expiryList.slice(0, 6);
    if (toTry.length === 0) fail("no expiry available to prove get_chain");
    let proved = false;
    for (const expiry of toTry) {
      const chainRes = parseTool(
        await client.request("tools/call", {
          name: "get_chain",
          arguments: { ticker: "AAPL", expiry, money: "all" },
        })
      );
      if (chainRes.isError) {
        fail(`get_chain ${expiry} error ${JSON.stringify(chainRes.data)}`);
        continue;
      }
      const c = chainRes.data;
      const contracts = c.contracts || [];
      const midOk = contracts.length > 0 && contracts.every(midCheck);
      const withIv = contracts.filter((x) => typeof x.iv === "number" && Number.isFinite(x.iv) && x.iv > 0);
      const rightsOk = contracts.every((x) => x.right === "C" || x.right === "P");
      const expiryOk = contracts.every((x) => x.expiry === expiry);
      const fieldsOk = contracts.every(
        (x) => x.ticker === "AAPL" && typeof x.strike === "number" && "bid" in x && "ask" in x && "mid" in x && "volume" in x && "open_interest" in x && "iv" in x
      );
      const shapeOk =
        c.ok === true &&
        c.quote === "public-delayed" &&
        c.ticker === "AAPL" &&
        c.as_of &&
        typeof c.underlying_last === "number" &&
        JSON.stringify(c.expiries_used) === JSON.stringify([expiry]) &&
        midOk &&
        rightsOk &&
        expiryOk &&
        fieldsOk;
      if (!shapeOk) {
        fail(`get_chain ${expiry} unexpected ${JSON.stringify(chainRes.data).slice(0, 1200)}`);
        continue;
      }
      if (withIv.length === 0) {
        ok(`get_chain AAPL expiry=${expiry} n=${contracts.length} iv_non_null=0/${contracts.length} (Yahoo placeholders left null; trying another expiry)`);
        continue;
      }
      const sample = withIv.find((x) => x.bid > 0 && x.ask > 0) || withIv[0];
      ok(
        `get_chain AAPL expiry=${expiry} n=${contracts.length} iv_non_null=${withIv.length}/${contracts.length} underlying_last=${c.underlying_last} iv_source=${c.iv_source} sample=${JSON.stringify({
          expiry: sample.expiry,
          right: sample.right,
          strike: sample.strike,
          bid: sample.bid,
          ask: sample.ask,
          mid: sample.mid,
          last: sample.last,
          iv: sample.iv,
          volume: sample.volume,
          open_interest: sample.open_interest,
        })}`
      );
      proved = true;
      break;
    }
    if (!proved && toTry.length) fail("no AAPL expiry in the first six listed dates had a non-null, non-placeholder IV");
  } finally {
    client.close();
  }
}

try {
  await runMcp();
} catch (err) {
  fail(err.message);
}

console.log(`\n${failures.length === 0 ? "PROVE PASSED" : "PROVE FAILED"} (${failures.length} failure(s))`);
if (failures.length) process.exit(1);
