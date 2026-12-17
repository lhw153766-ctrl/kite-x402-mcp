import { isAddress } from "viem";
import { z } from "zod";
import {
  formatTokenUnits,
  resolveKiteNetwork,
  type KiteChainDescriptor,
} from "../kite/chains.js";

const MAX_HEADER_BYTES = 32 * 1024;

const RawPaymentAcceptSchema = z
  .object({
    scheme: z.string().min(1),
    network: z.string().min(1),
    asset: z.string().min(1),
    payTo: z.string().min(1),
    amount: z.string().regex(/^[0-9]+$/).optional(),
    maxAmountRequired: z.string().regex(/^[0-9]+$/).optional(),
    maxTimeoutSeconds: z.number().int().positive().optional(),
    resource: z.string().optional(),
    description: z.string().optional(),
    mimeType: z.string().optional(),
    extra: z
      .object({
        name: z.string().optional(),
        version: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const RawChallengeEnvelopeSchema = z
  .object({
    x402Version: z.number().int().positive(),
    error: z.string().optional(),
    resource: z
      .object({
        url: z.string().optional(),
        description: z.string().optional(),
        mimeType: z.string().optional(),
      })
      .passthrough()
      .optional(),
    accepts: z.array(RawPaymentAcceptSchema).min(1),
  })
  .passthrough();

export interface NormalizedPaymentOption {
  readonly index: number;
  readonly scheme: string;
  readonly network: string;
  readonly kiteChain?: KiteChainDescriptor;
  readonly asset: string;
  readonly payTo: string;
  readonly atomicAmount: string;
  readonly formattedAmount?: string;
  readonly tokenSymbol?: string;
  readonly maxTimeoutSeconds?: number;
  readonly eip712Name?: string;
  readonly eip712Version?: string;
  readonly warnings: readonly string[];
  readonly validForKite: boolean;
}

export interface ParsedX402Challenge {
  readonly x402Version: number;
  readonly error?: string;
  readonly resourceUrl?: string;
  readonly description?: string;
  readonly options: readonly NormalizedPaymentOption[];
}

export interface PaymentReceiptInfo {
  readonly success?: boolean;
  readonly transaction?: string;
  readonly network?: string;
  readonly payer?: string;
  readonly explorerTxUrl?: string;
  readonly raw: Record<string, unknown>;
}

function decodeBase64Json(
  encodedHeader: string,
  headerName: string,
): unknown {
  const trimmed = encodedHeader.trim();
  if (!trimmed) {
    throw new Error(`${headerName} header is empty`);
  }
  const byteLength = Buffer.byteLength(trimmed, "utf8");
  if (byteLength > MAX_HEADER_BYTES) {
    throw new Error(
      `${headerName} header exceeds maximum size of ${MAX_HEADER_BYTES} bytes`,
    );
  }
  let text: string;
  try {
    // Accept both standard base64 and base64url payloads safely.
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    text = Buffer.from(normalized, "base64").toString("utf8");
  } catch {
    throw new Error(`${headerName} is not valid base64`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${headerName} decoded payload is not valid JSON`);
  }
}

/**
 * Decodes and validates an x402 `PAYMENT-REQUIRED` header (Base64-encoded JSON)
 * against Kite network and EIP-3009 token invariants.
 */
export function parsePaymentRequiredHeader(
  headerValue: string,
): ParsedX402Challenge {
  const decoded = decodeBase64Json(headerValue, "PAYMENT-REQUIRED");
  const parsed = RawChallengeEnvelopeSchema.safeParse(decoded);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid PAYMENT-REQUIRED envelope: ${details}`);
  }

  const envelope = parsed.data;
  const options: NormalizedPaymentOption[] = envelope.accepts.map(
    (entry, index) => {
      const warnings: string[] = [];
      const atomicAmount = entry.amount ?? entry.maxAmountRequired;
      if (!atomicAmount || BigInt(atomicAmount) <= 0n) {
        warnings.push("Missing or zero atomic payment amount");
      }
      if (!isAddress(entry.payTo, { strict: false })) {
        warnings.push(`Invalid payTo address "${entry.payTo}"`);
      }
      if (!isAddress(entry.asset, { strict: false })) {
        warnings.push(`Invalid asset contract address "${entry.asset}"`);
      }
      if (entry.scheme !== "exact") {
        warnings.push(`Unexpected scheme "${entry.scheme}" (expected "exact")`);
      }

      const kiteChain = resolveKiteNetwork(entry.network);
      if (!kiteChain) {
        warnings.push(`Network "${entry.network}" is not a recognized Kite chain`);
      } else {
        if (
          entry.asset.toLowerCase() !==
          kiteChain.stablecoin.address.toLowerCase()
        ) {
          warnings.push(
            `Asset "${entry.asset}" does not match Kite ${kiteChain.name} canonical ${kiteChain.stablecoin.symbol} (${kiteChain.stablecoin.address})`,
          );
        }
        if (
          entry.extra?.name &&
          entry.extra.name !== kiteChain.stablecoin.eip712Name
        ) {
          warnings.push(
            `EIP-712 domain name "${entry.extra.name}" differs from canonical "${kiteChain.stablecoin.eip712Name}"`,
          );
        }
        if (
          entry.extra?.version &&
          entry.extra.version !== kiteChain.stablecoin.eip712Version
        ) {
          warnings.push(
            `EIP-712 domain version "${entry.extra.version}" differs from canonical "${kiteChain.stablecoin.eip712Version}"`,
          );
        }
      }

      const formattedAmount =
        kiteChain && atomicAmount
          ? formatTokenUnits(atomicAmount, kiteChain.stablecoin.decimals)
          : undefined;

      return {
        index,
        scheme: entry.scheme,
        network: entry.network,
        kiteChain,
        asset: entry.asset,
        payTo: entry.payTo,
        atomicAmount: atomicAmount ?? "0",
        formattedAmount,
        tokenSymbol: kiteChain?.stablecoin.symbol,
        maxTimeoutSeconds: entry.maxTimeoutSeconds,
        eip712Name: entry.extra?.name,
        eip712Version: entry.extra?.version,
        warnings,
        validForKite:
          warnings.length === 0 &&
          envelope.x402Version === 2 &&
          Boolean(kiteChain),
      };
    },
  );

  return {
    x402Version: envelope.x402Version,
    error: envelope.error,
    resourceUrl: envelope.resource?.url,
    description: envelope.resource?.description,
    options,
  };
}

/**
 * Decodes an x402 `PAYMENT-RESPONSE` header and attaches a KiteScan transaction URL
 * when the settled network matches Kite Testnet or Mainnet.
 */
export function parsePaymentResponseHeader(
  headerValue: string,
): PaymentReceiptInfo {
  const decoded = decodeBase64Json(headerValue, "PAYMENT-RESPONSE");
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    throw new Error("PAYMENT-RESPONSE payload must be a JSON object");
  }
  const raw = decoded as Record<string, unknown>;
  const transaction =
    typeof raw.transaction === "string" ? raw.transaction : undefined;
  const network = typeof raw.network === "string" ? raw.network : undefined;
  const chain = network ? resolveKiteNetwork(network) : undefined;
  const explorerTxUrl =
    chain && transaction && /^0x[0-9a-fA-F]{64}$/.test(transaction)
      ? `${chain.explorerUrl}/tx/${transaction}`
      : undefined;

  return {
    success: typeof raw.success === "boolean" ? raw.success : undefined,
    transaction,
    network,
    payer: typeof raw.payer === "string" ? raw.payer : undefined,
    explorerTxUrl,
    raw,
  };
}
