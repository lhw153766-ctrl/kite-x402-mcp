import assert from "node:assert/strict";
import test from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadConfig } from "../src/config.js";
import { SessionBudgetGuard } from "../src/policy/budget.js";
import { executePaidRequest } from "../src/x402/client.js";
import type { Eip3009Signer } from "../src/x402/eip3009.js";
import {
  createLocalMockX402Server,
  runLocalSimulation,
} from "../src/x402/mock-server.js";

test("runLocalSimulation passes all end-to-end loopback x402 checks", async () => {
  const report = await runLocalSimulation();
  assert.equal(report.ok, true);
  assert.equal(report.scope, "local-simulation-only");
  assert.equal(report.simulated, true);
  assert.equal(report.checks.length, 3);
  assert.equal(report.ledger.spentUsd, "0.001");
  assert.equal(report.ledger.reservedUsd, "0");
});

test("SessionBudgetGuard reservations block concurrent overspending and allow idempotent release", async () => {
  const server = await createLocalMockX402Server({
    atomicAmount: "30000000000000000", // 0.03 pieUSD
  });
  const signer = privateKeyToAccount(generatePrivateKey());
  const config = loadConfig({
    KITE_NETWORK: "testnet",
    KITE_ALLOWED_NETWORKS: "testnet",
    KITE_MAX_CALL_USD: "0.05",
    KITE_SESSION_BUDGET_USD: "0.05",
  });
  const guard = new SessionBudgetGuard(config);

  try {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstSignStarted!: () => void;
    const signReady = new Promise<void>((resolve) => {
      firstSignStarted = resolve;
    });

    const slowSigner: Eip3009Signer = {
      address: signer.address,
      signTypedData: async (args) => {
        firstSignStarted();
        await gate;
        return signer.signTypedData(args);
      },
    };

    const req1 = executePaidRequest(`${server.origin}/v1/ok`, config, guard, {
      dryRun: false,
      signer: slowSigner,
      allowPrivateNetwork: true,
    });
    await signReady;

    assert.equal(guard.getLedgerSnapshot().reservedUsd, "0.03");
    assert.equal(guard.getLedgerSnapshot().remainingUsd, "0.02");

    const req2 = await executePaidRequest(
      `${server.origin}/v1/ok`,
      config,
      guard,
      { dryRun: false, signer, allowPrivateNetwork: true },
    );
    assert.equal(req2.policyAllowed, false);
    assert.equal(req2.paid, false);
    assert.match(req2.policy?.reasons.join(" ") ?? "", /remaining session budget/);

    releaseFirst();
    const res1 = await req1;
    assert.equal(res1.status, 200);
    assert.equal(res1.paid, true);
    assert.equal(guard.getLedgerSnapshot().spentUsd, "0.03");
    assert.equal(guard.getLedgerSnapshot().reservedUsd, "0");
    assert.equal(guard.getLedgerSnapshot().remainingUsd, "0.02");
  } finally {
    await server.close();
  }
});

test("executePaidRequest releases reservation if signer throws", async () => {
  const server = await createLocalMockX402Server();
  const account = privateKeyToAccount(generatePrivateKey());
  const config = loadConfig({
    KITE_NETWORK: "testnet",
    KITE_ALLOWED_NETWORKS: "testnet",
    KITE_MAX_CALL_USD: "0.05",
    KITE_SESSION_BUDGET_USD: "0.05",
  });
  const guard = new SessionBudgetGuard(config);

  try {
    await assert.rejects(
      executePaidRequest(`${server.origin}/v1/ok`, config, guard, {
        dryRun: false,
        allowPrivateNetwork: true,
        signer: {
          address: account.address,
          signTypedData: async () => {
            throw new Error("Simulated wallet rejection");
          },
        },
      }),
      /Simulated wallet rejection/,
    );
    assert.equal(guard.getLedgerSnapshot().spentUsd, "0");
    assert.equal(guard.getLedgerSnapshot().reservedUsd, "0");
  } finally {
    await server.close();
  }
});

test("executePaidRequest selects allowed option automatically via selection strategy", async () => {
  const server = await createLocalMockX402Server({
    atomicAmount: "1000000000000000", // 0.001 pieUSD
  });
  const signer = privateKeyToAccount(generatePrivateKey());
  const config = loadConfig({
    KITE_NETWORK: "testnet",
    KITE_ALLOWED_NETWORKS: "testnet",
    KITE_MAX_CALL_USD: "0.05",
    KITE_SESSION_BUDGET_USD: "0.05",
  });
  const guard = new SessionBudgetGuard(config);

  try {
    const res = await executePaidRequest(`${server.origin}/v1/ok`, config, guard, {
      dryRun: false,
      signer,
      allowPrivateNetwork: true,
      selection: { strategy: "cheapest-allowed", preferNetwork: "testnet" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.paid, true);
    assert.equal(res.selectedOptionIndex, 0);

    const tinyGuard = new SessionBudgetGuard(
      loadConfig({
        KITE_NETWORK: "testnet",
        KITE_ALLOWED_NETWORKS: "testnet",
        KITE_MAX_CALL_USD: "0.0005",
        KITE_SESSION_BUDGET_USD: "0.0005",
      }),
    );
    const blocked = await executePaidRequest(
      `${server.origin}/v1/ok`,
      config,
      tinyGuard,
      {
        dryRun: true,
        payerAddress: signer.address,
        allowPrivateNetwork: true,
        selection: { strategy: "cheapest-allowed" },
      },
    );
    assert.equal(blocked.policyAllowed, false);
    assert.equal(blocked.paid, false);
    assert.match(blocked.error ?? "", /No allowed payment option/);
  } finally {
    await server.close();
  }
});
