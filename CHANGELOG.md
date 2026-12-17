# Changelog

All notable changes to `kite-x402-mcp` are documented in this file.

## [0.1.0] - 2026-12-17

### Added
- Canonical Kite network definitions (`eip155:2368` Testnet `pieUSD` / 18 decimals, `eip155:2366` Mainnet `USDC.e` / 6 decimals) with exact `BigInt` unit conversion helpers.
- Environment configuration validator (`validateConfig` / `loadConfig`) with network scope, per-call cap, session budget cap, and recipient allowlist enforcement.
- x402 `PAYMENT-REQUIRED` and `PAYMENT-RESPONSE` header decoder & validator enforcing Kite token addresses and EIP-712 domain parameters.
- Fail-closed `SessionBudgetGuard` normalizing 6-decimal and 18-decimal quotes into a unified session budget.
- Read-only HTTP endpoint quote inspector (`inspectEndpointQuote`) and Kite RPC / Pieverse Facilitator health probe (`checkKiteNetworkStatus`).
- MCP stdio server (`serve`) and CLI diagnostic commands (`--check-config`, `--check-network`, `--inspect-url`, `--inspect-header`).
- Unit and mock HTTP regression test suite plus GitHub Actions CI workflow.
