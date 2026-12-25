import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { KITE_MAINNET, KITE_TESTNET } from "../src/kite/chains.js";
import { SessionBudgetGuard } from "../src/policy/budget.js";
import { parsePaymentRequiredHeader } from "../src/x402/challenge.js";
import { selectPaymentOption } from "../src/x402/selector.js";

function makeChallenge(accepts: readonly Record<string, unknown>[]) {
  const b64 = Buffer.from(
    JSON.stringify({ x402Version: 2, accepts }),
    "utf8",
  ).toString("base64");
  return parsePaymentRequiredHeader(b64);
}

const PAY_TO = "0x1111111111111111111111111111111111111111";

test("selectPaymentOption picks cheapest allowed option across 18-dec pieUSD and 6-dec USDC.e", () => {
  const challenge = makeChallenge([
    // Index 0: Testnet 0.005 pieUSD (18 decimals)
    {
      scheme: "exact",
      network: KITE_TESTNET.network,
      asset: KITE_TESTNET.stablecoin.address,
      amount: "5000000000000000",
      payTo: PAY_TO,
      extra: {
        name: KITE_TESTNET.stablecoin.eip712Name,
        version: KITE_TESTNET.stablecoin.eip712Version,
      },
    },
    // Index 1: Mainnet 0.002 USDC.e (6 decimals) -> cheaper
    {
      scheme: "exact",
      network: KITE_MAINNET.network,
      asset: KITE_MAINNET.stablecoin.address,
      amount: "2000",
      payTo: PAY_TO,
      extra: {
        name: KITE_MAINNET.stablecoin.eip712Name,
        version: KITE_MAINNET.stablecoin.eip712Version,
      },
    },
    // Index 2: Invalid asset on testnet (0.0001) -> must be skipped
    {
      scheme: "exact",
      network: KITE_TESTNET.network,
      asset: "0x0000000000000000000000000000000000000099",
      amount: "100000000000000",
      payTo: PAY_TO,
    },
  ]);

  const dualConfig = loadConfig({
    KITE_NETWORK: "testnet",
    KITE_ALLOWED_NETWORKS: "testnet,mainnet",
    KITE_MAX_CALL_USD: "0.05",
    KITE_SESSION_BUDGET_USD: "0.50",
  });
  const cheapest = selectPaymentOption(challenge, new SessionBudgetGuard(dualConfig), {
    strategy: "cheapest-allowed",
  });
  assert.equal(cheapest.selectedIndex, 1);
  assert.equal(cheapest.selectedOption?.kiteChain?.network, "eip155:2366");
  assert.equal(cheapest.selectedOption?.formattedAmount, "0.002");

  // With testnet-only guard, mainnet #1 is rejected so #0 wins.
  const testnetConfig = loadConfig({
    KITE_NETWORK: "testnet",
    KITE_ALLOWED_NETWORKS: "testnet",
  });
  const testnetOnly = selectPaymentOption(challenge, new SessionBudgetGuard(testnetConfig), {
    strategy: "cheapest-allowed",
  });
  assert.equal(testnetOnly.selectedIndex, 0);
  assert.equal(testnetOnly.candidates[1]?.evaluation.allowed, false);
  assert.equal(testnetOnly.candidates[2]?.evaluation.allowed, false);
});

test("selectPaymentOption honors preferred-network, first-allowed, tie-breaks, and rejects invalid inputs", () => {
  const challenge = makeChallenge([
    // Index 0: Mainnet 0.002 USDC.e
    {
      scheme: "exact",
      network: KITE_MAINNET.network,
      asset: KITE_MAINNET.stablecoin.address,
      amount: "2000",
      payTo: PAY_TO,
      extra: {
        name: KITE_MAINNET.stablecoin.eip712Name,
        version: KITE_MAINNET.stablecoin.eip712Version,
      },
    },
    // Index 1: Testnet 0.002 pieUSD (same price -> tie-break prefers preferNetwork)
    {
      scheme: "exact",
      network: KITE_TESTNET.network,
      asset: KITE_TESTNET.stablecoin.address,
      amount: "2000000000000000",
      payTo: PAY_TO,
      extra: {
        name: KITE_TESTNET.stablecoin.eip712Name,
        version: KITE_TESTNET.stablecoin.eip712Version,
      },
    },
  ]);

  const dualConfig = loadConfig({
    KITE_NETWORK: "testnet",
    KITE_ALLOWED_NETWORKS: "testnet,mainnet",
  });
  const guard = new SessionBudgetGuard(dualConfig);

  const tied = selectPaymentOption(challenge, guard, {
    strategy: "cheapest-allowed",
    preferNetwork: "testnet",
  });
  assert.equal(tied.selectedIndex, 1);

  const preferred = selectPaymentOption(challenge, guard, {
    strategy: "preferred-network",
    preferNetwork: "2368",
  });
  assert.equal(preferred.selectedIndex, 1);
  assert.equal(preferred.preferredNetwork, "eip155:2368");

  const first = selectPaymentOption(challenge, guard, {
    strategy: "first-allowed",
  });
  assert.equal(first.selectedIndex, 0);

  // Blocked when exceeding cap.
  const tightGuard = new SessionBudgetGuard(
    loadConfig({
      KITE_NETWORK: "testnet",
      KITE_ALLOWED_NETWORKS: "testnet,mainnet",
      KITE_MAX_CALL_USD: "0.001",
      KITE_SESSION_BUDGET_USD: "0.01",
    }),
  );
  const none = selectPaymentOption(challenge, tightGuard);
  assert.equal(none.selectedIndex, null);
  assert.match(none.reason, /No allowed payment option/);

  assert.throws(
    () => selectPaymentOption(challenge, guard, { preferNetwork: "ethereum" }),
    /Unsupported preferNetwork/,
  );
});
