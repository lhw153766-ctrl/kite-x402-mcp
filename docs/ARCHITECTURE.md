# Architecture — `kite-x402-mcp`

## Directory Structure

```text
kite-x402-mcp/
├── src/
│   ├── kite/
│   │   ├── chains.ts          # Canonical Kite Mainnet/Testnet constants & BigInt unit math
│   │   ├── onchain.ts         # Read-only KITE/pieUSD/USDC.e balance & Transfer receipt verifier
│   │   └── registry.ts        # Commit-pinned gokite-ai/kite-x402-services discovery & validation
│   ├── policy/
│   │   ├── budget.ts          # Fail-closed SessionBudgetGuard (network, cap, allowlist & reservations)
│   │   └── ledger.ts          # Append-only redacted JSONL spend audit ledger & BigInt summaries
│   ├── x402/
│   │   ├── challenge.ts       # PAYMENT-REQUIRED & PAYMENT-RESPONSE Base64/Zod validation
│   │   ├── client.ts          # Paid 402 retry client with atomic reservation commit/release
│   │   ├── eip3009.ts         # EIP-3009 TransferWithAuthorization builder, policy-gated signer & verifier
│   │   ├── mock-server.ts     # Ephemeral loopback simulated 402 server & acceptance check
│   │   ├── passport.ts        # PAYMENT-SIGNATURE/X-PAYMENT redactor & kpass command/reconcile helpers
│   │   ├── probe.ts           # Bounded read-only HTTP quote probe & RPC/Facilitator status
│   │   ├── selector.ts        # Cross-decimal exact BigInt multi-option payment selector
│   │   └── ssrf.ts            # Fail-closed SSRF guard blocking private/loopback/metadata hosts & DNS IPs
│   ├── mcp/
│   │   └── server.ts          # MCP Server (stdio) exposing Kite tools
│   ├── config.ts              # Environment parser and cross-field validation
│   ├── cli.ts                 # Diagnostic CLI + `serve` entrypoint
│   └── index.ts               # Public library exports
├── tests/                     # Node native test runner regression tests
├── docs/                      # Architecture, tool/CLI reference, testing & deployment
└── .github/workflows/ci.yml   # Typecheck, test, build, and CLI smoke verification
```

---

## Module Responsibilities & Data Flow

```text
+--------------------+      1. Tool Call / CLI      +-----------------------+
|  AI Agent / User   | ---------------------------> |  MCP Server / CLI     |
+--------------------+                              +-----------------------+
                                                               |
                        +--------------------------------------+
                        v                                      v
          +---------------------------+          +---------------------------+
          |  x402/probe.ts            |          |  kite/chains.ts           |
          |  - GET/POST (no pay)      |          |  - eip155:2368 (pieUSD)   |
          |  - RPC eth_blockNumber    |          |  - eip155:2366 (USDC.e)   |
          |  - Facilitator /supported |          +---------------------------+
          +---------------------------+                        |
                        |                                      |
                        v                                      v
          +---------------------------+          +---------------------------+
          |  x402/challenge.ts        | -------> |  policy/budget.ts         |
          |  - Decode Base64 header   |          |  - Normalize to 18 dec    |
          |  - Verify Kite asset &    |          |  - Enforce network, cap   |
          |    EIP-712 domain match   |          |    & recipient allowlist  |
          +---------------------------+          +---------------------------+
```

## Design Invariants

1. **Precision Across Decimals**: Kite Testnet `pieUSD` uses `18` decimals whereas Kite Mainnet `USDC.e` uses `6` decimals. All conversions in `src/kite/chains.ts` and `src/policy/budget.ts` operate on `BigInt` scaled integers so small prices (`0.0005`, `0.001`) never suffer IEEE-754 rounding errors.
2. **Fail-Closed Validation**: Unknown networks, mismatched token contract addresses, mismatched EIP-712 domain versions, redirects during endpoint probes, or oversized response bodies (> 64 KiB) are explicitly rejected rather than silently accepted.
3. **Bounded Network I/O**: All `fetch` operations enforce `AbortSignal.timeout(KITE_HTTP_TIMEOUT_MS)`, disable automatic redirects (`redirect: "error"`), and cap buffered response streams.
