import assert from "node:assert/strict";
import test from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadConfig } from "../src/config.js";
import { KITE_MAINNET, KITE_TESTNET } from "../src/kite/chains.js";
import { SessionBudgetGuard } from "../src/policy/budget.js";
import { parsePaymentRequiredHeader } from "../src/x402/challenge.js";
import {
  buildEip3009Authorization,
  serializePaymentSignaturePreview,
  signEip3009Authorization,
  verifyEip3009Signature,
} from "../src/x402/eip3009.js";

function makeChallengeHeader(overrides: Record<string, unknown> = {}): string {
  return Buffer.from(
    JSON.stringify({
      x402Version: 2,
      accepts: [
        {
          scheme: "exact",
          network: KITE_TESTNET.network,
          asset: KITE_TESTNET.stablecoin.address,
          amount: "1000000000000000", // 0.001 pieUSD
          payTo: "0x1111111111111111111111111111111111111111",
          maxTimeoutSeconds: 300,
          extra: { name: "pieUSD", version: "1" },
          ...overrides,
        },
      ],
    }),
    "utf8",
  ).toString("base64");
}

test("buildEip3009Authorization creates canonical Kite Testnet and Mainnet EIP-712 domains", () => {
  const payer = privateKeyToAccount(generatePrivateKey()).address;
  const testnetOption = parsePaymentRequiredHeader(makeChallengeHeader()).options[0]!;
  const td = buildEip3009Authorization(testnetOption, payer, {
    nowSeconds: 1_700_000_000,
    ttlSeconds: 180,
    clockSkewSeconds: 30,
  });

  assert.deepEqual(td.domain, {
    name: "pieUSD",
    version: "1",
    chainId: 2368,
    verifyingContract: KITE_TESTNET.stablecoin.address,
  });
  assert.equal(td.message.value, 1_000_000_000_000_000n);
  assert.equal(td.message.validAfter, 1_699_999_970n);
  assert.equal(td.message.validBefore, 1_700_000_180n);

  const mainnetOption = parsePaymentRequiredHeader(
    makeChallengeHeader({
      network: KITE_MAINNET.network,
      asset: KITE_MAINNET.stablecoin.address,
      amount: "1000",
      extra: { name: "Bridged USDC (Kite AI)", version: "2" },
    }),
  ).options[0]!;
  const tdMain = buildEip3009Authorization(mainnetOption, payer);
  assert.equal(tdMain.domain.chainId, 2366);
  assert.equal(tdMain.domain.name, "Bridged USDC (Kite AI)");
  assert.equal(tdMain.domain.version, "2");
});

test("signEip3009Authorization blocks policy violations before invoking signer", async () => {
  const config = loadConfig({
    KITE_NETWORK: "testnet",
    KITE_ALLOWED_NETWORKS: "testnet",
    KITE_MAX_CALL_USD: "0.0005",
  });
  const guard = new SessionBudgetGuard(config);
  const option = parsePaymentRequiredHeader(makeChallengeHeader()).options[0]!;
  let signerCalled = false;
  const account = privateKeyToAccount(generatePrivateKey());

  const result = await signEip3009Authorization(option, guard, {
    dryRun: false,
    signer: {
      address: account.address,
      signTypedData: async (args) => {
        signerCalled = true;
        return account.signTypedData(args);
      },
    },
  });

  assert.equal(result.allowed, false);
  assert.equal(result.signed, false);
  assert.equal(signerCalled, false);
});

test("signEip3009Authorization supports dryRun preview and offline sign/verify roundtrip", async () => {
  const config = loadConfig({
    KITE_NETWORK: "testnet",
    KITE_ALLOWED_NETWORKS: "testnet",
    KITE_MAX_CALL_USD: "0.05",
  });
  const guard = new SessionBudgetGuard(config);
  const option = parsePaymentRequiredHeader(makeChallengeHeader()).options[0]!;
  const account = privateKeyToAccount(generatePrivateKey());

  const previewResult = await signEip3009Authorization(option, guard, {
    payerAddress: account.address,
    dryRun: true,
    authorization: { nowSeconds: 1_700_000_000, ttlSeconds: 120 },
  });
  assert.equal(previewResult.allowed, true);
  assert.equal(previewResult.dryRun, true);
  assert.equal(previewResult.signed, false);
  assert.equal(previewResult.headerBase64, undefined);
  assert.equal(previewResult.preview?.message.value, "1000000000000000");

  const signedResult = await signEip3009Authorization(option, guard, {
    dryRun: false,
    signer: account,
    authorization: { nowSeconds: 1_700_000_000, ttlSeconds: 120 },
  });
  assert.equal(signedResult.allowed, true);
  assert.equal(signedResult.signed, true);
  assert.ok(signedResult.headerBase64 && signedResult.typedData && signedResult.envelope);

  const validSig = await verifyEip3009Signature(
    signedResult.typedData,
    signedResult.envelope.payload.signature,
  );
  assert.equal(validSig, true);

  const decoded = JSON.parse(
    Buffer.from(signedResult.headerBase64, "base64").toString("utf8"),
  );
  assert.equal(decoded.x402Version, 2);
  assert.equal(decoded.accepted.network, "eip155:2368");
  assert.equal(decoded.payload.authorization.from, account.address);

  const redacted = serializePaymentSignaturePreview(signedResult.envelope);
  assert.equal(redacted.signaturePresent, true);
  assert.equal("signature" in redacted, false);
});
