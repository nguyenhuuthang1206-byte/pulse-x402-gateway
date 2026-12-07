import subtensorData from "./data/subtensor-errors.json" with { type: "json" };

const CACHE_TTL_MS = 5 * 60 * 1000;
let snapshotCache = { url: null, fetchedAt: 0, data: null };

function round(val, digits = 4) {
  if (typeof val !== "number" || !Number.isFinite(val)) return null;
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

function compactToken(t) {
  return {
    id: t.id,
    symbol: t.symbol,
    name: t.name,
    sector: t.sector,
    native: Boolean(t.native),
    price_usd: round(t.price, 6),
    market_cap_usd: round(t.market_cap, 2),
    change_24h_pct: round(t.change_24h, 2),
    change_7d_pct: round(t.change_7d, 2),
    change_30d_pct: round(t.change_30d, 2),
    solana_liquidity_usd: round(t.liquidity_usd, 2),
    liq_to_mcap_ratio: round(t.liq_to_mcap, 5),
    liq_to_mcap_pct: typeof t.liq_to_mcap === "number" ? round(t.liq_to_mcap * 100, 3) : null,
    top_dex: t.top_dex || null,
    holders: typeof t.holders === "number" ? t.holders : null,
    top10_pct: round(t.top10_pct, 2),
  };
}

const UPSTREAM_TIMEOUT_MS = 8000;

/**
 * Fetch and cache the daily Solana DePIN snapshot JSON for 5 minutes on the edge.
 * If the upstream is down, a cached copy is served (marked stale) rather than failing the call.
 */
export async function loadDepinSnapshot(url, fetcher = fetch) {
  const now = Date.now();
  if (snapshotCache.data && snapshotCache.url === url && (now - snapshotCache.fetchedAt) < CACHE_TTL_MS) {
    return snapshotCache.data;
  }
  try {
    const res = await fetcher(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    if (!Array.isArray(data?.tokens) || !data.tokens.length) {
      throw new Error("snapshot has no tokens");
    }
    snapshotCache = { url, fetchedAt: now, data };
    return data;
  } catch (err) {
    if (snapshotCache.data && snapshotCache.url === url) {
      return { ...snapshotCache.data, stale: true };
    }
    throw new UpstreamError(`DePIN snapshot unavailable (${err.message})`);
  }
}

export class UpstreamError extends Error {}

export function resetSnapshotCache() {
  snapshotCache = { url: null, fetchedAt: 0, data: null };
}

const SORT_KEYS = new Set([
  "market_cap",
  "liquidity_usd",
  "liq_to_mcap",
  "top10_pct",
  "change_7d",
  "change_30d",
  "volume_24h_usd",
]);

/**
 * Screen and rank Solana DePIN tokens by liquidity coverage, concentration, or sector.
 */
export function queryDepinRisk(snapshot, params = {}) {
  let list = Array.isArray(snapshot?.tokens) ? snapshot.tokens.slice() : [];

  const nativeOnly = params.native_only === undefined
    ? true
    : (params.native_only === true || params.native_only === "true" || params.native_only === "1");
  if (nativeOnly) {
    list = list.filter((t) => Boolean(t.native));
  }

  if (typeof params.sector === "string" && params.sector.trim()) {
    const s = params.sector.trim().toLowerCase();
    list = list.filter((t) => (t.sector || "").toLowerCase().includes(s));
  }

  const minMcap = params.min_market_cap !== undefined && params.min_market_cap !== ""
    ? Number(params.min_market_cap) : null;
  if (minMcap !== null && Number.isFinite(minMcap)) {
    list = list.filter((t) => typeof t.market_cap === "number" && t.market_cap >= minMcap);
  }

  const maxRatio = params.max_liq_to_mcap !== undefined && params.max_liq_to_mcap !== ""
    ? Number(params.max_liq_to_mcap) : null;
  if (maxRatio !== null && Number.isFinite(maxRatio)) {
    list = list.filter((t) => typeof t.liq_to_mcap === "number" && t.liq_to_mcap <= maxRatio);
  }

  const minTop10 = params.min_top10_pct !== undefined && params.min_top10_pct !== ""
    ? Number(params.min_top10_pct) : null;
  if (minTop10 !== null && Number.isFinite(minTop10)) {
    list = list.filter((t) => typeof t.top10_pct === "number" && t.top10_pct >= minTop10);
  }

  const sortBy = SORT_KEYS.has(params.sort_by) ? params.sort_by : "liq_to_mcap";
  const order = params.order === "desc" ? "desc" : (params.order === "asc" ? "asc" : (sortBy === "liq_to_mcap" ? "asc" : "desc"));
  list = list.filter((t) => typeof t[sortBy] === "number" && Number.isFinite(t[sortBy]));
  list.sort((a, b) => (order === "asc" ? a[sortBy] - b[sortBy] : b[sortBy] - a[sortBy]));

  const parsedLimit = Number.parseInt(String(params.limit ?? "10"), 10);
  const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 25) : 10;

  return {
    ok: true,
    generated_at: snapshot.generated_at,
    ...(snapshot.stale ? { stale: true } : {}),
    solana_share_pct: round(snapshot.solana_share_pct, 2),
    solana_depin_market_cap_usd: snapshot.solana_depin_market_cap,
    solana_liquidity_usd: round(snapshot.solana_liquidity_usd, 2),
    filters: { native_only: nativeOnly, sector: params.sector || null, min_market_cap: minMcap, max_liq_to_mcap: maxRatio, min_top10_pct: minTop10, sort_by: sortBy, order, limit },
    total_matched: list.length,
    tokens: list.slice(0, limit).map(compactToken),
  };
}

/**
 * Look up one Solana DePIN token profile by id, symbol, name, or Solana mint address.
 */
export function queryDepinToken(snapshot, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q || q.length > 64) {
    return { ok: false, reason: "Provide a token id, symbol, name, or Solana mint address (up to 64 characters)." };
  }
  const tokens = Array.isArray(snapshot?.tokens) ? snapshot.tokens : [];
  const match =
    tokens.find((t) => (t.id || "").toLowerCase() === q)
    || tokens.find((t) => (t.symbol || "").toLowerCase() === q)
    || tokens.find((t) => (t.name || "").toLowerCase() === q)
    || tokens.find((t) => (t.mint || "").toLowerCase() === q)
    || tokens.find((t) => (t.name || "").toLowerCase().includes(q) || (t.symbol || "").toLowerCase().includes(q));

  if (!match) {
    return { ok: false, reason: `Token "${query}" was not found in the Solana DePIN dataset.` };
  }

  return {
    ok: true,
    generated_at: snapshot.generated_at,
    token: {
      ...compactToken(match),
      mint: match.mint || null,
      fdv_usd: round(match.fdv, 2),
      volume_total_24h_usd: round(match.volume_total_24h, 2),
      ath_usd: round(match.ath, 6),
      ath_change_pct: round(match.ath_change_pct, 2),
      ath_date: match.ath_date || null,
      pools: match.pools ?? null,
      dex_liquidity: match.dex_liquidity || {},
    },
  };
}

// Build flat index of all Subtensor pallet errors once at module load.
const FLAT_ERRORS = [];
for (const [palletName, palletObj] of Object.entries(subtensorData.pallets || {})) {
  for (const err of palletObj.errors || []) {
    FLAT_ERRORS.push({
      pallet: palletName,
      pallet_index: palletObj.index,
      error_index: err.index,
      name: err.name,
      docs: err.docs || "",
    });
  }
}

export function getSubtensorCatalogStats() {
  return {
    spec_version: subtensorData.spec_version,
    pallet_count: Object.keys(subtensorData.pallets || {}).length,
    error_count: FLAT_ERRORS.length,
  };
}

/**
 * Decode a Bittensor Subtensor error by (pallet_index, error_index) or free-text query.
 */
export function decodeSubtensorError(params = {}) {
  const hasPalletIdx = params.pallet_index !== undefined && params.pallet_index !== "";
  const hasErrIdx = params.error_index !== undefined && params.error_index !== "";

  if (hasPalletIdx && hasErrIdx) {
    const pIdx = Number.parseInt(String(params.pallet_index), 10);
    const eIdx = Number.parseInt(String(params.error_index), 10);
    const exact = FLAT_ERRORS.find((e) => e.pallet_index === pIdx && e.error_index === eIdx);
    if (!exact) {
      return {
        ok: false,
        spec_version: subtensorData.spec_version,
        reason: `No Subtensor error found for pallet_index=${pIdx}, error_index=${eIdx}.`,
      };
    }
    return { ok: true, spec_version: subtensorData.spec_version, matches: [exact] };
  }

  const rawQ = String(params.q || "").trim().slice(0, 200);
  if (!rawQ) {
    return {
      ok: false,
      spec_version: subtensorData.spec_version,
      reason: "Provide either pallet_index & error_index, or a search query (?q=HotKeyAccountNotExists or Module { index: 7, error: [29, 0, 0, 0] }).",
    };
  }

  // Try parsing Module { index: 7, error: [24, 0, 0, 0] } or "index: 7, error: 24"
  const modMatch = rawQ.match(/index\s*[:=]\s*(\d+).*?error\s*[:=]\s*(?:\[\s*)?(\d+)/i);
  if (modMatch) {
    const pIdx = Number.parseInt(modMatch[1], 10);
    const eIdx = Number.parseInt(modMatch[2], 10);
    const exact = FLAT_ERRORS.find((e) => e.pallet_index === pIdx && e.error_index === eIdx);
    if (exact) {
      return { ok: true, spec_version: subtensorData.spec_version, parsed_from_module: { pallet_index: pIdx, error_index: eIdx }, matches: [exact] };
    }
  }

  const q = rawQ.toLowerCase();
  const matches = FLAT_ERRORS
    .filter((e) => e.name.toLowerCase().includes(q) || e.docs.toLowerCase().includes(q) || e.pallet.toLowerCase().includes(q))
    .slice(0, 10);

  if (!matches.length) {
    return {
      ok: false,
      spec_version: subtensorData.spec_version,
      reason: `No Subtensor error matching "${rawQ}".`,
    };
  }

  return { ok: true, spec_version: subtensorData.spec_version, total_matches: matches.length, matches };
}

export const MCP_TOOL_NAMES = () => new Set(MCP_TOOLS.map((t) => t.name));

export const MCP_TOOLS = [
  {
    name: "depin_screen_risk",
    description: "Filter and rank Solana DePIN tokens by DEX liquidity coverage (liq_to_mcap), top-10 wallet concentration, market cap, and sector.",
    inputSchema: {
      type: "object",
      properties: {
        sector: { type: "string" },
        native_only: { type: "boolean", default: true },
        min_market_cap: { type: "number" },
        max_liq_to_mcap: { type: "number" },
        min_top10_pct: { type: "number" },
        sort_by: { type: "string", enum: ["market_cap", "liquidity_usd", "liq_to_mcap", "top10_pct", "change_7d", "change_30d", "volume_24h_usd"] },
        order: { type: "string", enum: ["asc", "desc"] },
        limit: { type: "integer", minimum: 1, maximum: 25 },
      },
    },
  },
  {
    name: "depin_token_profile",
    description: "Get full Solana DePIN token profile including per-DEX liquidity breakdown, holder count, top-10 concentration, and mint address.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "Token symbol, name, CoinGecko id, or Solana mint address." },
      },
    },
  },
  {
    name: "bittensor_decode_error",
    description: "Decode Bittensor Subtensor pallet errors by (pallet_index, error_index) or raw error text / name.",
    inputSchema: {
      type: "object",
      properties: {
        pallet_index: { type: "integer" },
        error_index: { type: "integer" },
        q: { type: "string", description: "Error name, text, or Module { index: 7, error: [29, 0, 0, 0] } snippet." },
      },
    },
  },
];

/**
 * Handle Streamable HTTP MCP JSON-RPC 2.0 requests.
 */
export async function handleMcpJsonRpc(body, env, fetcher = fetch) {
  const id = body?.id ?? null;
  const method = body?.method;

  if (typeof method === "string" && method.startsWith("notifications/")) {
    return null; // notifications get no JSON-RPC response
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "pulse-x402-gateway", version: "1.0.0" },
      },
    };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (method === "tools/call") {
    const name = body?.params?.name;
    const rawArgs = body?.params?.arguments;
    if (rawArgs !== undefined && (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))) {
      return { jsonrpc: "2.0", id, error: { code: -32602, message: "arguments must be an object" } };
    }
    const args = rawArgs || {};
    let payload;
    if (name === "depin_screen_risk") {
      const snap = await loadDepinSnapshot(env.DEPIN_SNAPSHOT_URL, fetcher);
      payload = queryDepinRisk(snap, args);
    } else if (name === "depin_token_profile") {
      const snap = await loadDepinSnapshot(env.DEPIN_SNAPSHOT_URL, fetcher);
      payload = queryDepinToken(snap, args.query);
    } else if (name === "bittensor_decode_error") {
      payload = decodeSubtensorError(args);
    } else {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${name}` },
      };
    }
    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
        isError: payload?.ok === false,
      },
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Unsupported MCP method: ${method}` },
  };
}
