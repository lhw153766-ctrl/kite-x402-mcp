# Security Policy

`kite-x402-mcp` is designed around a **fail-closed, zero-private-key** boundary for MCP servers and diagnostic CLIs interacting with KiteAI x402 paid services.

## Trust Boundary & Controls

- **No Private Keys in MCP or CLI**: None of the MCP tools or CLI flags accept private keys, seed phrases, or signing credentials, and none broadcast on-chain transactions. Signing (`signEip3009Authorization` / `executePaidRequest` with `dryRun: false`) is exposed strictly as an opt-in library API for host applications managing their own `viem` signer.
- **Fail-Closed Spending Policy**: `SessionBudgetGuard` defaults to Testnet-only (`eip155:2368`), validates canonical stablecoin contract addresses (`pieUSD` / `USDC.e`) and EIP-712 domain parameters, uses exact `BigInt` math across decimals, and supports atomic in-flight reservations to block concurrent overspending.
- **SSRF / Private Network Guard**: `src/x402/ssrf.ts` blocks loopback, RFC1918, CGNAT, link-local / cloud metadata (`169.254.169.254`), ULA, multicast, and IPv4-mapped IPv6 targets — including DNS resolution checks — by default (`KITE_ALLOW_PRIVATE_URLS=false`). Redirects are disabled (`redirect: "error"`), and response streams are byte-bounded.
- **Secret-Free Persistence & Redaction**:
  - `SpendAuditLedger` (`src/policy/ledger.ts`) enforces a strict Zod schema that rejects signatures or unknown fields, strips URL credentials/query parameters/fragments, and writes JSONL files with mode `0o600`.
  - `parsePaymentSignatureHeader` and `parsePassportExecutionOutput` (`src/x402/passport.ts`) bound JSON nesting depth (`16`) and omit raw headers, signatures, and secret tokens from output and error diagnostics.
- **Simulation vs. Live Boundary**: Local mock fixtures (`--simulate-local`, `tests/*.test.ts`) emit synthetic transaction hashes tagged `simulated: true` / `local-simulation-only` and never touch live funds.

## Reporting a Vulnerability

If you discover a security issue (for example an SSRF bypass, policy-check bypass, decimal precision bug, or secret leak in logs/ledger output), please avoid posting exploit details publicly. Open a private security advisory on GitHub at https://github.com/lhw153766-ctrl/kite-x402-mcp/security/advisories/new or contact the maintainer with:

1. Affected version or commit SHA.
2. Minimal reproduction steps using synthetic test data (never share real private keys or tokens).
3. Impact assessment and suggested remediation if available.

## Operational Recommendations

- Keep `KITE_ALLOW_PRIVATE_URLS=false` outside isolated local tests.
- Use a dedicated Testnet wallet funded from https://faucet.gokite.ai during integration testing.
- Rotate or revoke GitHub personal access tokens (`GITHUB_TOKEN`) periodically and never commit `.env` files.
