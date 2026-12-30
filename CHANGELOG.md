# Changelog

All notable changes to `kite-x402-mcp` are documented in this file.

## [Unreleased]

## [0.2.0] - 2026-12-30

### Added
- Release and ecosystem verification checklist ([docs/RELEASE_AND_VERIFICATION.md](docs/RELEASE_AND_VERIFICATION.md)) and automated Markdown link, tool inventory, version, and package metadata consistency tests (`tests/docs-consistency.test.ts`).
- MCP tool `kite_verify_stablecoin_contract`, CLI flags `--verify-contract` and `--print-mcp-config`, online stablecoin contract verification inside `doctor`, and [SECURITY.md](SECURITY.md) documenting threat boundaries and controls.
- Read-only stablecoin contract integrity verifier (`verifyKiteStablecoinContract` in `src/kite/onchain.ts`) checking live RPC `chainId`, deployed bytecode, `symbol()`, and `decimals()` against canonical Kite constants.
- Live read-only Kite Testnet/Mainnet smoke script (`scripts/smoke-testnet.mjs`, `npm run test:testnet`) and [docs/TESTNET_RUNBOOK.md](docs/TESTNET_RUNBOOK.md), plus unit tests in `tests/onchain.test.ts`.
- Hardening and edge-case regression suite (`tests/hardening.test.ts`) covering empty/oversized/malformed/base64url x402 headers, EIP-3009 clock-skew/TTL/zero-payer/nonce bounds, oversized response bodies, `redirect: "error"` enforcement, and concurrent JSONL ledger appends.
- Strict `files` allowlist in `package.json` plus offline `npm pack` consumer smoke check (`scripts/check-package.mjs`, `npm run test:package`) wired into `.github/workflows/ci.yml`.
- Multi-option x402 payment selector (`src/x402/selector.ts`) comparing 18-decimal `pieUSD` and 6-decimal `USDC.e` quotes via exact `BigInt` normalization with `cheapest-allowed`, `preferred-network`, and `first-allowed` strategies; wired into `executePaidRequest`, CLI `--select-option`, and MCP tool `kite_select_payment_option`.
- Unified `doctor [--offline] [--json]` CLI self-check command verifying config validity, loopback x402 simulation, optional ledger readability, and optional Kite RPC/Facilitator connectivity, with tests in `tests/selector.test.ts`, `tests/client.test.ts`, and `tests/mcp.test.ts`.
- SSRF / private-network URL guard (`src/x402/ssrf.ts`) blocking loopback, RFC1918, CGNAT, link-local/cloud metadata, ULA, and IPv4-mapped IPv6 targets (including DNS resolution checks) by default, controlled via `KITE_ALLOW_PRIVATE_URLS`.
- Kite Passport (`kpass`) & payment header helper (`src/x402/passport.ts`) aligned with `gokite-ai/kite-x402-axum`: redacted `PAYMENT-SIGNATURE` / legacy `X-PAYMENT` envelope validation with bounded JSON depth, read-only `kpass session execute` command preview, and JSON output reconciliation.
- MCP tool `kite_inspect_payment_envelope` and CLI flags `--inspect-payment-header` / `--passport-reconcile`, with tests in `tests/ssrf.test.ts` and `tests/passport.test.ts`.
- Read-only on-chain balance checker (`getKiteWalletBalances`) and receipt verifier (`verifyKiteTransactionReceipt`) in `src/kite/onchain.ts`, filtering ERC-20 `Transfer` logs strictly to canonical `pieUSD` / `USDC.e` contracts.
- MCP tools `kite_get_wallet_balances` and `kite_verify_receipt` plus CLI flags `--balance` and `--verify-tx`, with unit tests in `tests/onchain.test.ts`.
- Persistent append-only JSONL spend audit ledger (`src/policy/ledger.ts`) with strict secret-free Zod schema, URL query/credential stripping, corrupted-line isolation, and exact per-network `BigInt` aggregation.
- Optional ledger recording wired into `executePaidRequest` (`src/x402/client.ts`) and `KITE_LEDGER_PATH` in `src/config.ts`.
- MCP tool `kite_get_spend_ledger` and CLI `--ledger` command with full test coverage in `tests/ledger.test.ts` and `tests/mcp.test.ts`.
- Atomic in-flight budget reservation (`reserveOption` / `getLedgerSnapshot`) on `SessionBudgetGuard` (`src/policy/budget.ts`) to prevent concurrent overspending and ensure idempotent commit/release.
- End-to-end Kite x402 paid request client (`src/x402/client.ts`) supporting `dryRun: true` default, automatic EIP-3009 signing retry, commit on `2xx`/`304`, and guaranteed reservation release on errors or non-2xx responses.
- Ephemeral loopback mock server & CI self-check (`src/x402/mock-server.ts`, CLI `--simulate-local`) clearly marked `local-simulation-only`, plus concurrent contention & rollback tests in `tests/client.test.ts`.
- EIP-3009 `TransferWithAuthorization` builder, policy-gated signer, and signature verifier (`src/x402/eip3009.ts`) with `dryRun: true` default, canonical `pieUSD` / `USDC.e` EIP-712 domains, and redacted preview helper.
- MCP tool `kite_prepare_eip3009_payment` and CLI flag `--prepare-payment` for unsigned, policy-checked dry-run payment previews (never accepting private keys as tool arguments).
- Offline signing/verification roundtrip tests in `tests/eip3009.test.ts` and MCP tool coverage in `tests/mcp.test.ts`.
- Commit-pinned `KiteServiceRegistryClient` (`src/kite/registry.ts`) for discovering and validating `services/<name>/service.yaml` manifests from `gokite-ai/kite-x402-services` using YAML 1.2 `CORE_SCHEMA` and strict Zod schema rules (including conditional `status`/`network`/`base_url` checks).
- Exact `BigInt` price and multi-facet filtering (`filterDiscoveredServices`) supporting network aliases, status, category, keyword search, and `maxPriceUsd`.
- MCP tool `kite_discover_services` and CLI command `--discover-services` with in-memory TTL caching and per-manifest validation error isolation.
- Unit and MCP integration tests in `tests/registry.test.ts` and `tests/mcp.test.ts`.

## [0.1.0] - 2026-12-17

### Added
- Canonical Kite network definitions (`eip155:2368` Testnet `pieUSD` / 18 decimals, `eip155:2366` Mainnet `USDC.e` / 6 decimals) with exact `BigInt` unit conversion helpers.
- Environment configuration validator (`validateConfig` / `loadConfig`) with network scope, per-call cap, session budget cap, and recipient allowlist enforcement.
- x402 `PAYMENT-REQUIRED` and `PAYMENT-RESPONSE` header decoder & validator enforcing Kite token addresses and EIP-712 domain parameters.
- Fail-closed `SessionBudgetGuard` normalizing 6-decimal and 18-decimal quotes into a unified session budget.
- Read-only HTTP endpoint quote inspector (`inspectEndpointQuote`) and Kite RPC / Pieverse Facilitator health probe (`checkKiteNetworkStatus`).
- MCP stdio server (`serve`) and CLI diagnostic commands (`--check-config`, `--check-network`, `--inspect-url`, `--inspect-header`).
- Unit and mock HTTP regression test suite plus GitHub Actions CI workflow.
