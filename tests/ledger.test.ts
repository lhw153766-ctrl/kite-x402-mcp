import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadConfig } from "../src/config.js";
import { SessionBudgetGuard } from "../src/policy/budget.js";
import {
  SpendAuditLedger,
  sanitizeAuditUrl,
} from "../src/policy/ledger.js";
import { executePaidRequest } from "../src/x402/client.js";
import { createLocalMockX402Server } from "../src/x402/mock-server.js";

test("sanitizeAuditUrl strips credentials, query strings, and fragments", () => {
  assert.equal(
    sanitizeAuditUrl("https://user:secret@api.example.com/v1/search?apiKey=abc#frag"),
    "https://api.example.com/v1/search",
  );
  assert.equal(sanitizeAuditUrl("ftp://invalid.example/file"), undefined);
});

test("SpendAuditLedger persists entries, aggregates exact BigInt totals, and skips corrupt lines", () => {
  const dir = mkdtempSync(join(tmpdir(), "kite-ledger-test-"));
  const ledgerPath = join(dir, "audit.jsonl");
  try {
    const ledger = new SpendAuditLedger(ledgerPath);
    assert.equal(ledger.summarize().totalEntries, 0);

    ledger.append({
      kind: "payment_committed",
      network: "eip155:2368",
      tokenSymbol: "pieUSD",
      payTo: "0x1111111111111111111111111111111111111111",
      atomicAmount: "1500000000000000", // 0.0015 pieUSD
      formattedAmount: "0.0015",
      targetUrl: "https://svc.example.com/v1/run?token=secret",
      simulated: true,
    });
    ledger.append({
      kind: "payment_committed",
      network: "eip155:2366",
      tokenSymbol: "USDC.e",
      payTo: "0x1111111111111111111111111111111111111111",
      atomicAmount: "2500", // 0.0025 USDC.e
      formattedAmount: "0.0025",
      simulated: false,
    });
    // Inject a malformed line and a line carrying a forbidden secret field.
    appendFileSync(ledgerPath, "not-valid-json\n", "utf8");
    appendFileSync(
      ledgerPath,
      JSON.stringify({
        id: "bad-1",
        timestamp: new Date().toISOString(),
        kind: "payment_committed",
        network: "eip155:2368",
        tokenSymbol: "pieUSD",
        payTo: "0x1111111111111111111111111111111111111111",
        atomicAmount: "1",
        formattedAmount: "0.000000000000000001",
        simulated: true,
        signature: "0xdeadbeef",
      }) + "\n",
      "utf8",
    );

    const summary = ledger.summarize();
    assert.equal(summary.totalEntries, 2);
    assert.equal(summary.skippedLines, 2);
    assert.equal(summary.committedByNetwork["eip155:2368"].amount, "0.0015");
    assert.equal(summary.committedByNetwork["eip155:2366"].amount, "0.0025");
    assert.equal(summary.totalCommittedUsd, "0.004");
    assert.equal(summary.entries[0]?.targetUrl, "https://svc.example.com/v1/run");

    const liveOnly = ledger.summarize({ includeSimulated: false });
    assert.equal(liveOnly.totalEntries, 1);
    assert.equal(liveOnly.totalCommittedUsd, "0.0025");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("executePaidRequest records dry_run, committed, released, and blocked events to audit ledger", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kite-ledger-e2e-"));
  const ledgerPath = join(dir, "audit.jsonl");
  const ledger = new SpendAuditLedger(ledgerPath);
  const server = await createLocalMockX402Server();
  const signer = privateKeyToAccount(generatePrivateKey());
  const config = loadConfig({
    KITE_NETWORK: "testnet",
    KITE_ALLOWED_NETWORKS: "testnet",
    KITE_MAX_CALL_USD: "0.005",
    KITE_SESSION_BUDGET_USD: "0.005",
    KITE_LEDGER_PATH: ledgerPath,
  });
  const guard = new SessionBudgetGuard(config);

  try {
    await executePaidRequest(`${server.origin}/v1/ok?k=secret`, config, guard, {
      dryRun: true,
      payerAddress: signer.address,
      ledger,
      allowPrivateNetwork: true,
    });
    await executePaidRequest(`${server.origin}/v1/ok`, config, guard, {
      dryRun: false,
      signer,
      ledger,
      allowPrivateNetwork: true,
    });
    await executePaidRequest(`${server.origin}/v1/fail`, config, guard, {
      dryRun: false,
      signer,
      ledger,
      allowPrivateNetwork: true,
    });

    const restrictedGuard = new SessionBudgetGuard(
      loadConfig({
        KITE_NETWORK: "testnet",
        KITE_ALLOWED_NETWORKS: "mainnet",
      }),
    );
    await executePaidRequest(`${server.origin}/v1/ok`, config, restrictedGuard, {
      dryRun: false,
      signer,
      ledger,
      allowPrivateNetwork: true,
    });

    const summary = ledger.summarize();
    assert.equal(summary.totalEntries, 4);
    assert.equal(summary.countsByKind.dry_run, 1);
    assert.equal(summary.countsByKind.payment_committed, 1);
    assert.equal(summary.countsByKind.payment_released, 1);
    assert.equal(summary.countsByKind.policy_blocked, 1);
    assert.equal(summary.totalCommittedUsd, "0.001");
    assert.equal(summary.entries[0]?.targetUrl, `${server.origin}/v1/ok`);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
