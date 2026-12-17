export type KiteNetworkName = "mainnet" | "testnet";
export type KiteCaip2Network = "eip155:2366" | "eip155:2368";

export interface KiteChainDescriptor {
  readonly name: KiteNetworkName;
  readonly network: KiteCaip2Network;
  readonly chainId: number;
  readonly rpcUrl: string;
  readonly explorerUrl: string;
  readonly faucetUrl?: string;
  readonly facilitatorUrl: string;
  readonly nativeCurrency: {
    readonly name: string;
    readonly symbol: string;
    readonly decimals: number;
  };
  readonly stablecoin: {
    readonly symbol: "USDC.e" | "pieUSD";
    readonly address: `0x${string}`;
    readonly decimals: number;
    readonly eip712Name: string;
    readonly eip712Version: string;
  };
}

export const DEFAULT_FACILITATOR_URL = "https://facilitator.pieverse.io/v2";

export const KITE_MAINNET: KiteChainDescriptor = Object.freeze({
  name: "mainnet",
  network: "eip155:2366",
  chainId: 2366,
  rpcUrl: "https://rpc.gokite.ai",
  explorerUrl: "https://kitescan.ai",
  facilitatorUrl: DEFAULT_FACILITATOR_URL,
  nativeCurrency: Object.freeze({ name: "Kite", symbol: "KITE", decimals: 18 }),
  stablecoin: Object.freeze({
    symbol: "USDC.e",
    address: "0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e",
    decimals: 6,
    eip712Name: "Bridged USDC (Kite AI)",
    eip712Version: "2",
  }),
});

export const KITE_TESTNET: KiteChainDescriptor = Object.freeze({
  name: "testnet",
  network: "eip155:2368",
  chainId: 2368,
  rpcUrl: "https://rpc-testnet.gokite.ai",
  explorerUrl: "https://testnet.kitescan.ai",
  faucetUrl: "https://faucet.gokite.ai",
  facilitatorUrl: DEFAULT_FACILITATOR_URL,
  nativeCurrency: Object.freeze({ name: "Kite", symbol: "KITE", decimals: 18 }),
  stablecoin: Object.freeze({
    symbol: "pieUSD",
    address: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
    decimals: 18,
    eip712Name: "pieUSD",
    eip712Version: "1",
  }),
});

const LOOKUP: Record<string, KiteChainDescriptor> = {
  mainnet: KITE_MAINNET,
  "2366": KITE_MAINNET,
  "eip155:2366": KITE_MAINNET,
  testnet: KITE_TESTNET,
  "2368": KITE_TESTNET,
  "eip155:2368": KITE_TESTNET,
};

/**
 * Resolves a Kite network by symbolic name, EVM chain ID, or CAIP-2 identifier.
 */
export function resolveKiteNetwork(
  identifier: string | number,
): KiteChainDescriptor | undefined {
  const key = String(identifier).trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(LOOKUP, key)
    ? LOOKUP[key]
    : undefined;
}

/**
 * Parses a positive USD decimal string (up to 6 fractional digits) into atomic units
 * using exact BigInt arithmetic to prevent precision drift on 18-decimal pieUSD.
 */
export function usdToAtomicUnits(
  usdAmount: string,
  decimals: number,
): bigint {
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 77) {
    throw new RangeError(`Invalid token decimals: ${decimals}`);
  }
  const normalized = usdAmount.trim().replace(/^\$/, "");
  if (!/^\d+(?:\.\d{1,6})?$/.test(normalized) || normalized.length > 40) {
    throw new Error(
      `Invalid USD amount "${usdAmount}": expected a positive decimal with up to 6 fractional digits`,
    );
  }
  const [whole = "0", fraction = ""] = normalized.split(".");
  if (fraction.length > decimals) {
    throw new Error(
      `Amount "${usdAmount}" exceeds token decimal precision (${decimals})`,
    );
  }
  const units = BigInt(whole + fraction.padEnd(decimals, "0"));
  if (units <= 0n) {
    throw new Error(`USD amount "${usdAmount}" must be greater than zero`);
  }
  if (units >= 1n << 256n) {
    throw new Error(`USD amount "${usdAmount}" exceeds uint256 capacity`);
  }
  return units;
}

/**
 * Formats an integer atomic amount into a human-readable decimal string without
 * losing precision across large integers.
 */
export function formatTokenUnits(
  atomicUnits: bigint | string,
  decimals: number,
): string {
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 77) {
    throw new RangeError(`Invalid token decimals: ${decimals}`);
  }
  const value =
    typeof atomicUnits === "bigint" ? atomicUnits : BigInt(atomicUnits);
  if (value < 0n) {
    throw new RangeError("Atomic token amount must be non-negative");
  }
  if (decimals === 0) return value.toString();

  const base = 10n ** BigInt(decimals);
  const whole = value / base;
  const fraction = (value % base).toString().padStart(decimals, "0");
  const trimmed = fraction.replace(/0+$/, "");
  return trimmed.length > 0 ? `${whole}.${trimmed}` : whole.toString();
}
