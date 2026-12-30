# Release & Verification Checklist (`v0.2.0`)

This document summarizes the verifiable KiteAI integration points, reproducible validation commands, and explicit scope boundaries for `kite-x402-mcp` `v0.2.0` (useful for code review, release auditing, and ecosystem indexing such as Electric Capital / Open Dev Data).

## 1. Verifiable KiteAI Ecosystem Integration

All KiteAI bindings live in executable TypeScript source, automated tests, and CI — never in docs alone:

| Area | Source File | KiteAI Binding |
| :--- | :--- | :--- |
| Canonical Chains & Unit Math | [src/kite/chains.ts](../src/kite/chains.ts) | Kite Testnet (`eip155:2368`, Chain ID `2368`, `pieUSD` `0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A`, 18 decimals, EIP-712 `pieUSD` v1, KiteScan `https://testnet.kitescan.ai`, Faucet `https://faucet.gokite.ai`) and Mainnet (`eip155:2366`, Chain ID `2366`, `USDC.e` `0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e`, 6 decimals, EIP-712 `Bridged USDC (Kite AI)` v2, KiteScan `https://kitescan.ai`) |
| Service Registry Discovery | [src/kite/registry.ts](../src/kite/registry.ts) | Commit-pinned fetcher & YAML 1.2 `CORE_SCHEMA` validator for `gokite-ai/kite-x402-services` (`services/<name>/service.yaml`) |
| On-Chain Read-Only Verifiers | [src/kite/onchain.ts](../src/kite/onchain.ts) | Native `KITE` + canonical `pieUSD` / `USDC.e` balance reader, spoof-resistant ERC-20 `Transfer` receipt verifier, and RPC `chainId` / bytecode / `symbol()` / `decimals()` contract integrity checker |
| x402 Protocol, EIP-3009 & Selector | [src/x402/challenge.ts](../src/x402/challenge.ts), [src/x402/eip3009.ts](../src/x402/eip3009.ts), [src/x402/selector.ts](../src/x402/selector.ts), [src/x402/client.ts](../src/x402/client.ts) | `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` / `PAYMENT-RESPONSE` decoding, canonical EIP-712 `TransferWithAuthorization` builder/verifier, cross-decimal `BigInt` option selector, and atomic 402 retry client |
| Security & Passport Helpers | [src/x402/ssrf.ts](../src/x402/ssrf.ts), [src/x402/passport.ts](../src/x402/passport.ts), [src/policy/budget.ts](../src/policy/budget.ts), [src/policy/ledger.ts](../src/policy/ledger.ts) | Fail-closed SSRF guard (`KITE_ALLOW_PRIVATE_URLS=false`), `gokite-ai/kite-x402-axum`-aligned `PAYMENT-SIGNATURE` / legacy `X-PAYMENT` redactor & `kpass` preview/reconciler, atomic session budget reservations, and secret-free JSONL audit ledger |
| MCP Server & Diagnostic CLI | [src/mcp/server.ts](../src/mcp/server.ts), [src/cli.ts](../src/cli.ts) | 11 read-only/dry-run MCP tools over stdio, `doctor`, `--verify-contract`, `--print-mcp-config`, `--simulate-local`, `--balance`, `--verify-tx`, `--discover-services` |

## 2. Reproducible Verification Commands

### Offline & CI Checks (Deterministic, No External Network Required)

```bash
npm ci
npm run check            # tsc --noEmit + node:test suite + tsc -p tsconfig.build.json
npm run test:package     # isolated offline npm pack install, ESM import & CLI smoke checks
node dist/cli.js doctor --offline --json
node dist/cli.js --print-mcp-config
```

### Live Read-Only Kite Testnet Check (Zero Signing, No Private Keys)

```bash
npm run test:testnet
node dist/cli.js --verify-contract --json
node dist/cli.js --balance 0x0000000000000000000000000000000000000000 --network testnet --json
```

## 3. Honest Simulation vs. Live-Chain Boundary

- **Offline / Loopback Tests**: `--simulate-local`, `doctor --offline`, and `tests/*.test.ts` use ephemeral `viem` test keys, loopback HTTP servers (`127.0.0.1`), and synthetic transaction hashes explicitly labeled `simulated: true` / `scope: "local-simulation-only"`.
- **Live Read-Only Checks**: `npm run test:testnet`, `--verify-contract`, `--balance`, `--verify-tx`, and `--check-network` query live Kite RPC (`https://rpc-testnet.gokite.ai` / `https://rpc.gokite.ai`) and Pieverse Facilitator (`https://facilitator.pieverse.io/v2/supported`) strictly read-only without submitting transactions.
- **No Custodian / No Private Key Exposure**: Neither the MCP server nor CLI accepts private keys. Hosts requiring automated live settlement integrate `executePaidRequest(..., { dryRun: false, signer })` programmatically or execute approved `kpass` sessions externally (see [docs/TESTNET_RUNBOOK.md](TESTNET_RUNBOOK.md) and [SECURITY.md](../SECURITY.md)).
