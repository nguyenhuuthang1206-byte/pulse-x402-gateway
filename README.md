# Pulse x402 Gateway

A lightweight Cloudflare Worker exposing read-only Solana DePIN liquidity analytics and Bittensor Subtensor error decoding over **HTTP 402 (`x402`)** micro-payments (USDC on Base `eip155:8453` or USDC on Solana) and a **Model Context Protocol (MCP)** JSON-RPC endpoint.

## Endpoints

| Route | Price | Description |
| :--- | :---: | :--- |
| `GET /` | Free | Service overview, pricing, network (`eip155:8453`), and endpoint catalog |
| `GET /v1/health` | Free | Health check and loaded error-catalog size |
| `GET /.well-known/x402.json` | Free | Machine-readable x402 resource discovery manifest |
| `GET /v1/depin/risk` | `$0.002` USDC | Filter and rank Solana DePIN tokens by DEX liquidity coverage, top-10 concentration, and sector |
| `GET /v1/depin/token/:query` | `$0.002` USDC | Detailed profile for one Solana DePIN token (price, market cap, per-DEX liquidity, holders, mint) |
| `GET /v1/bittensor/decode` | `$0.002` USDC | Decode Bittensor Subtensor errors (`?pallet_index=7&error_index=29` or `?q=SettingWeightsTooFast`) to pallet, name and runtime docs |
| `POST /mcp` | Free discovery / `$0.002` paid calls | Streamable HTTP MCP JSON-RPC 2.0 endpoint (`initialize`, `tools/list`, `tools/call`) |

## How payment works
Paid routes answer `HTTP 402` with a `PAYMENT-REQUIRED` header (x402 v2): exact scheme, `$0.002` per call, payable in USDC on Base or USDC on Solana (the challenge lists both).
Any x402 client (for example `@x402/fetch` or `x402-axios`) signs the USDC authorization and retries; the facilitator
settles it on-chain. A call is only settled when the answer succeeds: lookups that miss (`404`), bad input (`400`) and
upstream outages (`502`) are never charged.

Every paid route declares the Bazaar discovery extension (input schema plus an output example), so facilitators that
run a discovery catalog can list it after the first settled call.

## Data
- Solana DePIN figures come from the public daily snapshot of
  [Solana DePIN Pulse](https://nguyenhuuthang1206-byte.github.io/solana-depin-pulse/) (CoinGecko market data plus
  onchain DEX liquidity and holder data), cached for 5 minutes; if the snapshot is briefly unreachable the last copy is
  served with `"stale": true`.
- The Subtensor error catalog (runtime spec 498) is extracted from chain metadata and bundled with the worker.

## MCP
`POST /mcp` speaks JSON-RPC 2.0 (streamable HTTP). `initialize`, `tools/list` and `ping` are free; `tools/call`
requires the same x402 payment. Tools: `depin_screen_risk`, `depin_token_profile`, `bittensor_decode_error`.

## Run & Test Locally

Requires Node.js 22+:

```bash
npm install
npm test
npm run dev
```

## Deploy to Cloudflare Workers (Free Tier)

1. Sign in once with Cloudflare:
   ```bash
   npx wrangler login
   ```
2. Deploy to Cloudflare's global edge:
   ```bash
   npm run deploy
   ```

Payment settlement uses the configured `FACILITATOR_URL` in `wrangler.toml` (default `https://facilitator.payai.network`), settling USDC directly to `PAY_TO_EVM` (Base) or `PAY_TO_SOL` (Solana).

## Related Live x402 & Web3 Tools
- **ChainIntel x402** (`$0.001–$0.003` USDC): Solana token safety, multi-chain DEX pulse, DeFiLlama chain TVL, EVM address & gas — https://chain-intel-x402.pulse-x402-gateway.workers.dev/
- **AgentUtils x402** (`$0.001` USDC): Prompt-injection guardrail screener, PII redactor, DeFi IL/APY math, JSON Schema validator, webpage metadata — https://agent-utils-x402.pulse-x402-gateway.workers.dev/
- **Web3Text & Feed x402** (`$0.001–$0.002` USDC): Web-to-Markdown, RSS/Atom parser, Crypto Fear & Greed, GitHub repo intel — https://web3-text-feed-x402.pulse-x402-gateway.workers.dev/
- **Solana DePIN Blinks** (1-tap USDC → DePIN swap): https://dial.to/?action=solana-action:https://solana-depin-blinks.pulse-x402-gateway.workers.dev/api/actions/swap?token=GRASS
- **Multi-Chain Swap Hub** (EVM compare + bridge/swap): https://nguyenhuuthang1206-byte.github.io/multichain-swap-hub/
- **Telegram DePIN Bot**: https://t.me/akepo_depin_bot

## License

MIT
