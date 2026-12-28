# MCP Tools & CLI Reference

## CLI Commands

Run via `node dist/cli.js <command>` or `npm run dev -- <command>`:

| Command / Flag | Description | Exit Code |
| :--- | :--- | :--- |
| `--help` | Print CLI usage instructions | `0` |
| `--version` | Print package version from `package.json` | `0` |
| `--check-config [--json]` | Validate environment variables offline without network calls | `0` valid, `1` invalid |
| `--simulate-local [--json]` | Run repeatable loopback simulated x402 acceptance checks (`local-simulation-only`) | `0` passed, `1` failed |
| `--ledger [--ledger-path P] [--network ID] [--limit N] [--json]` | Read redacted JSONL spend ledger summary and exact totals | `0` success, `1` error |
| `--check-network [--json]` | Check Kite RPC (`eth_blockNumber`) and Facilitator (`/supported`) | `0` reachable, `1` failure |
| `--verify-contract [--network ID] [--json]` | Verify RPC `chainId`, canonical stablecoin bytecode, `symbol()`, and `decimals()` | `0` valid, `1` mismatch/error |
| `--print-mcp-config` | Emit ready-to-paste `mcpServers.kite-x402` JSON with active non-secret policy env vars | `0` success, `1` error |
| `--balance <0xAddress> [--network ID] [--json]` | Read native `KITE` and canonical stablecoin balances (read-only) | `0` success, `1` error |
| `--verify-tx <0xHash> [--network ID] [--pay-to ADDR] [--min-amount N] [--json]` | Verify receipt and canonical `Transfer` logs | `0` matched/found, `1` missing/mismatch |
| `--discover-services [--network ...] [--status ...] [--category ...] [--query ...] [--max-price-usd ...] [--json]` | Fetch, validate, and filter `gokite-ai/kite-x402-services` manifests | `0` success, `1` error |
| `--inspect-header <b64> [--json]` | Decode and policy-check a raw Base64 `PAYMENT-REQUIRED` header offline | `0` valid, `1` error |
| `--select-option <b64> [--strategy ...] [--prefer-network ID] [--json]` | Evaluate all `accepts[]` options and choose the best policy-allowed quote | `0` selected, `1` none/error |
| `doctor [--offline] [--json]` | Run config, loopback simulation, optional ledger, and optional RPC/Facilitator checks | `0` ok, `1` failure |
| `--inspect-payment-header <b64> [--header-name PAYMENT-SIGNATURE\|X-PAYMENT] [--json]` | Redact and validate a `PAYMENT-SIGNATURE` or legacy `X-PAYMENT` envelope | `0` valid, `1` invalid/error |
| `--passport-reconcile <json> [--json]` | Parse and redact `kpass session execute --output json` output with KiteScan link | `0` clean, `1` warnings/error |
| `--prepare-payment <b64> --payer <0xAddress> [--option-index N] [--ttl-seconds N] [--json]` | Policy-check and generate an unsigned EIP-3009 `TransferWithAuthorization` preview | `0` allowed, `1` blocked/error |
| `--inspect-url <url> [--method GET\|POST] [--json]` | Probe an HTTP endpoint for an x402 quote (no signing/payment) | `0` success, `1` error |
| `serve` | Start the MCP server on stdio | runs until EOF |

---

## MCP Tools

When running `kite-x402-mcp serve`, the MCP server registers the following tools:

### 1. `kite_get_network_info`
Returns canonical Kite chain metadata, stablecoin addresses, decimals, EIP-712 domain parameters, RPC URL, Facilitator URL, Faucet URL (Testnet), and Explorer URL.

- **Input**: `{ "network": "testnet" | "mainnet" | "2368" | "2366" | "eip155:2368" | "eip155:2366" }` (optional; defaults to configured `KITE_NETWORK`).

### 2. `kite_check_testnet_status`
Performs read-only checks against the configured Kite RPC (`eth_blockNumber`) and Pieverse Facilitator (`/supported`) to verify network liveness and x402 v2 support.

- **Input**: `{}` (no parameters).

### 3. `kite_inspect_x402_challenge`
Decodes a `PAYMENT-REQUIRED` header or probes a target HTTP URL (read-only, without signing), validates Kite asset & EIP-712 domain fields, and evaluates each advertised option against `SessionBudgetGuard`.

- **Input**:
  - `header` (optional string): Raw Base64 `PAYMENT-REQUIRED` header.
  - `url` (optional string): Target HTTP(S) URL to probe when `header` is not provided.
  - `method` (optional `"GET" | "POST"`, default `"GET"`): HTTP method used when probing `url`.

### 4. `kite_discover_services`
Fetches commit-pinned `services/<name>/service.yaml` manifests from `gokite-ai/kite-x402-services`, validates each manifest against official Kite schema constraints (YAML 1.2 `CORE_SCHEMA`), isolates invalid entries, and filters by network, status, category, keyword, or maximum USD endpoint price.

- **Input**:
  - `network` (optional string): `testnet`, `mainnet`, `2368`, `2366`, `eip155:2368`, or `eip155:2366`.
  - `status` (optional `"draft" | "testnet" | "live"`).
  - `category` (optional enum matching official `service.schema.json`).
  - `query` (optional string): case-insensitive keyword filter.
  - `maxPriceUsd` (optional string): exact `BigInt` endpoint price ceiling.
  - `commit` (optional string): full 40-char Git SHA to pin the registry snapshot.
  - `forceRefresh` (optional boolean): bypass in-memory TTL cache.

### 5. `kite_prepare_eip3009_payment`
Evaluates a `PAYMENT-REQUIRED` header against `SessionBudgetGuard` and returns an unsigned EIP-712 `TransferWithAuthorization` preview (`dryRun: true`, `signed: false`). Never accepts private keys as MCP tool arguments.

- **Input**:
  - `header` (string): Base64-encoded `PAYMENT-REQUIRED` header.
  - `payerAddress` (string): Payer EVM address (`0x...`).
  - `optionIndex` (optional integer, default `0`): Index into `accepts[]`.
  - `ttlSeconds` (optional integer, `1`–`3600`): Authorization validity duration.

### 6. `kite_get_spend_ledger`
Reads the configured append-only JSONL spend audit ledger (`KITE_LEDGER_PATH`) and returns redacted records (no signatures, keys, or query strings) plus exact per-network committed totals.

- **Input**: `network?`, `kind?`, `includeSimulated?`, `limit?` (`0`–`200`, default `50`).

### 7. `kite_get_wallet_balances`
Reads native `KITE` gas balance and canonical `pieUSD` (`2368`) / `USDC.e` (`2366`) balance via `viem` without private keys.

- **Input**: `address` (`0x...`), `network?`.

### 8. `kite_verify_receipt`
Fetches a Kite transaction receipt, parses ERC-20 `Transfer` logs emitted strictly by the canonical stablecoin contract (ignoring spoofed tokens), and optionally verifies `expectedPayTo` and `expectedMinAtomicAmount`.

- **Input**: `txHash` (`0x...`), `network?`, `expectedPayTo?`, `expectedMinAtomicAmount?`.

### 9. `kite_inspect_payment_envelope`
Redacts and validates a Base64 `PAYMENT-SIGNATURE` or legacy `X-PAYMENT` header (with bounded JSON depth and no secret echoing), reconciles `kpass session execute --output json` output, or generates a read-only `kpass` command preview aligned with `gokite-ai/kite-x402-axum`.

- **Input**: `paymentSignatureHeader?`, `headerName?`, `passportOutputJson?`, `kpassUrl?`, `kpassSessionId?`, `kpassMethod?`.

### 10. `kite_select_payment_option`
Evaluates every option in a `PAYMENT-REQUIRED` header against `SessionBudgetGuard` using exact `BigInt` cross-decimal normalization (18-dec `pieUSD` vs 6-dec `USDC.e`) and returns the chosen index/candidate list.

- **Input**: `header` (string), `strategy?` (`"cheapest-allowed" | "preferred-network" | "first-allowed"`), `preferNetwork?` (string).

### 11. `kite_verify_stablecoin_contract`
Reads `eth_chainId`, contract bytecode, `symbol()`, and `decimals()` from the RPC and checks agreement with canonical Kite Testnet (`pieUSD`, `18`, `2368`) or Mainnet (`USDC.e`, `6`, `2366`) constants.

- **Input**: `network?` (`"testnet" | "mainnet" | "2368" | "2366" | "eip155:2368" | "eip155:2366"`).

---

## Example MCP Client Configuration

```json
{
  "mcpServers": {
    "kite-x402": {
      "command": "node",
      "args": ["E:/kiteai/kite-x402-mcp/dist/cli.js", "serve"],
      "env": {
        "KITE_NETWORK": "testnet",
        "KITE_ALLOWED_NETWORKS": "testnet",
        "KITE_MAX_CALL_USD": "0.05",
        "KITE_SESSION_BUDGET_USD": "0.50"
      }
    }
  }
}
```
