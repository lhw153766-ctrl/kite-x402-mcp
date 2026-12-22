import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import {
  KITE_MAINNET,
  KITE_TESTNET,
  formatTokenUnits,
  resolveKiteNetwork,
} from "../kite/chains.js";

export const LEDGER_ENTRY_KINDS = [
  "quote_checked",
  "dry_run",
  "payment_committed",
  "payment_released",
  "policy_blocked",
] as const;

export type LedgerEntryKind = (typeof LEDGER_ENTRY_KINDS)[number];

export const LedgerEntrySchema = z
  .object({
    id: z.string().min(1),
    timestamp: z.string().min(1),
    kind: z.enum(LEDGER_ENTRY_KINDS),
    network: z.enum(["eip155:2368", "eip155:2366"]),
    tokenSymbol: z.enum(["pieUSD", "USDC.e"]),
    payTo: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    atomicAmount: z.string().regex(/^[0-9]+$/),
    formattedAmount: z.string().min(1),
    targetUrl: z.string().optional(),
    txHash: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/)
      .optional(),
    explorerTxUrl: z.string().optional(),
    simulated: z.boolean(),
    httpStatus: z.number().int().min(100).max(599).optional(),
    reasons: z.array(z.string()).optional(),
  })
  .strict();

export type LedgerEntry = z.infer<typeof LedgerEntrySchema>;

export interface LedgerEntryInput {
  readonly kind: LedgerEntryKind;
  readonly network: "eip155:2368" | "eip155:2366";
  readonly tokenSymbol: "pieUSD" | "USDC.e";
  readonly payTo: string;
  readonly atomicAmount: string;
  readonly formattedAmount: string;
  readonly targetUrl?: string;
  readonly txHash?: string;
  readonly explorerTxUrl?: string;
  readonly simulated?: boolean;
  readonly httpStatus?: number;
  readonly reasons?: readonly string[];
  readonly timestamp?: string;
}

export interface LedgerQueryOptions {
  readonly limit?: number;
  readonly network?: string;
  readonly kind?: LedgerEntryKind;
  readonly includeSimulated?: boolean;
}

export interface LedgerSummary {
  readonly configured: boolean;
  readonly path?: string;
  readonly totalEntries: number;
  readonly skippedLines: number;
  readonly countsByKind: Readonly<Record<LedgerEntryKind, number>>;
  readonly committedByNetwork: {
    readonly "eip155:2368": { readonly symbol: "pieUSD"; readonly amount: string };
    readonly "eip155:2366": { readonly symbol: "USDC.e"; readonly amount: string };
  };
  readonly totalCommittedUsd: string;
  readonly entries: readonly LedgerEntry[];
}

/**
 * Strips credentials, query strings, and fragments from URLs before persisting
 * them in audit records so API keys passed as query params cannot leak.
 */
export function sanitizeAuditUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (!["http:", "https:"].includes(parsed.protocol)) return undefined;
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/**
 * Append-only JSONL spend audit ledger enforcing a strict non-secret schema.
 * Never stores signatures, private keys, cookies, or authorization headers.
 */
export class SpendAuditLedger {
  constructor(public readonly filePath: string) {
    if (!filePath.trim()) {
      throw new Error("Ledger file path must not be empty");
    }
  }

  public append(input: LedgerEntryInput): LedgerEntry {
    const entry = LedgerEntrySchema.parse({
      id: randomUUID(),
      timestamp: input.timestamp ?? new Date().toISOString(),
      kind: input.kind,
      network: input.network,
      tokenSymbol: input.tokenSymbol,
      payTo: input.payTo,
      atomicAmount: input.atomicAmount,
      formattedAmount: input.formattedAmount,
      targetUrl: sanitizeAuditUrl(input.targetUrl),
      txHash: input.txHash,
      explorerTxUrl: sanitizeAuditUrl(input.explorerTxUrl),
      simulated: input.simulated ?? false,
      httpStatus: input.httpStatus,
      reasons: input.reasons ? [...input.reasons] : undefined,
    });

    const dir = dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    return entry;
  }

  public readEntries(options: LedgerQueryOptions = {}): {
    entries: LedgerEntry[];
    skippedLines: number;
  } {
    if (!existsSync(this.filePath)) {
      return { entries: [], skippedLines: 0 };
    }

    const targetNetwork = options.network
      ? resolveKiteNetwork(options.network)?.network
      : undefined;
    if (options.network && !targetNetwork) {
      throw new Error(
        `Unsupported network filter "${options.network}" (expected testnet, mainnet, 2368, 2366, eip155:2368, or eip155:2366)`,
      );
    }

    const content = readFileSync(this.filePath, "utf8");
    const lines = content.split(/\r?\n/);
    const entries: LedgerEntry[] = [];
    let skippedLines = 0;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(line);
      } catch {
        skippedLines++;
        continue;
      }
      const checked = LedgerEntrySchema.safeParse(parsedJson);
      if (!checked.success) {
        skippedLines++;
        continue;
      }
      const entry = checked.data;
      if (targetNetwork && entry.network !== targetNetwork) continue;
      if (options.kind && entry.kind !== options.kind) continue;
      if (options.includeSimulated === false && entry.simulated) continue;
      entries.push(entry);
    }

    return { entries, skippedLines };
  }

  public summarize(options: LedgerQueryOptions = {}): LedgerSummary {
    const { entries, skippedLines } = this.readEntries(options);
    const countsByKind: Record<LedgerEntryKind, number> = {
      quote_checked: 0,
      dry_run: 0,
      payment_committed: 0,
      payment_released: 0,
      policy_blocked: 0,
    };

    let testnetUnits = 0n;
    let mainnetUnits = 0n;

    for (const entry of entries) {
      countsByKind[entry.kind]++;
      if (entry.kind === "payment_committed") {
        const atomic = BigInt(entry.atomicAmount);
        if (entry.network === KITE_TESTNET.network) {
          testnetUnits += atomic;
        } else if (entry.network === KITE_MAINNET.network) {
          mainnetUnits += atomic;
        }
      }
    }

    const mainnetScaledTo18 =
      mainnetUnits * 10n ** BigInt(18 - KITE_MAINNET.stablecoin.decimals);
    const total18 = testnetUnits + mainnetScaledTo18;
    const limit = options.limit ?? 50;
    const sliceStart = Math.max(0, entries.length - Math.max(0, limit));

    return {
      configured: true,
      path: this.filePath,
      totalEntries: entries.length,
      skippedLines,
      countsByKind,
      committedByNetwork: {
        "eip155:2368": {
          symbol: "pieUSD",
          amount: formatTokenUnits(testnetUnits, KITE_TESTNET.stablecoin.decimals),
        },
        "eip155:2366": {
          symbol: "USDC.e",
          amount: formatTokenUnits(mainnetUnits, KITE_MAINNET.stablecoin.decimals),
        },
      },
      totalCommittedUsd: formatTokenUnits(total18, 18),
      entries: entries.slice(sliceStart),
    };
  }
}

export function emptyLedgerSummary(): LedgerSummary {
  return {
    configured: false,
    totalEntries: 0,
    skippedLines: 0,
    countsByKind: {
      quote_checked: 0,
      dry_run: 0,
      payment_committed: 0,
      payment_released: 0,
      policy_blocked: 0,
    },
    committedByNetwork: {
      "eip155:2368": { symbol: "pieUSD", amount: "0" },
      "eip155:2366": { symbol: "USDC.e", amount: "0" },
    },
    totalCommittedUsd: "0",
    entries: [],
  };
}
