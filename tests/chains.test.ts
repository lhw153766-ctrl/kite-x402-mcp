import assert from "node:assert/strict";
import test from "node:test";
import {
  KITE_MAINNET,
  KITE_TESTNET,
  formatTokenUnits,
  resolveKiteNetwork,
  usdToAtomicUnits,
} from "../src/kite/chains.js";

test("resolveKiteNetwork resolves names, numeric IDs, and CAIP-2 IDs", () => {
  assert.equal(resolveKiteNetwork("testnet"), KITE_TESTNET);
  assert.equal(resolveKiteNetwork(2368), KITE_TESTNET);
  assert.equal(resolveKiteNetwork("EIP155:2368"), KITE_TESTNET);

  assert.equal(resolveKiteNetwork("mainnet"), KITE_MAINNET);
  assert.equal(resolveKiteNetwork("2366"), KITE_MAINNET);
  assert.equal(resolveKiteNetwork("eip155:2366"), KITE_MAINNET);

  assert.equal(resolveKiteNetwork("ethereum"), undefined);
});

test("usdToAtomicUnits preserves exact BigInt precision for 18-decimal pieUSD and 6-decimal USDC.e", () => {
  assert.equal(
    usdToAtomicUnits("$0.001", KITE_TESTNET.stablecoin.decimals),
    1_000_000_000_000_000n,
  );
  assert.equal(
    usdToAtomicUnits("0.001", KITE_MAINNET.stablecoin.decimals),
    1_000n,
  );
  assert.equal(
    usdToAtomicUnits("1.234567", KITE_TESTNET.stablecoin.decimals),
    1_234_567_000_000_000_000n,
  );
});

test("usdToAtomicUnits rejects zero, negative, or over-precision USD strings", () => {
  assert.throws(() => usdToAtomicUnits("0", 18));
  assert.throws(() => usdToAtomicUnits("-0.01", 6));
  assert.throws(() => usdToAtomicUnits("0.0000001", 6));
});

test("formatTokenUnits formats atomic amounts cleanly", () => {
  assert.equal(formatTokenUnits(1_000_000_000_000_000n, 18), "0.001");
  assert.equal(formatTokenUnits("1500000", 6), "1.5");
  assert.equal(formatTokenUnits(0n, 18), "0");
});
