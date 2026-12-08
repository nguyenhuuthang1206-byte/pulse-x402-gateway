// OpenAPI 3.1 document served at /openapi.json: the discovery contract listing tools read
// (x402scan and similar). Prices are decimal USD here; the 402 challenge carries atomic USDC units.

const tokenSchema = {
  type: "object",
  properties: {
    symbol: { type: "string" },
    name: { type: "string" },
    sector: { type: "string" },
    price_usd: { type: ["number", "null"] },
    market_cap_usd: { type: ["number", "null"] },
    solana_liquidity_usd: { type: ["number", "null"] },
    liq_to_mcap_pct: { type: ["number", "null"] },
    top10_pct: { type: ["number", "null"] },
  },
};

const json = (schema) => ({ content: { "application/json": { schema } } });

export function buildOpenApi(origin, price) {
  const amount = String(price).replace("$", "");
  const paid = (operation) => ({
    ...operation,
    "x-payment-info": {
      price: { mode: "fixed", currency: "USD", amount: Number(amount).toFixed(6) },
      protocols: [{ x402: {} }],
    },
    responses: {
      200: { description: "Successful response", ...json(operation.output) },
      402: { description: "Payment Required" },
      ...(operation.extraResponses || {}),
    },
  });
  const strip = ({ output, extraResponses, ...rest }) => rest;
  const q = (name, schema, description) => ({ name, in: "query", required: false, schema, description });

  const ops = {
    "/v1/depin/risk": {
      get: paid({
        operationId: "screenDepinRisk",
        summary: "Screen Solana DePIN tokens by liquidity coverage and holder concentration",
        tags: ["Solana DePIN"],
        parameters: [
          q("sector", { type: "string" }, "Sector filter, e.g. Compute, Wireless"),
          q("native_only", { type: "string", enum: ["true", "false"] }, "Solana-native tokens only (default true)"),
          q("min_market_cap", { type: "number" }, "Minimum market cap in USD"),
          q("max_liq_to_mcap", { type: "number" }, "Maximum Solana DEX liquidity / market cap ratio, e.g. 0.005"),
          q("min_top10_pct", { type: "number" }, "Minimum share held by the top 10 wallets, in %"),
          q("sort_by", { type: "string", enum: ["market_cap", "liquidity_usd", "liq_to_mcap", "top10_pct", "change_7d", "change_30d"] }),
          q("order", { type: "string", enum: ["asc", "desc"] }),
          q("limit", { type: "integer", minimum: 1, maximum: 25 }, "Default 10"),
        ],
        output: {
          type: "object",
          properties: { ok: { type: "boolean" }, generated_at: { type: "string" }, total_matched: { type: "integer" }, tokens: { type: "array", items: tokenSchema } },
          required: ["ok", "tokens"],
        },
      }),
    },
    "/v1/depin/token/{query}": {
      get: paid({
        operationId: "getDepinToken",
        summary: "Full profile of one Solana DePIN token: per-DEX liquidity, holders, top-10 share, mint",
        tags: ["Solana DePIN"],
        parameters: [{ name: "query", in: "path", required: true, schema: { type: "string", minLength: 1, maxLength: 64 }, description: "Symbol, name, CoinGecko id or Solana mint, e.g. grass" }],
        output: { type: "object", properties: { ok: { type: "boolean" }, generated_at: { type: "string" }, token: tokenSchema }, required: ["ok", "token"] },
        extraResponses: { 404: { description: "Token not found (not charged)" } },
      }),
    },
    "/v1/bittensor/decode": {
      get: paid({
        operationId: "decodeSubtensorError",
        summary: "Decode a Bittensor Subtensor error by pallet/error index, name or Module {...} text",
        tags: ["Bittensor"],
        parameters: [
          q("pallet_index", { type: "integer" }, "e.g. 7"),
          q("error_index", { type: "integer" }, "e.g. 29"),
          q("q", { type: "string", maxLength: 200 }, "Error name, text, or Module { index: 7, error: [29, 0, 0, 0] }"),
        ],
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            spec_version: { type: "integer" },
            matches: { type: "array", items: { type: "object", properties: { pallet: { type: "string" }, pallet_index: { type: "integer" }, error_index: { type: "integer" }, name: { type: "string" }, docs: { type: "string" } } } },
          },
          required: ["ok"],
        },
        extraResponses: { 404: { description: "No matching error (not charged)" } },
      }),
    },
  };
  for (const path of Object.values(ops)) for (const m of Object.keys(path)) path[m] = strip(path[m]);

  return {
    openapi: "3.1.0",
    info: {
      title: "Pulse x402 Gateway",
      version: "1.1.0",
      description: "Pay-per-call Solana DePIN liquidity analytics and Bittensor Subtensor error decoding, settled in USDC on Base.",
      "x-guidance": "Use GET /v1/depin/risk to rank Solana-native DePIN tokens by how thin their DEX liquidity is relative to market cap (max_liq_to_mcap, min_market_cap, limit). Use GET /v1/depin/token/{query} for one token's full liquidity and holder profile. Use GET /v1/bittensor/decode with pallet_index and error_index (or q) to explain a Subtensor extrinsic error. Every call costs $0.002 USDC on Base via x402; misses and bad input are not charged. The same tools are available over MCP at POST /mcp.",
    },
    servers: [{ url: origin }],
    paths: ops,
  };
}
