import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig, validateConfig } from "../src/config.js";
import { KITE_MAINNET, KITE_TESTNET } from "../src/kite/chains.js";
import { SessionBudgetGuard } from "../src/policy/budget.js";
import { parsePaymentRequiredHeader } from "../src/x402/challenge.js";

test("validateConfig rejects inconsistent caps and invalid addresses", () => {
  const invalid = validateConfig({
    KITE_MAX_CALL_USD: "1.00",
    KITE_SESSION_BUDGET_USD: "0.20",
    KITE_ALLOWED_PAY_TO: "not-an-address",
  });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some((e) => e.includes("KITE_MAX_CALL_USD")));
  assert.ok(invalid.errors.some((e) => e.includes("KITE_ALLOWED_PAY_TO")));
});

test("SessionBudgetGuard blocks mainnet when only testnet is allowed and enforces per-call cap", () => {
  const config = loadConfig({
    KITE_NETWORK: "testnet",
    KITE_ALLOWED_NETWORKS: "testnet",
    KITE_MAX_CALL_USD: "0.01",
    KITE_SESSION_BUDGET_USD: "0.05",
    KITE_ALLOWED_PAY_TO: "0x1111111111111111111111111111111111111111",
  });
  const guard = new SessionBudgetGuard(config);

  const validHeader = Buffer.from(
    JSON.stringify({
      x402Version: 2,
      accepts: [
        {
          scheme: "exact",
          network: KITE_TESTNET.network,
          asset: KITE_TESTNET.stablecoin.address,
          amount: "5000000000000000", // 0.005 pieUSD
          payTo: "0x1111111111111111111111111111111111111111",
          extra: { name: "pieUSD", version: "1" },
        },
        {
          scheme: "exact",
          network: KITE_MAINNET.network,
          asset: KITE_MAINNET.stablecoin.address,
          amount: "5000", // 0.005 USDC.e
          payTo: "0x1111111111111111111111111111111111111111",
          extra: { name: "Bridged USDC (Kite AI)", version: "2" },
        },
        {
          scheme: "exact",
          network: KITE_TESTNET.network,
          asset: KITE_TESTNET.stablecoin.address,
          amount: "20000000000000000", // 0.02 pieUSD > 0.01 cap
          payTo: "0x9999999999999999999999999999999999999999",
          extra: { name: "pieUSD", version: "1" },
        },
      ],
    }),
    "utf8",
  ).toString("base64");

  const challenge = parsePaymentRequiredHeader(validHeader);
  const res0 = guard.evaluateOption(challenge.options[0]!);
  const res1 = guard.evaluateOption(challenge.options[1]!);
  const res2 = guard.evaluateOption(challenge.options[2]!);

  assert.equal(res0.allowed, true);
  assert.equal(res1.allowed, false);
  assert.ok(res1.reasons.some((r) => r.includes("KITE_ALLOWED_NETWORKS")));
  assert.equal(res2.allowed, false);
  assert.ok(res2.reasons.some((r) => r.includes("KITE_ALLOWED_PAY_TO")));
  assert.ok(res2.reasons.some((r) => r.includes("per-call cap")));
});
