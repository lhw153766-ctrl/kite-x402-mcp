import assert from "node:assert/strict";
import test from "node:test";
import { KITE_TESTNET } from "../src/kite/chains.js";
import {
  parsePaymentRequiredHeader,
  parsePaymentResponseHeader,
} from "../src/x402/challenge.js";

function toBase64Json(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

test("parsePaymentRequiredHeader accepts valid Kite Testnet x402 v2 quote", () => {
  const header = toBase64Json({
    x402Version: 2,
    resource: { url: "https://weather.example/v1/forecast" },
    accepts: [
      {
        scheme: "exact",
        network: "eip155:2368",
        asset: KITE_TESTNET.stablecoin.address,
        amount: "1000000000000000",
        payTo: "0x1111111111111111111111111111111111111111",
        maxTimeoutSeconds: 300,
        extra: { name: "pieUSD", version: "1" },
      },
    ],
  });

  const parsed = parsePaymentRequiredHeader(header);
  assert.equal(parsed.x402Version, 2);
  assert.equal(parsed.options.length, 1);
  const option = parsed.options[0]!;
  assert.equal(option.validForKite, true);
  assert.equal(option.formattedAmount, "0.001");
  assert.equal(option.tokenSymbol, "pieUSD");
  assert.deepEqual(option.warnings, []);
});

test("parsePaymentRequiredHeader flags mismatched asset contract or EIP-712 domain", () => {
  const header = toBase64Json({
    x402Version: 2,
    accepts: [
      {
        scheme: "exact",
        network: "eip155:2368",
        asset: "0x9999999999999999999999999999999999999999",
        amount: "1000000000000000",
        payTo: "0x1111111111111111111111111111111111111111",
        extra: { name: "WrongToken", version: "9" },
      },
    ],
  });

  const parsed = parsePaymentRequiredHeader(header);
  const option = parsed.options[0]!;
  assert.equal(option.validForKite, false);
  assert.equal(option.warnings.length, 3);
});

test("parsePaymentResponseHeader attaches KiteScan link for valid tx hash", () => {
  const tx = "0x" + "ab".repeat(32);
  const header = toBase64Json({
    success: true,
    transaction: tx,
    network: "eip155:2368",
    payer: "0x2222222222222222222222222222222222222222",
  });

  const receipt = parsePaymentResponseHeader(header);
  assert.equal(receipt.success, true);
  assert.equal(receipt.explorerTxUrl, `https://testnet.kitescan.ai/tx/${tx}`);
});
