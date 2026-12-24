import { isAddress } from "viem";
import { z } from "zod";
import { formatTokenUnits, resolveKiteNetwork } from "../kite/chains.js";
import { assertSafeTargetUrl, type SafeTargetUrlOptions } from "./ssrf.js";

const MAX_HEADER_BYTES = 32 * 1024;
const MAX_JSON_DEPTH = 16;
const MAX_PASSPORT_JSON_BYTES = 64 * 1024;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export const PAYMENT_SIGNATURE_HEADER_NAMES = [
  "PAYMENT-SIGNATURE",
  "X-PAYMENT",
] as const;

export type PaymentSignatureHeaderName =
  (typeof PAYMENT_SIGNATURE_HEADER_NAMES)[number];

const PaymentEnvelopeSchema = z
  .object({
    x402Version: z.number().int().positive(),
    accepted: z
      .object({
        scheme: z.string().min(1),
        network: z.string().min(1),
        amount: z.string().regex(/^[0-9]+$/).optional(),
        maxAmountRequired: z.string().regex(/^[0-9]+$/).optional(),
        asset: z.string().min(1),
        payTo: z.string().min(1),
        maxTimeoutSeconds: z.number().int().positive().optional(),
        extra: z
          .object({
            name: z.string().optional(),
            version: z.string().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough(),
    payload: z
      .object({
        signature: z.string().min(1),
        authorization: z
          .object({
            from: z.string().min(1),
            to: z.string().min(1),
            value: z.string().regex(/^[0-9]+$/),
            validAfter: z.string().regex(/^[0-9]+$/),
            validBefore: z.string().regex(/^[0-9]+$/),
            nonce: z.string().min(1),
          })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

export interface RedactedPaymentEnvelopeSummary {
  readonly headerName: PaymentSignatureHeaderName;
  readonly legacyHeader: boolean;
  readonly x402Version: number;
  readonly scheme: string;
  readonly network: string;
  readonly tokenSymbol?: string;
  readonly asset: string;
  readonly payTo: string;
  readonly from: string;
  readonly to: string;
  readonly atomicAmount: string;
  readonly formattedAmount?: string;
  readonly validAfter: string;
  readonly validBefore: string;
  readonly nonce: string;
  readonly signaturePresent: boolean;
  readonly signatureByteLength: number;
  readonly validForKite: boolean;
  readonly warnings: readonly string[];
}

export interface KpassCommandPreview {
  readonly tool: "kpass";
  readonly argv: readonly string[];
  readonly shellPreview: string;
  readonly note: string;
}

export interface PassportExecutionSummary {
  readonly parsed: true;
  readonly status?: string;
  readonly sessionId?: string;
  readonly network?: string;
  readonly tokenSymbol?: string;
  readonly transaction?: string;
  readonly explorerTxUrl?: string;
  readonly payer?: string;
  readonly payTo?: string;
  readonly asset?: string;
  readonly atomicAmount?: string;
  readonly formattedAmount?: string;
  readonly nonce?: string;
  readonly simulated: boolean;
  readonly warnings: readonly string[];
}

function assertBoundedJsonDepth(value: unknown, maxDepth: number): void {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > maxDepth) {
      throw new Error(`JSON nesting depth exceeds maximum of ${maxDepth}`);
    }
    const { node } = current;
    if (node !== null && typeof node === "object") {
      if (Array.isArray(node)) {
        for (const item of node) {
          stack.push({ node: item, depth: current.depth + 1 });
        }
      } else {
        for (const child of Object.values(node as Record<string, unknown>)) {
          stack.push({ node: child, depth: current.depth + 1 });
        }
      }
    }
  }
}

function parseJsonSafe(rawText: string, label: string, maxBytes: number): unknown {
  const bytes = Buffer.byteLength(rawText, "utf8");
  if (bytes === 0) {
    throw new Error(`${label} is empty`);
  }
  if (bytes > maxBytes) {
    throw new Error(`${label} exceeds maximum size of ${maxBytes} bytes`);
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawText) as unknown;
  } catch {
    // Do not echo raw input values in diagnostics.
    throw new Error(`${label} is not valid JSON`);
  }
  assertBoundedJsonDepth(decoded, MAX_JSON_DEPTH);
  return decoded;
}

/**
 * Decodes and validates a Base64/Base64URL `PAYMENT-SIGNATURE` or legacy
 * `X-PAYMENT` header without echoing raw header bytes or full signatures.
 * Aligned with `gokite-ai/kite-x402-axum` header compatibility and redaction rules.
 */
export function parsePaymentSignatureHeader(
  headerValue: string,
  headerName: PaymentSignatureHeaderName = "PAYMENT-SIGNATURE",
): RedactedPaymentEnvelopeSummary {
  const trimmed = headerValue.trim();
  if (!trimmed) {
    throw new Error(`${headerName} header is empty`);
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_HEADER_BYTES) {
    throw new Error(
      `${headerName} header exceeds maximum size of ${MAX_HEADER_BYTES} bytes`,
    );
  }
  const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  let jsonText: string;
  try {
    jsonText = Buffer.from(normalized, "base64").toString("utf8");
  } catch {
    throw new Error(`${headerName} header is not valid base64`);
  }

  const rawDecoded = parseJsonSafe(
    jsonText,
    `${headerName} decoded payload`,
    MAX_HEADER_BYTES,
  );
  const parsed = PaymentEnvelopeSchema.safeParse(rawDecoded);
  if (!parsed.success) {
    const issuePaths = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "root"}: invalid field`)
      .join("; ");
    throw new Error(`Invalid ${headerName} envelope (${issuePaths})`);
  }

  const { x402Version, accepted, payload } = parsed.data;
  const auth = payload.authorization;
  const warnings: string[] = [];

  if (headerName === "X-PAYMENT") {
    warnings.push(
      "Legacy X-PAYMENT header detected; prefer PAYMENT-SIGNATURE for x402 v2 requests.",
    );
  }
  if (x402Version !== 2) {
    warnings.push(`Unexpected x402Version ${x402Version} (expected 2).`);
  }
  if (accepted.scheme !== "exact") {
    warnings.push(`Unexpected scheme "${accepted.scheme}" (expected "exact").`);
  }

  const acceptedAmount = accepted.amount ?? accepted.maxAmountRequired;
  if (!acceptedAmount || BigInt(acceptedAmount) <= 0n) {
    warnings.push("Accepted payment amount is missing or zero.");
  }
  if (acceptedAmount && acceptedAmount !== auth.value) {
    warnings.push("Authorization value does not match accepted amount.");
  }
  if (accepted.payTo.toLowerCase() !== auth.to.toLowerCase()) {
    warnings.push("Authorization recipient does not match accepted payTo.");
  }
  if (!isAddress(auth.from, { strict: false })) {
    warnings.push("Authorization 'from' is not a valid EVM address.");
  }
  if (!isAddress(auth.to, { strict: false })) {
    warnings.push("Authorization 'to' is not a valid EVM address.");
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(auth.nonce)) {
    warnings.push("Authorization nonce is not a 32-byte hex string.");
  }

  const validAfter = BigInt(auth.validAfter);
  const validBefore = BigInt(auth.validBefore);
  if (validBefore <= validAfter) {
    warnings.push("Authorization validBefore must be greater than validAfter.");
  }

  const sigMatch = /^0x([0-9a-fA-F]+)$/.exec(payload.signature);
  const signatureByteLength = sigMatch ? Math.floor(sigMatch[1]!.length / 2) : 0;
  if (!sigMatch || signatureByteLength !== 65) {
    warnings.push("Payload signature is not a 65-byte hex EIP-712 signature.");
  }

  const kiteChain = resolveKiteNetwork(accepted.network);
  if (!kiteChain) {
    warnings.push(`Network "${accepted.network}" is not a recognized Kite chain.`);
  } else {
    if (
      accepted.asset.toLowerCase() !== kiteChain.stablecoin.address.toLowerCase()
    ) {
      warnings.push(
        `Asset contract does not match canonical Kite ${kiteChain.name} ${kiteChain.stablecoin.symbol}.`,
      );
    }
    if (
      accepted.extra?.name &&
      accepted.extra.name !== kiteChain.stablecoin.eip712Name
    ) {
      warnings.push(
        `EIP-712 domain name differs from canonical "${kiteChain.stablecoin.eip712Name}".`,
      );
    }
    if (
      accepted.extra?.version &&
      accepted.extra.version !== kiteChain.stablecoin.eip712Version
    ) {
      warnings.push(
        `EIP-712 domain version differs from canonical "${kiteChain.stablecoin.eip712Version}".`,
      );
    }
  }

  const blockingWarnings = warnings.filter(
    (msg) => !msg.startsWith("Legacy X-PAYMENT header detected"),
  );
  const formattedAmount =
    kiteChain && auth.value
      ? formatTokenUnits(auth.value, kiteChain.stablecoin.decimals)
      : undefined;

  return {
    headerName,
    legacyHeader: headerName === "X-PAYMENT",
    x402Version,
    scheme: accepted.scheme,
    network: accepted.network,
    tokenSymbol: kiteChain?.stablecoin.symbol,
    asset: accepted.asset,
    payTo: accepted.payTo,
    from: auth.from,
    to: auth.to,
    atomicAmount: auth.value,
    formattedAmount,
    validAfter: auth.validAfter,
    validBefore: auth.validBefore,
    nonce: auth.nonce,
    signaturePresent: Boolean(payload.signature),
    signatureByteLength,
    validForKite: blockingWarnings.length === 0 && Boolean(kiteChain),
    warnings,
  };
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Generates a read-only `kpass session execute` command preview matching the
 * Kite Passport CLI format documented in `gokite-ai/kite-x402-axum`
 * (`service/PASSPORT_RELEASE.md`). Never spawns a subprocess or touches keys.
 */
export async function buildKpassSessionCommand(
  params: {
    readonly url: string;
    readonly sessionId: string;
    readonly method?: "GET" | "POST";
  } & SafeTargetUrlOptions,
): Promise<KpassCommandPreview> {
  const safeUrl = await assertSafeTargetUrl(params.url, {
    allowPrivateNetwork: params.allowPrivateNetwork,
    dnsLookup: params.dnsLookup,
  });
  const method = params.method ?? "GET";
  if (method !== "GET" && method !== "POST") {
    throw new Error('kpass method must be "GET" or "POST"');
  }
  const sessionId = params.sessionId.trim();
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error(
      "sessionId must match [A-Za-z0-9._:-]{1,128} with no shell metacharacters",
    );
  }

  const argv = [
    "kpass",
    "session",
    "execute",
    "--method",
    method,
    "--url",
    safeUrl.toString(),
    "--session-id",
    sessionId,
    "--output",
    "json",
    "--no-interactive",
  ] as const;

  return {
    tool: "kpass",
    argv,
    shellPreview: argv.map(shellQuote).join(" "),
    note: "Preview only — kite-x402-mcp does not spawn kpass or hold spending session credentials.",
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pickString(
  objects: readonly Record<string, unknown>[],
  keys: readonly string[],
): string | undefined {
  for (const obj of objects) {
    for (const key of keys) {
      const value = obj[key];
      if (typeof value === "string" && value.trim()) {
        return value.trim();
      }
    }
  }
  return undefined;
}

/**
 * Parses and redacts JSON output emitted by `kpass session execute --output json`
 * for safe reconciliation without echoing secrets, auth headers, or signatures.
 */
export function parsePassportExecutionOutput(
  rawJson: string,
): PassportExecutionSummary {
  const decoded = parseJsonSafe(
    rawJson,
    "Passport execution JSON",
    MAX_PASSPORT_JSON_BYTES,
  );
  const root = asRecord(decoded);
  if (!root) {
    throw new Error("Passport execution JSON must be an object");
  }

  const searchSpace: Record<string, unknown>[] = [root];
  for (const nestedKey of ["result", "data", "payment", "receipt", "settlement", "authorization"]) {
    const nested = asRecord(root[nestedKey]);
    if (nested) searchSpace.push(nested);
  }

  const warnings: string[] = [];
  const status = pickString(searchSpace, ["status", "state"]);
  const sessionId = pickString(searchSpace, ["sessionId", "session_id"]);
  const network = pickString(searchSpace, ["network", "chain"]);
  const transaction = pickString(searchSpace, [
    "transaction",
    "txHash",
    "tx_hash",
    "transactionHash",
  ]);
  const payer = pickString(searchSpace, ["payer", "from", "payerAddress"]);
  const payTo = pickString(searchSpace, ["payTo", "pay_to", "to", "recipient"]);
  const asset = pickString(searchSpace, ["asset", "token", "tokenAddress"]);
  const atomicAmount = pickString(searchSpace, ["amount", "value", "atomicAmount"]);
  const nonce = pickString(searchSpace, ["nonce"]);
  const simulated = searchSpace.some((obj) => obj.simulated === true);

  if (transaction && !/^0x[0-9a-fA-F]{64}$/.test(transaction)) {
    warnings.push("Transaction hash is not a valid 32-byte hex string.");
  }
  if (payer && !isAddress(payer, { strict: false })) {
    warnings.push("Payer address is not a valid EVM address.");
  }
  if (payTo && !isAddress(payTo, { strict: false })) {
    warnings.push("Recipient address is not a valid EVM address.");
  }
  if (atomicAmount && !/^[0-9]+$/.test(atomicAmount)) {
    warnings.push("Atomic amount is not a base-10 integer string.");
  }

  const chain = network ? resolveKiteNetwork(network) : undefined;
  if (network && !chain) {
    warnings.push(`Network "${network}" is not a recognized Kite chain.`);
  }
  if (
    chain &&
    asset &&
    asset.toLowerCase() !== chain.stablecoin.address.toLowerCase()
  ) {
    warnings.push(
      `Asset does not match canonical Kite ${chain.name} ${chain.stablecoin.symbol}.`,
    );
  }

  const explorerTxUrl =
    chain && transaction && /^0x[0-9a-fA-F]{64}$/.test(transaction)
      ? `${chain.explorerUrl}/tx/${transaction}`
      : undefined;
  const formattedAmount =
    chain && atomicAmount && /^[0-9]+$/.test(atomicAmount)
      ? formatTokenUnits(atomicAmount, chain.stablecoin.decimals)
      : undefined;

  return {
    parsed: true,
    ...(status ? { status } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(network ? { network } : {}),
    ...(chain ? { tokenSymbol: chain.stablecoin.symbol } : {}),
    ...(transaction ? { transaction } : {}),
    ...(explorerTxUrl ? { explorerTxUrl } : {}),
    ...(payer ? { payer } : {}),
    ...(payTo ? { payTo } : {}),
    ...(asset ? { asset } : {}),
    ...(atomicAmount ? { atomicAmount } : {}),
    ...(formattedAmount ? { formattedAmount } : {}),
    ...(nonce ? { nonce } : {}),
    simulated,
    warnings,
  };
}
