import { Hono } from "hono";
import { cors } from "hono/cors";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { ExactSvmScheme } from "@x402/svm/exact/server";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import {
  loadDepinSnapshot,
  queryDepinRisk,
  queryDepinToken,
  decodeSubtensorError,
  getSubtensorCatalogStats,
  handleMcpJsonRpc,
  MCP_TOOL_NAMES,
  UpstreamError,
} from "./handlers.js";
import { buildOpenApi } from "./openapi.js";

const MAX_MCP_BODY_BYTES = 16 * 1024;
const SERVICE = { serviceName: "Pulse x402 Gateway", tags: ["solana", "depin", "liquidity", "analytics", "bittensor"] };

const DEFAULT_ENV = {
  PAY_TO_EVM: "0xF09230db86A38e6fA8bB47e4736E6370Cfd0e064",
  NETWORK: "eip155:8453",
  PAY_TO_SOL: "9vukPnZVjyGdqxM3779QQh4AcGhC99oPsLhfg77gJW2Q",
  NETWORK_SOL: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  FACILITATOR_URL: "https://facilitator.payai.network",
  DEPIN_SNAPSHOT_URL: "https://nguyenhuuthang1206-byte.github.io/solana-depin-pulse/data/latest.json",
  PRICE_USD: "$0.002",
};

function buildPaymentConfig(env) {
  const payTo = env.PAY_TO_EVM || DEFAULT_ENV.PAY_TO_EVM;
  const network = env.NETWORK || DEFAULT_ENV.NETWORK;
  const price = env.PRICE_USD || DEFAULT_ENV.PRICE_USD;
  // USDC on Base or USDC on Solana: the buyer picks whichever chain its wallet holds
  const accept = [{ scheme: "exact", price, network, payTo }];
  if (env.PAY_TO_SOL && env.NETWORK_SOL) {
    accept.push({ scheme: "exact", price, network: env.NETWORK_SOL, payTo: env.PAY_TO_SOL });
  }

  const route = (description, discovery) => ({
    accepts: accept,
    description,
    mimeType: "application/json",
    ...SERVICE,
    extensions: declareDiscoveryExtension(discovery),
  });

  return {
    "GET /v1/depin/risk": route(
      "Screen and rank Solana DePIN tokens by DEX liquidity coverage, top-10 holder concentration, market cap, and sector.",
      {
        method: "GET",
        input: { max_liq_to_mcap: "0.005", min_market_cap: "10000000", limit: "5" },
        inputSchema: {
          properties: {
            sector: { type: "string", description: "Sector name filter, e.g. Compute, Wireless" },
            native_only: { type: "string", enum: ["true", "false"], description: "Solana-native tokens only (default true)" },
            min_market_cap: { type: "string", description: "Minimum market cap in USD" },
            max_liq_to_mcap: { type: "string", description: "Maximum Solana DEX liquidity / market cap ratio" },
            min_top10_pct: { type: "string", description: "Minimum share held by the top 10 wallets, in %" },
            sort_by: { type: "string", enum: ["market_cap", "liquidity_usd", "liq_to_mcap", "top10_pct", "change_7d", "change_30d"] },
            order: { type: "string", enum: ["asc", "desc"] },
            limit: { type: "string", description: "1-25, default 10" },
          },
        },
        output: { example: { ok: true, generated_at: "2026-12-07T09:52:56+00:00", total_matched: 5, tokens: [{ symbol: "BLESS", market_cap_usd: 29300000, liq_to_mcap_pct: 0.049, top10_pct: 61.2 }] } },
      },
    ),
    "GET /v1/depin/token/:query": route(
      "Detailed Solana DePIN token profile with per-DEX liquidity breakdown, holder count, top-10 share, and mint.",
      {
        method: "GET",
        pathParams: { query: "grass" },
        pathParamsSchema: { properties: { query: { type: "string", description: "Symbol, name, CoinGecko id or Solana mint" } }, required: ["query"] },
        output: { example: { ok: true, token: { symbol: "GRASS", price_usd: 0.278, market_cap_usd: 204080632, solana_liquidity_usd: 343932.59, top10_pct: 50.13, dex_liquidity: { "raydium-clmm": 217451.49 } } } },
      },
    ),
    "GET /v1/bittensor/decode": route(
      "Decode Bittensor Subtensor pallet errors by (pallet_index, error_index) or error text/name.",
      {
        method: "GET",
        input: { pallet_index: "7", error_index: "29" },
        inputSchema: {
          properties: {
            pallet_index: { type: "string" },
            error_index: { type: "string" },
            q: { type: "string", description: "Error name, text, or a Module { index: 7, error: [29, 0, 0, 0] } snippet" },
          },
        },
        output: { example: { ok: true, matches: [{ pallet: "SubtensorModule", pallet_index: 7, error_index: 29, name: "SettingWeightsTooFast" }] } },
      },
    ),
    "POST /mcp": {
      accepts: accept,
      description: "Execute paid MCP tools (depin_screen_risk, depin_token_profile, bittensor_decode_error).",
      mimeType: "application/json",
      ...SERVICE,
    },
  };
}

/**
 * Create the Hono app with x402 payment gating and MCP endpoint.
 * Accepts optional overrides for testing without hitting live facilitator/network.
 */
export function createApp(overrides = {}) {
  const app = new Hono();
  const fetcher = overrides.fetcher || fetch;

  app.use("*", cors({
    origin: "*",
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "X-PAYMENT", "PAYMENT-SIGNATURE", "Authorization"],
    exposeHeaders: ["X-PAYMENT-RESPONSE", "PAYMENT-REQUIRED", "PAYMENT-RESPONSE"],
  }));

  // Cached per-app x402 middleware instance (initialized lazily from Cloudflare env bindings).
  let cachedMw = null;
  let cachedKey = "";

  async function getX402Middleware(c) {
    const env = { ...DEFAULT_ENV, ...(c.env || {}), ...(overrides.env || {}) };
    const key = `${env.FACILITATOR_URL}|${env.NETWORK}|${env.PAY_TO_EVM}|${env.NETWORK_SOL}|${env.PAY_TO_SOL}|${env.PRICE_USD}`;
    if (!cachedMw || cachedKey !== key) {
      const facilitator = overrides.facilitatorClient || new HTTPFacilitatorClient({ url: env.FACILITATOR_URL });
      const server = new x402ResourceServer(facilitator)
        .register(env.NETWORK, new ExactEvmScheme())
        .register(env.NETWORK_SOL, new ExactSvmScheme())
        .registerExtension(bazaarResourceServerExtension);
      await server.initialize();
      cachedMw = paymentMiddleware(buildPaymentConfig(env), server, undefined, undefined, false);
      cachedKey = key;
    }
    return cachedMw;
  }

  app.use("/v1/*", async (c, next) => {
    if (c.req.path === "/v1/health") {
      return next();
    }
    const mw = await getX402Middleware(c);
    return mw(c, next);
  });

  // Gate MCP tools/call behind x402 while keeping initialize and tools/list free for discovery.
  app.use("/mcp", async (c, next) => {
    if (c.req.method !== "POST") {
      return next();
    }
    const declared = Number(c.req.header("content-length") || 0);
    const raw = await c.req.raw.clone().text();
    if (declared > MAX_MCP_BODY_BYTES || raw.length > MAX_MCP_BODY_BYTES) {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body too large" } }, 413);
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }, 400);
    }
    if (body?.method === "tools/call") {
      const name = body?.params?.name;
      if (!MCP_TOOL_NAMES().has(name)) {
        // answer before the payment step so nobody pays for a typo
        return c.json({ jsonrpc: "2.0", id: body?.id ?? null, error: { code: -32601, message: `Unknown tool: ${name}` } }, 400);
      }
      const mw = await getX402Middleware(c);
      return mw(c, next);
    }
    return next();
  });

  app.get("/mcp", (c) => c.json({ error: "Use POST with a JSON-RPC 2.0 body." }, 405, { Allow: "POST" }));

  app.get("/", (c) => {
    const env = { ...DEFAULT_ENV, ...(c.env || {}), ...(overrides.env || {}) };
    const stats = getSubtensorCatalogStats();
    return c.json({
      service: "pulse-x402-gateway",
      version: "1.1.0",
      protocol: "x402",
      network: env.NETWORK,
      payTo: env.PAY_TO_EVM,
      solana: { network: env.NETWORK_SOL, payTo: env.PAY_TO_SOL },
      price_per_call: env.PRICE_USD,
      facilitator: env.FACILITATOR_URL,
      discovery: "/.well-known/x402.json",
      openapi: "/openapi.json",
      mcp: "/mcp",
      subtensor_catalog: stats,
      paid_endpoints: [
        { method: "GET", path: "/v1/depin/risk", price: env.PRICE_USD, example: "/v1/depin/risk?max_liq_to_mcap=0.005&min_market_cap=10000000&limit=5" },
        { method: "GET", path: "/v1/depin/token/:query", price: env.PRICE_USD, example: "/v1/depin/token/grass" },
        { method: "GET", path: "/v1/bittensor/decode", price: env.PRICE_USD, example: "/v1/bittensor/decode?pallet_index=7&error_index=29" },
      ],
    });
  });

  app.get("/v1/health", (c) => {
    return c.json({
      ok: true,
      service: "pulse-x402-gateway",
      subtensor_catalog: getSubtensorCatalogStats(),
    });
  });

  app.get("/openapi.json", (c) => {
    const env = { ...DEFAULT_ENV, ...(c.env || {}), ...(overrides.env || {}) };
    return c.json(buildOpenApi(new URL(c.req.url).origin, env.PRICE_USD));
  });

  app.get("/.well-known/x402.json", (c) => {
    const env = { ...DEFAULT_ENV, ...(c.env || {}), ...(overrides.env || {}) };
    const origin = new URL(c.req.url).origin;
    const networks = env.PAY_TO_SOL && env.NETWORK_SOL ? [env.NETWORK, env.NETWORK_SOL] : [env.NETWORK];
    return c.json({
      version: 1,
      protocol: "x402",
      name: "Pulse x402 Gateway",
      description: "Pay-per-call Solana DePIN liquidity risk analytics and Bittensor Subtensor error decoder settled in USDC on Base or Solana.",
      network: env.NETWORK,
      networks,
      payTo: env.PAY_TO_EVM,
      solana: env.PAY_TO_SOL && env.NETWORK_SOL ? { network: env.NETWORK_SOL, payTo: env.PAY_TO_SOL } : undefined,
      mcp: `${origin}/mcp`,
      resources: [
        {
          url: `${origin}/v1/depin/risk`,
          method: "GET",
          price: env.PRICE_USD,
          network: env.NETWORK,
          networks,
          description: "Screen Solana DePIN tokens by DEX liquidity coverage, top-10 holder concentration, and sector.",
        },
        {
          url: `${origin}/v1/depin/token/{query}`,
          method: "GET",
          price: env.PRICE_USD,
          network: env.NETWORK,
          networks,
          description: "Full profile for a Solana DePIN token including per-DEX liquidity breakdown and holder concentration.",
        },
        {
          url: `${origin}/v1/bittensor/decode`,
          method: "GET",
          price: env.PRICE_USD,
          network: env.NETWORK,
          networks,
          description: "Decode Bittensor Subtensor pallet errors by index or error text.",
        },
      ],
    });
  });

  app.get("/v1/depin/risk", async (c) => {
    const env = { ...DEFAULT_ENV, ...(c.env || {}), ...(overrides.env || {}) };
    const snapshot = await loadDepinSnapshot(env.DEPIN_SNAPSHOT_URL, fetcher);
    const result = queryDepinRisk(snapshot, {
      sector: c.req.query("sector"),
      native_only: c.req.query("native_only"),
      min_market_cap: c.req.query("min_market_cap"),
      max_liq_to_mcap: c.req.query("max_liq_to_mcap"),
      min_top10_pct: c.req.query("min_top10_pct"),
      sort_by: c.req.query("sort_by"),
      order: c.req.query("order"),
      limit: c.req.query("limit"),
    });
    return c.json(result);
  });

  app.get("/v1/depin/token/:query", async (c) => {
    const env = { ...DEFAULT_ENV, ...(c.env || {}), ...(overrides.env || {}) };
    const snapshot = await loadDepinSnapshot(env.DEPIN_SNAPSHOT_URL, fetcher);
    const result = queryDepinToken(snapshot, c.req.param("query"));
    return c.json(result, result.ok ? 200 : 404);
  });

  app.get("/v1/bittensor/decode", (c) => {
    const result = decodeSubtensorError({
      pallet_index: c.req.query("pallet_index") ?? c.req.query("index"),
      error_index: c.req.query("error_index") ?? c.req.query("error"),
      q: c.req.query("q"),
    });
    return c.json(result, result.ok ? 200 : 404);
  });

  app.post("/mcp", async (c) => {
    const env = { ...DEFAULT_ENV, ...(c.env || {}), ...(overrides.env || {}) };
    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }, 400);
    }
    const rpcRes = await handleMcpJsonRpc(body, env, fetcher);
    if (rpcRes === null) {
      return c.body(null, 202);
    }
    // a tool result with ok:false (e.g. token not found) answers 404, so the x402 payment is not settled
    return c.json(rpcRes, rpcRes.result?.isError ? 404 : 200);
  });

  app.notFound((c) => c.json({ ok: false, reason: "Not found. See / for the endpoint list." }, 404));

  app.onError((err, c) => {
    // errors never settle a payment: x402 only settles responses below HTTP 400
    if (err instanceof UpstreamError) {
      return c.json({ ok: false, reason: err.message }, 502);
    }
    return c.json({ ok: false, reason: "Internal error" }, 500);
  });

  return app;
}

export default createApp();
