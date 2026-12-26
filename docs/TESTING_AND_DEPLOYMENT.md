# Testing & Deployment Guide

## Local Verification

Run the full check suite (TypeScript type checking, unit/HTTP regression tests, and build):

```bash
npm run check
```

Individual commands:

```bash
# TypeScript static check
npm run typecheck

# Run unit and localhost HTTP mock tests (no external network required)
npm test

# Compile to dist/
npm run build

# Verify offline tarball contents, isolation, ESM import, and CLI smoke checks
npm run test:package
```

## Covered Test Scenarios

- **`tests/chains.test.ts`**: Resolves symbolic names, chain IDs, and CAIP-2 identifiers; verifies `BigInt` precision across 18-decimal `pieUSD` and 6-decimal `USDC.e`; rejects invalid or negative amounts.
- **`tests/challenge.test.ts`**: Validates Base64 `PAYMENT-REQUIRED` headers, flags mismatched asset contracts or EIP-712 domain versions, and verifies `PAYMENT-RESPONSE` KiteScan URL generation.
- **`tests/budget.test.ts`**: Verifies `validateConfig` error reporting and `SessionBudgetGuard` rejection of disallowed networks (`mainnet`), unauthorized recipients, and quotes exceeding `KITE_MAX_CALL_USD`.
- **`tests/probe.test.ts`**: Starts an ephemeral localhost HTTP `402` server to verify `inspectEndpointQuote` and tests `checkKiteNetworkStatus` against mocked RPC/Facilitator responses.
- **`tests/hardening.test.ts`**: Covers malformed/oversized/base64url headers, EIP-3009 clock-skew/TTL/nonce guards, oversized response bodies, redirect blocking, and concurrent JSONL audit ledger writes.
- **`scripts/check-package.mjs`**: Packs the release tarball into an isolated temp consumer directory without scripts, ensures `.env` and `tests/` are excluded, and verifies ESM imports and `doctor --offline --json`.

## Packaging & Deployment

1. Copy `.env.example` to `.env` and set your budget caps (`KITE_MAX_CALL_USD`, `KITE_SESSION_BUDGET_USD`) and allowed networks (`KITE_ALLOWED_NETWORKS`).
2. Build the compiled JavaScript bundle:
   ```bash
   npm ci
   npm run build
   ```
3. Run a preflight check before connecting to an MCP host:
   ```bash
   node dist/cli.js --check-config --json
   ```

## Troubleshooting

- **Config check fails with `KITE_MAX_CALL_USD cannot exceed KITE_SESSION_BUDGET_USD`**: Increase `KITE_SESSION_BUDGET_USD` or lower `KITE_MAX_CALL_USD`.
- **`--check-network` reports `rpcReachable: false`**: Verify outbound HTTPS access to `https://rpc-testnet.gokite.ai` or override `KITE_RPC_URL`.
- **`--inspect-url` reports HTTP 200 or 503 instead of 402**: Confirm the target route is protected by x402 middleware (for example `/v1/*`) and its facilitator is reachable.
