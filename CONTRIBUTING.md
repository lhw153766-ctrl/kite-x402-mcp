# Contributing to kite-x402-mcp

Thank you for helping improve Kite x402 tooling for autonomous AI agents.

## Development Setup

```bash
npm install
npm run check
```

## Guidelines

1. Branch from `main` using `feat/<topic>` or `fix/<topic>`.
2. Keep protocol constants aligned with official KiteAI documentation (`eip155:2368` Testnet and `eip155:2366` Mainnet).
3. Never commit private keys, wallet seeds, or live credentials. Use synthetic test fixtures and localhost mock servers in automated tests.
4. Run `npm run typecheck`, `npm test`, and `npm run build` before opening a pull request.
5. Update `CHANGELOG.md` and the relevant documentation in `docs/` when changing CLI flags, MCP tool schemas, or policy rules.
