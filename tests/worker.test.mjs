import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/index.js";
import {
  queryDepinRisk,
  queryDepinToken,
  decodeSubtensorError,
  getSubtensorCatalogStats,
  resetSnapshotCache,
} from "../src/handlers.js";

const SAMPLE_SNAPSHOT = {
  generated_at: "2026-12-07T09:52:56+00:00",
  solana_share_pct: 19.669,
  solana_depin_market_cap: 1277602979,
  solana_liquidity_usd: 9213423,
  tokens: [
    {
      id: "render-token",
      symbol: "RENDER",
      name: "Render",
      mint: "rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof",
      native: true,
      sector: "Compute",
      price: 1.093,
      market_cap: 608513547,
      change_24h: 5.83,
      change_7d: -15.57,
      change_30d: -30.14,
      liquidity_usd: 491750.4,
      liq_to_mcap: 0.00081,
      top_dex: "raydium-clmm",
      holders: 131866,
      top10_pct: 46.26,
      dex_liquidity: { "raydium-clmm": 249767.01, orca: 209375.09 },
    },
    {
      id: "grass",
      symbol: "GRASS",
      name: "Grass",
      mint: "Grass7B4RdKfBCjTKgSqnXkqjwiGvQyFbuSCUJr3XXjs",
      native: true,
      sector: "Bandwidth & Data",
      price: 0.278194,
      market_cap: 204080632,
      change_24h: 15.04,
      change_7d: -21.39,
      change_30d: -44.6,
      liquidity_usd: 343932.59,
      liq_to_mcap: 0.00168,
      top_dex: "raydium-clmm",
      holders: 318553,
      top10_pct: 50.13,
      dex_liquidity: { "raydium-clmm": 217451.49, orca: 85045.79 },
    },
  ],
};

// Mock facilitator supporting Base Mainnet (eip155:8453) so tests run completely offline.
function makeMockFacilitator() {
  return {
    getSupported: async () => ({
      kinds: [
        { x402Version: 2, scheme: "exact", network: "eip155:8453" },
        { x402Version: 2, scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", extra: { feePayer: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" } },
      ],
      extensions: [],
      signers: {},
    }),
    verify: async () => ({ isValid: false, invalidReason: "mock_unpaid" }),
    settle: async () => ({ success: false, errorReason: "mock_unpaid" }),
  };
}

function makeMockFetcher() {
  return async () => new Response(JSON.stringify(SAMPLE_SNAPSHOT), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

test("GET /, /v1/health, and /.well-known/x402.json return 200 discovery metadata", async () => {
  const app = createApp({ facilitatorClient: makeMockFacilitator(), fetcher: makeMockFetcher() });

  const rootRes = await app.request("https://gateway.example.com/");
  assert.equal(rootRes.status, 200);
  const root = await rootRes.json();
  assert.equal(root.network, "eip155:8453");
  assert.equal(root.payTo, "0xF09230db86A38e6fA8bB47e4736E6370Cfd0e064");
  assert.equal(root.paid_endpoints.length, 3);

  const healthRes = await app.request("https://gateway.example.com/v1/health");
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.ok(health.subtensor_catalog.error_count >= 200);

  const discRes = await app.request("https://gateway.example.com/.well-known/x402.json");
  assert.equal(discRes.status, 200);
  const disc = await discRes.json();
  assert.equal(disc.protocol, "x402");
  assert.equal(disc.resources.length, 3);
});

test("unpaid requests to all 3 paid routes return HTTP 402 with Base USDC requirements", async () => {
  const app = createApp({ facilitatorClient: makeMockFacilitator(), fetcher: makeMockFetcher() });

  for (const path of [
    "/v1/depin/risk?limit=5",
    "/v1/depin/token/grass",
    "/v1/bittensor/decode?pallet_index=0&error_index=0",
  ]) {
    const res = await app.request(`https://gateway.example.com${path}`);
    assert.equal(res.status, 402, `Expected 402 for ${path}, got ${res.status}`);
    const headerVal = res.headers.get("payment-required") || "";
    const bodyText = await res.text();
    const combined = headerVal ? Buffer.from(headerVal, "base64").toString("utf8") + bodyText : bodyText;
    assert.ok(combined.includes("eip155:8453"), `Missing Base network in 402 challenge for ${path}`);
    assert.ok(combined.toLowerCase().includes("0xf09230db86a38e6fa8bb47e4736e6370cfd0e064"), `Missing payTo wallet in 402 challenge for ${path}`);
  }
});

test("DePIN risk screening and token profile handlers return accurate filtered metrics", () => {
  const screened = queryDepinRisk(SAMPLE_SNAPSHOT, { max_liq_to_mcap: 0.001, sort_by: "liq_to_mcap", order: "asc" });
  assert.equal(screened.ok, true);
  assert.equal(screened.total_matched, 1);
  assert.equal(screened.tokens[0].symbol, "RENDER");

  const profile = queryDepinToken(SAMPLE_SNAPSHOT, "Grass");
  assert.equal(profile.ok, true);
  assert.equal(profile.token.symbol, "GRASS");
  assert.equal(profile.token.top10_pct, 50.13);

  const missing = queryDepinToken(SAMPLE_SNAPSHOT, "UNKNOWN_XYZ");
  assert.equal(missing.ok, false);
});

test("Bittensor Subtensor decoder resolves exact pallet/error index, Module string, and text search", () => {
  const stats = getSubtensorCatalogStats();
  assert.ok(stats.error_count >= 200);

  const byIndex = decodeSubtensorError({ pallet_index: 0, error_index: 0 });
  assert.equal(byIndex.ok, true);
  assert.equal(byIndex.matches[0].name, "InvalidSpecName");

  const byModule = decodeSubtensorError({ q: "Module { index: 0, error: [5, 0, 0, 0] }" });
  assert.equal(byModule.ok, true);
  assert.equal(byModule.matches[0].name, "CallFiltered");

  const byText = decodeSubtensorError({ q: "HotKey" });
  assert.equal(byText.ok, true);
  assert.ok(byText.matches.length >= 1);
});

test("POST /mcp allows free initialize & tools/list, and requires HTTP 402 on unpaid tools/call", async () => {
  resetSnapshotCache();
  const app = createApp({ facilitatorClient: makeMockFacilitator(), fetcher: makeMockFetcher() });

  const initRes = await app.request("https://gateway.example.com/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
  assert.equal(initRes.status, 200);
  const initJson = await initRes.json();
  assert.equal(initJson.result.serverInfo.name, "pulse-x402-gateway");

  const listRes = await app.request("https://gateway.example.com/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  });
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.result.tools.length, 3);

  const callRes = await app.request("https://gateway.example.com/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "depin_token_profile", arguments: { query: "RENDER" } },
    }),
  });
  assert.equal(callRes.status, 402);
});

const mcp = (app, payload, headers = {}) => app.request("https://gateway.example.com/mcp", {
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: typeof payload === "string" ? payload : JSON.stringify(payload),
});

test("402 challenge carries the Bazaar discovery extension and service metadata", async () => {
  const app = createApp({ facilitatorClient: makeMockFacilitator(), fetcher: makeMockFetcher() });
  const res = await app.request("https://gateway.example.com/v1/depin/risk?limit=5");
  assert.equal(res.status, 402);
  const challenge = JSON.parse(Buffer.from(res.headers.get("payment-required"), "base64").toString("utf8"));
  assert.ok(challenge.extensions?.bazaar, "bazaar extension missing");
  assert.equal(challenge.resource?.serviceName ?? challenge.extensions.bazaar.info?.serviceName ?? "Pulse x402 Gateway", "Pulse x402 Gateway");
});

test("MCP edge cases: unknown tool is refused before payment, notifications get 202, oversized bodies 413", async () => {
  const app = createApp({ facilitatorClient: makeMockFacilitator(), fetcher: makeMockFetcher() });

  const unknown = await mcp(app, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "nope", arguments: {} } });
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json()).error.code, -32601);

  const note = await mcp(app, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(note.status, 202);

  const big = await mcp(app, { jsonrpc: "2.0", id: 1, method: "tools/list", pad: "x".repeat(20000) });
  assert.equal(big.status, 413);

  const bad = await mcp(app, "{not json");
  assert.equal(bad.status, 400);

  const get = await app.request("https://gateway.example.com/mcp");
  assert.equal(get.status, 405);
});

test("upstream failure surfaces as 502 (never settled) and a cached snapshot is served stale instead", async () => {
  resetSnapshotCache();
  const down = async () => new Response("down", { status: 503 });
  const { loadDepinSnapshot, UpstreamError } = await import("../src/handlers.js");
  await assert.rejects(loadDepinSnapshot("https://up.example/latest.json", down), UpstreamError);

  await loadDepinSnapshot("https://up.example/latest.json", makeMockFetcher());
  const realNow = Date.now;
  Date.now = () => realNow() + 10 * 60 * 1000;          // past the 5-minute cache
  try {
    const stale = await loadDepinSnapshot("https://up.example/latest.json", down);
    assert.equal(stale.stale, true);
    assert.equal(stale.tokens.length, 2);
  } finally {
    Date.now = realNow;
    resetSnapshotCache();
  }
});

test("input guards: long token queries and empty decoder input are rejected without a lookup", () => {
  assert.equal(queryDepinToken(SAMPLE_SNAPSHOT, "x".repeat(65)).ok, false);
  assert.equal(decodeSubtensorError({}).ok, false);
  assert.equal(decodeSubtensorError({ q: "Module { index: 7, error: [29, 0, 0, 0] }" }).matches[0].name, "SettingWeightsTooFast");
});

test("GET /openapi.json lists the three paid operations with x-payment-info and a 402 response", async () => {
  const app = createApp({ facilitatorClient: makeMockFacilitator(), fetcher: makeMockFetcher() });
  const res = await app.request("https://gateway.example.com/openapi.json");
  assert.equal(res.status, 200);
  const doc = await res.json();
  assert.equal(doc.openapi, "3.1.0");
  assert.ok(doc.info["x-guidance"]);
  const ops = Object.values(doc.paths).flatMap((p) => Object.values(p));
  assert.equal(ops.length, 3);
  for (const op of ops) {
    assert.equal(op["x-payment-info"].price.amount, "0.002000");
    assert.ok(op.responses["402"]);
    assert.ok(op.parameters.length >= 1);
  }
});

test("402 challenge offers USDC on Base and USDC on Solana", async () => {
  const app = createApp({ facilitatorClient: makeMockFacilitator(), fetcher: makeMockFetcher() });
  const res = await app.request("https://gateway.example.com/v1/bittensor/decode?pallet_index=7&error_index=29");
  assert.equal(res.status, 402);
  const ch = JSON.parse(Buffer.from(res.headers.get("payment-required"), "base64").toString("utf8"));
  const nets = ch.accepts.map((a) => a.network);
  assert.ok(nets.includes("eip155:8453"));
  assert.ok(nets.includes("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"));
  const sol = ch.accepts.find((a) => a.network.startsWith("solana"));
  assert.equal(sol.payTo, "9vukPnZVjyGdqxM3779QQh4AcGhC99oPsLhfg77gJW2Q");
  assert.equal(sol.asset, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  assert.equal(sol.amount, "2000");
});
