import assert from "node:assert/strict";
import test from "node:test";
import { KITE_TESTNET } from "../src/kite/chains.js";
import {
  buildKpassSessionCommand,
  parsePassportExecutionOutput,
  parsePaymentSignatureHeader,
} from "../src/x402/passport.js";

function encodeEnvelope(overrides: Record<string, unknown> = {}): string {
  const sig = `0x${"ab".repeat(65)}`;
  const nonce = `0x${"cd".repeat(32)}`;
  const envelope = {
    x402Version: 2,
    accepted: {
      scheme: "exact",
      network: KITE_TESTNET.network,
      amount: "1000000000000000",
      asset: KITE_TESTNET.stablecoin.address,
      payTo: "0x1111111111111111111111111111111111111111",
      extra: {
        name: KITE_TESTNET.stablecoin.eip712Name,
        version: KITE_TESTNET.stablecoin.eip712Version,
      },
    },
    payload: {
      signature: sig,
      authorization: {
        from: "0x2222222222222222222222222222222222222222",
        to: "0x1111111111111111111111111111111111111111",
        value: "1000000000000000",
        validAfter: "1700000000",
        validBefore: "1700000300",
        nonce,
      },
    },
    ...overrides,
  };
  return Buffer.from(JSON.stringify(envelope), "utf8").toString("base64");
}

test("parsePaymentSignatureHeader validates canonical and legacy headers without leaking signature", () => {
  const encoded = encodeEnvelope();
  const modern = parsePaymentSignatureHeader(encoded, "PAYMENT-SIGNATURE");
  assert.equal(modern.validForKite, true);
  assert.equal(modern.legacyHeader, false);
  assert.equal(modern.formattedAmount, "0.001");
  assert.equal(modern.signatureByteLength, 65);
  assert.equal(JSON.stringify(modern).includes("abababab"), false);

  const legacy = parsePaymentSignatureHeader(encoded, "X-PAYMENT");
  assert.equal(legacy.validForKite, true);
  assert.equal(legacy.legacyHeader, true);
  assert.ok(legacy.warnings.some((w) => w.includes("Legacy X-PAYMENT")));

  // Malformed JSON error must not echo raw secret-like header input.
  assert.throws(
    () => parsePaymentSignatureHeader(Buffer.from("super-secret-value", "utf8").toString("base64")),
    (err: Error) => err.message.includes("not valid JSON") && !err.message.includes("super-secret"),
  );
});

test("parsePaymentSignatureHeader flags mismatched authorization value and excessive nesting", () => {
  const mismatched = encodeEnvelope({
    payload: {
      signature: `0x${"ab".repeat(65)}`,
      authorization: {
        from: "0x2222222222222222222222222222222222222222",
        to: "0x1111111111111111111111111111111111111111",
        value: "9999999999999999",
        validAfter: "1700000000",
        validBefore: "1700000300",
        nonce: `0x${"cd".repeat(32)}`,
      },
    },
  });
  const res = parsePaymentSignatureHeader(mismatched);
  assert.equal(res.validForKite, false);
  assert.ok(res.warnings.some((w) => w.includes("does not match accepted amount")));

  const deeplyNested = `${"[".repeat(25)}1${"]".repeat(25)}`;
  assert.throws(
    () => parsePaymentSignatureHeader(Buffer.from(deeplyNested, "utf8").toString("base64")),
    /nesting depth/,
  );
});

test("buildKpassSessionCommand and parsePassportExecutionOutput follow kpass spec safely", async () => {
  const cmd = await buildKpassSessionCommand({
    url: "https://api.example.com/v1/weather",
    sessionId: "sess_testnet-01",
    method: "GET",
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  assert.deepEqual(cmd.argv, [
    "kpass",
    "session",
    "execute",
    "--method",
    "GET",
    "--url",
    "https://api.example.com/v1/weather",
    "--session-id",
    "sess_testnet-01",
    "--output",
    "json",
    "--no-interactive",
  ]);

  await assert.rejects(
    () =>
      buildKpassSessionCommand({
        url: "https://api.example.com/v1/weather",
        sessionId: "bad;rm -rf /",
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
    /sessionId/,
  );

  const txHash = `0x${"12".repeat(32)}`;
  const summary = parsePassportExecutionOutput(
    JSON.stringify({
      status: "settled",
      session_id: "sess_testnet-01",
      secretToken: "must-not-leak",
      settlement: {
        network: "eip155:2368",
        txHash,
        payer: "0x2222222222222222222222222222222222222222",
        payTo: "0x1111111111111111111111111111111111111111",
        asset: KITE_TESTNET.stablecoin.address,
        amount: "1000000000000000",
        nonce: `0x${"ef".repeat(32)}`,
      },
    }),
  );
  assert.equal(summary.formattedAmount, "0.001");
  assert.equal(summary.explorerTxUrl, `https://testnet.kitescan.ai/tx/${txHash}`);
  assert.equal(JSON.stringify(summary).includes("must-not-leak"), false);
  assert.equal(summary.warnings.length, 0);
});
