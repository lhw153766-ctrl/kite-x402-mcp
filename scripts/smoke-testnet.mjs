import {
  checkKiteNetworkStatus,
  getKiteWalletBalances,
  loadConfig,
  resolveKiteNetwork,
  verifyKiteStablecoinContract,
} from "../dist/index.js";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

function getFlagValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  const val = args[idx + 1];
  if (!val || val.startsWith("--")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

async function main() {
  const args = process.argv.slice(2);
  const networkArg = getFlagValue(args, "--network") ?? "testnet";
  const requireFacilitator = args.includes("--require-facilitator");
  const chain = resolveKiteNetwork(networkArg);
  if (!chain) {
    throw new Error(`Unsupported --network "${networkArg}" (expected testnet or mainnet)`);
  }

  const config = loadConfig({
    KITE_NETWORK: chain.name,
    KITE_ALLOWED_NETWORKS: chain.name,
  });

  const [contract, balance, networkStatus] = await Promise.all([
    verifyKiteStablecoinContract(chain, {
      rpcUrl: config.rpcUrl,
      timeoutMs: config.httpTimeoutMs,
    }),
    getKiteWalletBalances(ZERO_ADDRESS, chain, {
      rpcUrl: config.rpcUrl,
      timeoutMs: config.httpTimeoutMs,
    }),
    checkKiteNetworkStatus(config),
  ]);

  const warnings = [];
  if (!networkStatus.facilitatorReachable) {
    warnings.push(
      `Facilitator unreachable (${networkStatus.facilitatorError ?? "unknown error"}); pass --require-facilitator to make this fail.`,
    );
  } else if (!networkStatus.networkSupportedByFacilitator) {
    warnings.push(
      `Facilitator reachable but did not advertise x402 v2 exact support for ${chain.network}.`,
    );
  }

  const ok =
    contract.ok &&
    networkStatus.rpcReachable &&
    (!requireFacilitator ||
      (networkStatus.facilitatorReachable &&
        networkStatus.networkSupportedByFacilitator));

  console.log(
    JSON.stringify(
      {
        ok,
        mode: "read-only-live-check",
        signedTransactions: false,
        network: chain.network,
        chainId: chain.chainId,
        contract,
        zeroAddressBalance: {
          blockNumber: balance.blockNumber,
          nativeKite: balance.native.formattedBalance,
          stablecoinSymbol: balance.stablecoin.symbol,
          stablecoinBalance: balance.stablecoin.formattedBalance,
        },
        facilitator: {
          url: networkStatus.facilitatorUrl,
          reachable: networkStatus.facilitatorReachable,
          networkSupported: networkStatus.networkSupportedByFacilitator,
          ...(networkStatus.facilitatorError
            ? { error: networkStatus.facilitatorError }
            : {}),
        },
        warnings,
      },
      null,
      2,
    ),
  );

  if (!ok) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  process.exitCode = 1;
});
