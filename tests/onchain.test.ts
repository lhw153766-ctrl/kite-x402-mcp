import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, encodeEventTopics, type Hex } from "viem";
import { KITE_TESTNET } from "../src/kite/chains.js";
import {
  KITE_ERC20_READ_ABI,
  getKiteWalletBalances,
  verifyKiteStablecoinContract,
  verifyKiteTransactionReceipt,
} from "../src/kite/onchain.js";

const PAYER = "0x2222222222222222222222222222222222222222";
const PAY_TO = "0x1111111111111111111111111111111111111111";
const SPOOF_TOKEN = "0x9999999999999999999999999999999999999999";
const TX_HASH = `0x${"ab".repeat(32)}`;

function makeTransferLog(
  address: `0x${string}`,
  from: `0x${string}`,
  to: `0x${string}`,
  value: bigint,
) {
  const topics = encodeEventTopics({
    abi: KITE_ERC20_READ_ABI,
    eventName: "Transfer",
    args: { from, to },
  }) as [Hex, ...Hex[]];
  const data = encodeAbiParameters([{ type: "uint256" }], [value]);
  return { address, topics, data };
}

test("getKiteWalletBalances formats native KITE and 18-decimal pieUSD balances", async () => {
  const report = await getKiteWalletBalances(PAYER, KITE_TESTNET, {
    client: {
      getBlockNumber: async () => 22_055_000n,
      getBalance: async () => 2_500_000_000_000_000_000n,
      readContract: async () => 12_345_000_000_000_000_000n,
    },
  });

  assert.equal(report.chainId, 2368);
  assert.equal(report.blockNumber, "22055000");
  assert.equal(report.native.formattedBalance, "2.5");
  assert.equal(report.stablecoin.symbol, "pieUSD");
  assert.equal(report.stablecoin.formattedBalance, "12.345");
});

test("verifyKiteTransactionReceipt ignores spoofed token transfers and verifies canonical pieUSD settlement", async () => {
  const report = await verifyKiteTransactionReceipt(TX_HASH, KITE_TESTNET, {
    expectedPayTo: PAY_TO,
    expectedMinAtomicAmount: "1000000000000000",
    client: {
      getTransactionReceipt: async () => ({
        status: "success",
        blockNumber: 22_055_001n,
        from: PAYER,
        to: KITE_TESTNET.stablecoin.address,
        gasUsed: 45_000n,
        logs: [
          makeTransferLog(SPOOF_TOKEN, PAYER, PAY_TO, 999_000_000_000_000_000n),
          makeTransferLog(
            KITE_TESTNET.stablecoin.address,
            PAYER,
            PAY_TO,
            1_000_000_000_000_000n,
          ),
        ],
      }),
    },
  });

  assert.equal(report.found, true);
  assert.equal(report.settlementMatched, true);
  assert.equal(report.stablecoinTransfers.length, 1);
  assert.equal(report.stablecoinTransfers[0]?.formattedAmount, "0.001");
  assert.equal(
    report.explorerTxUrl,
    `https://testnet.kitescan.ai/tx/${TX_HASH}`,
  );
  assert.ok(report.notes.some((n) => n.includes("Ignored 1 log(s)")));
});

test("verifyKiteTransactionReceipt handles missing receipt and validation errors cleanly", async () => {
  const missing = await verifyKiteTransactionReceipt(TX_HASH, KITE_TESTNET, {
    client: { getTransactionReceipt: async () => null },
  });
  assert.equal(missing.found, false);
  assert.equal(missing.stablecoinTransfers.length, 0);

  await assert.rejects(
    verifyKiteTransactionReceipt("0x1234", KITE_TESTNET),
    /32-byte hex/,
  );
  await assert.rejects(
    getKiteWalletBalances("not-an-address", KITE_TESTNET),
    /Invalid EVM/,
  );
});

test("verifyKiteStablecoinContract validates chainId, bytecode, symbol, and decimals", async () => {
  const valid = await verifyKiteStablecoinContract(KITE_TESTNET, {
    client: {
      getChainId: async () => 2368,
      getBlockNumber: async () => 22_060_000n,
      getBytecode: async () => "0x60806040",
      readContract: async ({ functionName }) => {
        if (functionName === "symbol") return "pieUSD";
        if (functionName === "decimals") return 18;
        return "pieUSD";
      },
    },
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.chainIdMatched, true);
  assert.equal(valid.symbolMatched, true);
  assert.equal(valid.decimalsMatched, true);
  assert.equal(valid.issues.length, 0);

  const mismatched = await verifyKiteStablecoinContract(KITE_TESTNET, {
    client: {
      getChainId: async () => 1,
      getBlockNumber: async () => 100n,
      getBytecode: async () => "0x60806040",
      readContract: async ({ functionName }) => {
        if (functionName === "symbol") return "FAKE";
        if (functionName === "decimals") return 6;
        return "Fake Token";
      },
    },
  });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.chainIdMatched, false);
  assert.equal(mismatched.symbolMatched, false);
  assert.equal(mismatched.decimalsMatched, false);
  assert.equal(mismatched.issues.length, 3);
});
