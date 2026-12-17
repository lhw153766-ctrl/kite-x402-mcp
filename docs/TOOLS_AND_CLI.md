# MCP Tools & CLI Reference

## CLI Commands

Run via `node dist/cli.js <command>` or `npm run dev -- <command>`:

| Command / Flag | Description | Exit Code |
| :--- | :--- | :--- |
| `--help` | Print CLI usage instructions | `0` |
| `--version` | Print package version from `package.json` | `0` |
| `--check-config [--json]` | Validate environment variables offline without network calls | `0` valid, `1` invalid |
| `--check-network [--json]` | Check Kite RPC (`eth_blockNumber`) and Facilitator (`/supported`) | `0` reachable, `1` failure |
| `--inspect-header <b64> [--json]` | Decode and policy-check a raw Base64 `PAYMENT-REQUIRED` header offline | `0` valid, `1` error |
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
