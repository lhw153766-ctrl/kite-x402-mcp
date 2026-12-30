# kite-x402-mcp

[![CI](https://github.com/lhw153766-ctrl/kite-x402-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/lhw153766-ctrl/kite-x402-mcp/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

> MCP server, spending policy guard, and diagnostic CLI for AI agents interacting with **KiteAI x402** paid HTTP services.

---

## Overview & KiteAI Integration

`kite-x402-mcp` equips autonomous AI agents and developers with standardized tools to inspect **x402 (`HTTP 402 Payment Required`)** service quotes on the Kite blockchain, validate EIP-3009 token/domain metadata, and enforce human-configured spending guardrails before any payment authorization occurs.

### Direct KiteAI Ecosystem Bindings
- **Networks & Assets** (`src/kite/chains.ts`):
  - **Kite Testnet** (`eip155:2368`, Chain ID `2368`, RPC `https://rpc-testnet.gokite.ai`, `pieUSD` `0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A`, 18 decimals, EIP-712 `pieUSD` v1, KiteScan `https://testnet.kitescan.ai`)
  - **Kite Mainnet** (`eip155:2366`, Chain ID `2366`, RPC `https://rpc.gokite.ai`, `USDC.e` `0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e`, 6 decimals, EIP-712 `Bridged USDC (Kite AI)` v2, KiteScan `https://kitescan.ai`)
- **Facilitator Integration** (`src/x402/probe.ts`): Probes `https://facilitator.pieverse.io/v2/supported` to verify live x402 v2 `exact` settlement support for Kite networks.
- **Protocol Header Validation** (`src/x402/challenge.ts`): Parses `PAYMENT-REQUIRED` and `PAYMENT-RESPONSE` headers, checks asset contract and EIP-712 domain integrity, and generates KiteScan transaction links.

---

## Current Features (v0.2.0)

1. **Canonical Kite Network & Exact BigInt Unit Conversion** (`src/kite/chains.ts`):
   - Converts USD strings (`$0.001`) to 18-decimal `pieUSD` or 6-decimal `USDC.e` atomic units using `BigInt` arithmetic without floating-point precision loss.
2. **Fail-Closed Budget & Network Policy Guard** (`src/policy/budget.ts`):
   - Restricts allowed networks (`KITE_ALLOWED_NETWORKS`, defaulting to `testnet` only), per-call cap (`KITE_MAX_CALL_USD`), session budget (`KITE_SESSION_BUDGET_USD`), and optional `payTo` allowlists (`KITE_ALLOWED_PAY_TO`).
3. **Read-Only x402 Quote & Network Diagnostics** (`src/x402/probe.ts`):
   - Inspects HTTP `402` challenges from endpoints without touching private keys or signing payments.
   - Queries Kite RPC (`eth_blockNumber`) and Pieverse Facilitator (`/supported`).
4. **Official Kite Service Registry Discovery** (`src/kite/registry.ts`):
   - Fetches commit-pinned `services/<name>/service.yaml` manifests from `gokite-ai/kite-x402-services` with bounded size/count limits, YAML 1.2 `CORE_SCHEMA` parsing, strict schema validation, TTL caching, and `BigInt` price filtering.
5. **EIP-3009 Authorization Builder & Policy-Gated Signer** (`src/x402/eip3009.ts`):
   - Builds canonical EIP-712 `TransferWithAuthorization` payloads bound to `pieUSD` (v1, `2368`) / `USDC.e` (v2, `2366`), enforces `SessionBudgetGuard` before invoking any signer, defaults to `dryRun: true`, and supports offline signature verification plus redacted summaries.
6. **Atomic Budget Reservations, x402 Client & Local Simulation** (`src/policy/budget.ts`, `src/x402/client.ts`, `src/x402/mock-server.ts`):
   - Supports atomic in-flight budget reservation (`reserveOption`), automatic `402` → sign → retry flow committing only on `2xx`/`304` and releasing on failures, plus a repeatable loopback mock acceptance check (`--simulate-local`, labeled `local-simulation-only`).
7. **Persistent Spend Audit Ledger** (`src/policy/ledger.ts`):
   - Optional append-only JSONL ledger (`KITE_LEDGER_PATH`) enforcing a strict secret-free schema, stripping URL credentials/query params, isolating malformed lines, and computing exact `BigInt` committed totals across `pieUSD` and `USDC.e`.
8. **On-Chain Read-Only Balances & Receipt Verifier** (`src/kite/onchain.ts`):
   - Queries native `KITE` and canonical `pieUSD` / `USDC.e` balances and verifies on-chain `Transfer` logs while ignoring spoofed token contracts.
9. **SSRF Guard & Kite Passport (`kpass`) Compatibility** (`src/x402/ssrf.ts`, `src/x402/passport.ts`):
   - Blocks loopback, RFC1918, link-local/metadata (`169.254.169.254`), CGNAT, ULA, and IPv4-mapped IPv6 targets (including DNS resolution checks) by default (`KITE_ALLOW_PRIVATE_URLS=false`).
   - Validates and redacts `PAYMENT-SIGNATURE` and legacy `X-PAYMENT` envelopes (aligned with `gokite-ai/kite-x402-axum`), generates read-only `kpass session execute` command previews, and reconciles Passport JSON outputs without spawning subprocesses or echoing secrets.
10. **Multi-Option Payment Selector & `doctor` Self-Check** (`src/x402/selector.ts`, `src/cli.ts`):
    - Ranks all `accepts[]` quotes across 18-decimal `pieUSD` and 6-decimal `USDC.e` using exact `BigInt` normalization with `cheapest-allowed`, `preferred-network`, and `first-allowed` strategies; wired into `executePaidRequest`, CLI `--select-option`, and MCP `kite_select_payment_option`.
    - Adds `kite-x402-mcp doctor [--offline] [--json]` to verify configuration, loopback simulation, optional spend ledger readability, and live RPC/Facilitator health in one command.
11. **Tarball Packaging & Hardening Checks** (`scripts/check-package.mjs`, `tests/hardening.test.ts`):
    - Enforces a strict `files` allowlist (`dist`, `README.md`, `LICENSE`, `CHANGELOG.md`, `SECURITY.md`, `docs`) in `package.json` and verifies offline tarball installation, ESM imports, CLI smoke checks, clock-skew/TTL bounds, oversized body/redirect handling, and concurrent ledger appends.
12. **MCP Stdio Server & Diagnostic CLI** (`src/mcp/server.ts`, `src/cli.ts`):
    - Exposes 11 read-only/dry-run MCP tools (`kite_get_network_info`, `kite_check_testnet_status`, `kite_inspect_x402_challenge`, `kite_discover_services`, `kite_prepare_eip3009_payment`, `kite_get_spend_ledger`, `kite_get_wallet_balances`, `kite_verify_receipt`, `kite_inspect_payment_envelope`, `kite_select_payment_option`, `kite_verify_stablecoin_contract`) over stdio for MCP-compatible AI clients.

---

## Known Limitations (Current Scope)

- **Unsigned Dry-Run in MCP / CLI**: The MCP server and CLI never accept private keys or submit on-chain transactions. Signing (`signEip3009Authorization` / `executePaidRequest` with `dryRun: false`) is available as a library API for callers managing their own `viem` signer account.
- **Simulated / Local Test Fixtures**: `--simulate-local` and unit tests use ephemeral `generatePrivateKey()` accounts, loopback HTTP servers, and synthetic transaction hashes marked `simulated: true`; they do not execute real Testnet/Mainnet transfers.
- **Release & Ecosystem Verification**: See [docs/RELEASE_AND_VERIFICATION.md](docs/RELEASE_AND_VERIFICATION.md) and [docs/TESTNET_RUNBOOK.md](docs/TESTNET_RUNBOOK.md) for reproducible offline, tarball, and live read-only Testnet verification commands.

---

## Prerequisites

- **Node.js** >= 20.0.0
- **npm** >= 10.0.0

---

## Installation & Quick Start

```bash
git clone https://github.com/lhw153766-ctrl/kite-x402-mcp.git
cd kite-x402-mcp
npm install
cp .env.example .env
npm run check
```

### CLI Examples

```bash
# Validate environment configuration offline
node dist/cli.js --check-config --json

# Run unified self-check (offline skips RPC/Facilitator probe)
node dist/cli.js doctor --offline --json

# Run repeatable loopback simulated x402 acceptance check
node dist/cli.js --simulate-local --json

# Verify RPC chainId and canonical pieUSD / USDC.e contract (read-only)
node dist/cli.js --verify-contract --json

# Check Kite Testnet RPC & Facilitator status (read-only)
node dist/cli.js --check-network --json

# Print a ready-to-paste, secret-free MCP server configuration
node dist/cli.js --print-mcp-config

# Discover registered services from gokite-ai/kite-x402-services
node dist/cli.js --discover-services --category weather --max-price-usd 0.01 --json

# Inspect a public x402 endpoint quote without paying (SSRF-protected by default)
node dist/cli.js --inspect-url https://api.example.com/v1/forecast --json

# Start MCP stdio server for AI agent clients
node dist/cli.js serve
```

---

## Configuration

| Variable | Default | Description |
| :--- | :--- | :--- |
| `KITE_NETWORK` | `testnet` | Default network (`testnet`, `mainnet`, `2368`, `2366`, `eip155:2368`, `eip155:2366`) |
| `KITE_ALLOWED_NETWORKS` | `testnet` | Comma-separated networks allowed by the budget guard |
| `KITE_MAX_CALL_USD` | `0.05` | Maximum USD equivalent allowed per single call |
| `KITE_SESSION_BUDGET_USD` | `0.50` | Maximum cumulative USD equivalent per session |
| `KITE_ALLOWED_PAY_TO` | *(unset)* | Optional comma-separated EVM recipient allowlist |
| `KITE_RPC_URL` | Network default | Override Kite JSON-RPC endpoint |
| `KITE_FACILITATOR_URL` | `https://facilitator.pieverse.io/v2` | Pieverse x402 Facilitator base URL (`/v2`) |
| `KITE_HTTP_TIMEOUT_MS` | `8000` | HTTP request timeout in milliseconds (`1000`–`60000`) |
| `KITE_LEDGER_PATH` | *(unset)* | Optional path to append-only redacted JSONL spend audit ledger |
| `KITE_ALLOW_PRIVATE_URLS` | `false` | Set `true` only for trusted local testing; disables SSRF blocking of loopback/private IPs |

---

## Documentation

- [Architecture & Module Design](docs/ARCHITECTURE.md)
- [MCP Tools & CLI Reference](docs/TOOLS_AND_CLI.md)
- [Testing & Deployment Guide](docs/TESTING_AND_DEPLOYMENT.md)
- [Kite Testnet Read-Only Smoke Runbook](docs/TESTNET_RUNBOOK.md)
- [Release & Verification Checklist](docs/RELEASE_AND_VERIFICATION.md)
- [Contributing](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [Changelog](CHANGELOG.md)

---

## License

Licensed under the [Apache License 2.0](LICENSE).
