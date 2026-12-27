import {
  createPublicClient,
  defineChain,
  http,
  isAddress,
  parseAbi,
  parseEventLogs,
  type Hex,
} from "viem";
import {
  formatTokenUnits,
  type KiteChainDescriptor,
} from "./chains.js";

export const KITE_ERC20_READ_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function name() view returns (string)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export interface KiteContractReaderClient {
  getChainId: () => Promise<number>;
  getBlockNumber: () => Promise<bigint>;
  getBytecode: (args: { address: `0x${string}` }) => Promise<Hex | undefined>;
  readContract: (args: {
    address: `0x${string}`;
    abi: typeof KITE_ERC20_READ_ABI;
    functionName: "symbol" | "decimals" | "name";
  }) => Promise<string | number>;
}

export interface StablecoinContractIntegrityReport {
  readonly ok: boolean;
  readonly network: string;
  readonly expectedChainId: number;
  readonly actualChainId: number;
  readonly chainIdMatched: boolean;
  readonly blockNumber: string;
  readonly tokenAddress: `0x${string}`;
  readonly bytecodePresent: boolean;
  readonly symbol?: string;
  readonly expectedSymbol: string;
  readonly symbolMatched: boolean;
  readonly decimals?: number;
  readonly expectedDecimals: number;
  readonly decimalsMatched: boolean;
  readonly name?: string;
  readonly issues: readonly string[];
}

export interface KiteBalanceReaderClient {
  getBlockNumber: () => Promise<bigint>;
  getBalance: (args: { address: `0x${string}` }) => Promise<bigint>;
  readContract: (args: {
    address: `0x${string}`;
    abi: typeof KITE_ERC20_READ_ABI;
    functionName: "balanceOf";
    args: readonly [`0x${string}`];
  }) => Promise<bigint>;
}

export interface KiteReceiptReaderClient {
  getTransactionReceipt: (args: { hash: Hex }) => Promise<{
    status: "success" | "reverted";
    blockNumber: bigint;
    from: `0x${string}`;
    to: `0x${string}` | null;
    gasUsed: bigint;
    logs: ReadonlyArray<{
      address: `0x${string}`;
      data: Hex;
      topics: [] | [Hex, ...Hex[]];
    }>;
  } | null>;
}

export interface WalletBalancesReport {
  readonly network: string;
  readonly chainId: number;
  readonly address: `0x${string}`;
  readonly blockNumber: string;
  readonly native: {
    readonly symbol: string;
    readonly decimals: number;
    readonly atomicBalance: string;
    readonly formattedBalance: string;
  };
  readonly stablecoin: {
    readonly symbol: string;
    readonly address: `0x${string}`;
    readonly decimals: number;
    readonly atomicBalance: string;
    readonly formattedBalance: string;
  };
}

export interface StablecoinTransferEvent {
  readonly tokenAddress: `0x${string}`;
  readonly symbol: string;
  readonly from: `0x${string}`;
  readonly to: `0x${string}`;
  readonly atomicAmount: string;
  readonly formattedAmount: string;
}

export interface ReceiptVerificationReport {
  readonly found: boolean;
  readonly network: string;
  readonly chainId: number;
  readonly txHash: Hex;
  readonly explorerTxUrl: string;
  readonly status?: "success" | "reverted";
  readonly blockNumber?: string;
  readonly from?: `0x${string}`;
  readonly to?: `0x${string}` | null;
  readonly gasUsed?: string;
  readonly stablecoinTransfers: readonly StablecoinTransferEvent[];
  readonly settlementMatched?: boolean;
  readonly notes: readonly string[];
}

export function createKitePublicClient(
  chain: KiteChainDescriptor,
  rpcUrlOverride?: string,
  timeoutMs = 8000,
): KiteBalanceReaderClient & KiteReceiptReaderClient & KiteContractReaderClient {
  const rpcUrl = rpcUrlOverride ?? chain.rpcUrl;
  const parsed = new URL(rpcUrl);
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error("RPC URL must be an HTTP(S) URL without embedded credentials");
  }
  const viemChain = defineChain({
    id: chain.chainId,
    name: `Kite ${chain.name}`,
    nativeCurrency: chain.nativeCurrency,
    rpcUrls: { default: { http: [rpcUrl] } },
    blockExplorers: { default: { name: "KiteScan", url: chain.explorerUrl } },
  });
  return createPublicClient({
    chain: viemChain,
    transport: http(rpcUrl, { timeout: timeoutMs }),
  }) as unknown as KiteBalanceReaderClient &
    KiteReceiptReaderClient &
    KiteContractReaderClient;
}

/**
 * Verifies read-only that the connected RPC matches the expected Kite chain ID
 * and that the canonical stablecoin contract (pieUSD / USDC.e) has deployed
 * bytecode, symbol, and decimal precision matching constants.
 */
export async function verifyKiteStablecoinContract(
  chain: KiteChainDescriptor,
  options: {
    readonly rpcUrl?: string;
    readonly timeoutMs?: number;
    readonly client?: KiteContractReaderClient;
  } = {},
): Promise<StablecoinContractIntegrityReport> {
  const client =
    options.client ??
    createKitePublicClient(chain, options.rpcUrl, options.timeoutMs);

  const [actualChainId, blockNumber, bytecode] = await Promise.all([
    client.getChainId(),
    client.getBlockNumber(),
    client.getBytecode({ address: chain.stablecoin.address }),
  ]);

  const issues: string[] = [];
  const chainIdMatched = actualChainId === chain.chainId;
  if (!chainIdMatched) {
    issues.push(
      `RPC chainId ${actualChainId} does not match expected Kite ${chain.name} chainId ${chain.chainId}`,
    );
  }

  const bytecodePresent = Boolean(bytecode && bytecode !== "0x");
  if (!bytecodePresent) {
    issues.push(
      `No contract bytecode found at canonical ${chain.stablecoin.symbol} address ${chain.stablecoin.address}`,
    );
    return {
      ok: false,
      network: chain.network,
      expectedChainId: chain.chainId,
      actualChainId,
      chainIdMatched,
      blockNumber: blockNumber.toString(),
      tokenAddress: chain.stablecoin.address,
      bytecodePresent,
      expectedSymbol: chain.stablecoin.symbol,
      symbolMatched: false,
      expectedDecimals: chain.stablecoin.decimals,
      decimalsMatched: false,
      issues,
    };
  }

  const [rawSymbol, rawDecimals, rawName] = await Promise.all([
    client.readContract({
      address: chain.stablecoin.address,
      abi: KITE_ERC20_READ_ABI,
      functionName: "symbol",
    }),
    client.readContract({
      address: chain.stablecoin.address,
      abi: KITE_ERC20_READ_ABI,
      functionName: "decimals",
    }),
    client.readContract({
      address: chain.stablecoin.address,
      abi: KITE_ERC20_READ_ABI,
      functionName: "name",
    }),
  ]);
  const symbol = String(rawSymbol);
  const decimals = Number(rawDecimals);
  const name = String(rawName);

  const symbolMatched = symbol === chain.stablecoin.symbol;
  if (!symbolMatched) {
    issues.push(
      `Stablecoin symbol "${symbol}" does not match expected "${chain.stablecoin.symbol}"`,
    );
  }
  const decimalsMatched = decimals === chain.stablecoin.decimals;
  if (!decimalsMatched) {
    issues.push(
      `Stablecoin decimals ${decimals} does not match expected ${chain.stablecoin.decimals}`,
    );
  }

  return {
    ok: issues.length === 0,
    network: chain.network,
    expectedChainId: chain.chainId,
    actualChainId,
    chainIdMatched,
    blockNumber: blockNumber.toString(),
    tokenAddress: chain.stablecoin.address,
    bytecodePresent,
    symbol,
    expectedSymbol: chain.stablecoin.symbol,
    symbolMatched,
    decimals,
    expectedDecimals: chain.stablecoin.decimals,
    decimalsMatched,
    name,
    issues,
  };
}

/**
 * Reads native KITE gas balance and canonical x402 stablecoin balance
 * (pieUSD on Testnet / USDC.e on Mainnet) without requiring private keys.
 */
export async function getKiteWalletBalances(
  address: string,
  chain: KiteChainDescriptor,
  options: {
    readonly rpcUrl?: string;
    readonly timeoutMs?: number;
    readonly client?: KiteBalanceReaderClient;
  } = {},
): Promise<WalletBalancesReport> {
  if (!isAddress(address, { strict: false })) {
    throw new Error(`Invalid EVM wallet address "${address}"`);
  }
  const normalizedAddress = address as `0x${string}`;
  const client =
    options.client ??
    createKitePublicClient(chain, options.rpcUrl, options.timeoutMs);

  const [blockNumber, nativeBalance, rawTokenBalance] = await Promise.all([
    client.getBlockNumber(),
    client.getBalance({ address: normalizedAddress }),
    client.readContract({
      address: chain.stablecoin.address,
      abi: KITE_ERC20_READ_ABI,
      functionName: "balanceOf",
      args: [normalizedAddress],
    }),
  ]);
  const tokenBalance = rawTokenBalance as bigint;

  return {
    network: chain.network,
    chainId: chain.chainId,
    address: normalizedAddress,
    blockNumber: blockNumber.toString(),
    native: {
      symbol: chain.nativeCurrency.symbol,
      decimals: chain.nativeCurrency.decimals,
      atomicBalance: nativeBalance.toString(),
      formattedBalance: formatTokenUnits(
        nativeBalance,
        chain.nativeCurrency.decimals,
      ),
    },
    stablecoin: {
      symbol: chain.stablecoin.symbol,
      address: chain.stablecoin.address,
      decimals: chain.stablecoin.decimals,
      atomicBalance: tokenBalance.toString(),
      formattedBalance: formatTokenUnits(
        tokenBalance,
        chain.stablecoin.decimals,
      ),
    },
  };
}

/**
 * Fetches a Kite transaction receipt and extracts ERC-20 Transfer events strictly
 * from the canonical network stablecoin contract to guard against spoofed tokens.
 */
export async function verifyKiteTransactionReceipt(
  txHash: string,
  chain: KiteChainDescriptor,
  options: {
    readonly expectedPayTo?: string;
    readonly expectedMinAtomicAmount?: string;
    readonly rpcUrl?: string;
    readonly timeoutMs?: number;
    readonly client?: KiteReceiptReaderClient;
  } = {},
): Promise<ReceiptVerificationReport> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new Error("Transaction hash must be a 32-byte hex string (0x + 64 hex chars)");
  }
  if (
    options.expectedPayTo !== undefined &&
    !isAddress(options.expectedPayTo, { strict: false })
  ) {
    throw new Error(`Invalid expectedPayTo address "${options.expectedPayTo}"`);
  }
  if (
    options.expectedMinAtomicAmount !== undefined &&
    !/^[0-9]+$/.test(options.expectedMinAtomicAmount)
  ) {
    throw new Error("expectedMinAtomicAmount must be a non-negative integer string");
  }

  const hash = txHash as Hex;
  const explorerTxUrl = `${chain.explorerUrl}/tx/${hash}`;
  const client =
    options.client ??
    createKitePublicClient(chain, options.rpcUrl, options.timeoutMs);

  let receipt: Awaited<ReturnType<KiteReceiptReaderClient["getTransactionReceipt"]>>;
  try {
    receipt = await client.getTransactionReceipt({ hash });
  } catch (err) {
    if (err instanceof Error && err.name === "TransactionReceiptNotFoundError") {
      return {
        found: false,
        network: chain.network,
        chainId: chain.chainId,
        txHash: hash,
        explorerTxUrl,
        stablecoinTransfers: [],
        notes: ["Transaction receipt not found on chain (pending or unknown hash)."],
      };
    }
    throw err;
  }

  if (!receipt) {
    return {
      found: false,
      network: chain.network,
      chainId: chain.chainId,
      txHash: hash,
      explorerTxUrl,
      stablecoinTransfers: [],
      notes: ["Transaction receipt not found on chain (pending or unknown hash)."],
    };
  }

  const canonicalToken = chain.stablecoin.address.toLowerCase();
  const canonicalLogs = receipt.logs.filter(
    (log) => log.address.toLowerCase() === canonicalToken,
  );
  const parsed = parseEventLogs({
    abi: KITE_ERC20_READ_ABI,
    eventName: "Transfer",
    logs: canonicalLogs as Parameters<typeof parseEventLogs>[0]["logs"],
    strict: false,
  });

  const stablecoinTransfers: StablecoinTransferEvent[] = [];
  for (const ev of parsed) {
    const args = ev.args as { from?: `0x${string}`; to?: `0x${string}`; value?: bigint };
    if (!args.from || !args.to || args.value === undefined) continue;
    stablecoinTransfers.push({
      tokenAddress: chain.stablecoin.address,
      symbol: chain.stablecoin.symbol,
      from: args.from,
      to: args.to,
      atomicAmount: args.value.toString(),
      formattedAmount: formatTokenUnits(args.value, chain.stablecoin.decimals),
    });
  }

  const notes: string[] = [];
  if (receipt.status === "reverted") {
    notes.push("Transaction reverted on chain.");
  }
  if (canonicalLogs.length < receipt.logs.length) {
    notes.push(
      `Ignored ${receipt.logs.length - canonicalLogs.length} log(s) not emitted by canonical ${chain.stablecoin.symbol}.`,
    );
  }

  let settlementMatched: boolean | undefined;
  if (
    options.expectedPayTo !== undefined ||
    options.expectedMinAtomicAmount !== undefined
  ) {
    const targetPayTo = options.expectedPayTo?.toLowerCase();
    const minAmount =
      options.expectedMinAtomicAmount !== undefined
        ? BigInt(options.expectedMinAtomicAmount)
        : 0n;
    settlementMatched =
      receipt.status === "success" &&
      stablecoinTransfers.some(
        (tr) =>
          (!targetPayTo || tr.to.toLowerCase() === targetPayTo) &&
          BigInt(tr.atomicAmount) >= minAmount,
      );
    if (!settlementMatched) {
      notes.push("No matching canonical stablecoin transfer met the expected recipient/amount.");
    }
  }

  return {
    found: true,
    network: chain.network,
    chainId: chain.chainId,
    txHash: hash,
    explorerTxUrl,
    status: receipt.status,
    blockNumber: receipt.blockNumber.toString(),
    from: receipt.from,
    to: receipt.to,
    gasUsed: receipt.gasUsed.toString(),
    stablecoinTransfers,
    ...(settlementMatched !== undefined ? { settlementMatched } : {}),
    notes,
  };
}
