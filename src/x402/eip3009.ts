import { randomBytes } from "node:crypto";
import {
  isAddress,
  verifyTypedData,
  zeroAddress,
  type Hex,
} from "viem";
import type { SessionBudgetGuard, PolicyEvaluationResult } from "../policy/budget.js";
import type { NormalizedPaymentOption } from "./challenge.js";

export const EIP3009_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

export interface Eip3009Domain {
  readonly name: string;
  readonly version: string;
  readonly chainId: number;
  readonly verifyingContract: `0x${string}`;
}

export interface Eip3009Message {
  readonly from: `0x${string}`;
  readonly to: `0x${string}`;
  readonly value: bigint;
  readonly validAfter: bigint;
  readonly validBefore: bigint;
  readonly nonce: Hex;
}

export interface Eip3009TypedData {
  readonly domain: Eip3009Domain;
  readonly types: typeof EIP3009_TYPES;
  readonly primaryType: "TransferWithAuthorization";
  readonly message: Eip3009Message;
}

export interface BuildAuthorizationOptions {
  readonly nowSeconds?: number;
  readonly ttlSeconds?: number;
  readonly clockSkewSeconds?: number;
  readonly nonce?: Hex;
}

export interface Eip3009Signer {
  readonly address: `0x${string}`;
  signTypedData: (args: {
    domain: Eip3009Domain;
    types: typeof EIP3009_TYPES;
    primaryType: "TransferWithAuthorization";
    message: Eip3009Message;
  }) => Promise<Hex>;
}

export interface PaymentSignatureEnvelope {
  readonly x402Version: 2;
  readonly accepted: {
    readonly scheme: string;
    readonly network: string;
    readonly amount: string;
    readonly asset: string;
    readonly payTo: string;
    readonly maxTimeoutSeconds?: number;
    readonly extra: {
      readonly name: string;
      readonly version: string;
    };
  };
  readonly payload: {
    readonly signature: Hex;
    readonly authorization: {
      readonly from: `0x${string}`;
      readonly to: `0x${string}`;
      readonly value: string;
      readonly validAfter: string;
      readonly validBefore: string;
      readonly nonce: Hex;
    };
  };
}

export interface SignAuthorizationResult {
  readonly allowed: boolean;
  readonly dryRun: boolean;
  readonly signed: boolean;
  readonly policy: PolicyEvaluationResult;
  readonly typedData?: Eip3009TypedData;
  readonly preview?: ReturnType<typeof serializeTypedDataPreview>;
  readonly headerBase64?: string;
  readonly envelope?: PaymentSignatureEnvelope;
}

const DEFAULT_TTL_SECONDS = 300;
const MAX_TTL_SECONDS = 3600;
const DEFAULT_CLOCK_SKEW_SECONDS = 60;
const UINT256_MAX = (1n << 256n) - 1n;

/**
 * Generates a cryptographically secure 32-byte EIP-3009 authorization nonce.
 */
export function generateAuthorizationNonce(): Hex {
  return `0x${randomBytes(32).toString("hex")}` as Hex;
}

/**
 * Returns a JSON-safe preview of EIP-3009 typed data (all uint256 values serialized as strings).
 */
export function serializeTypedDataPreview(typedData: Eip3009TypedData) {
  return {
    domain: typedData.domain,
    primaryType: typedData.primaryType,
    message: {
      from: typedData.message.from,
      to: typedData.message.to,
      value: typedData.message.value.toString(),
      validAfter: typedData.message.validAfter.toString(),
      validBefore: typedData.message.validBefore.toString(),
      nonce: typedData.message.nonce,
    },
  };
}

/**
 * Builds a redacted summary of a signed PAYMENT-SIGNATURE envelope without exposing signature bytes.
 */
export function serializePaymentSignaturePreview(
  envelope: PaymentSignatureEnvelope,
) {
  return {
    x402Version: envelope.x402Version,
    network: envelope.accepted.network,
    asset: envelope.accepted.asset,
    from: envelope.payload.authorization.from,
    to: envelope.payload.authorization.to,
    value: envelope.payload.authorization.value,
    validAfter: envelope.payload.authorization.validAfter,
    validBefore: envelope.payload.authorization.validBefore,
    nonce: envelope.payload.authorization.nonce,
    signaturePresent: Boolean(envelope.payload.signature),
  };
}

/**
 * Constructs canonical EIP-712 typed data for an EIP-3009 `TransferWithAuthorization`
 * bound to a validated Kite x402 payment option.
 */
export function buildEip3009Authorization(
  option: NormalizedPaymentOption,
  payerAddress: string,
  options: BuildAuthorizationOptions = {},
): Eip3009TypedData {
  if (!option.validForKite || !option.kiteChain) {
    const details =
      option.warnings.length > 0 ? `: ${option.warnings.join("; ")}` : "";
    throw new Error(`Payment option is not valid for Kite x402${details}`);
  }
  if (!isAddress(payerAddress, { strict: false })) {
    throw new Error(`Invalid payer address "${payerAddress}"`);
  }
  if (payerAddress.toLowerCase() === zeroAddress) {
    throw new Error("Payer address must not be the zero address");
  }

  let value: bigint;
  try {
    value = BigInt(option.atomicAmount);
  } catch {
    throw new Error(`Invalid atomic payment amount "${option.atomicAmount}"`);
  }
  if (value <= 0n || value > UINT256_MAX) {
    throw new Error("Payment value must be a positive uint256 integer");
  }

  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 0) {
    throw new RangeError("nowSeconds must be a non-negative safe integer");
  }

  const maxAllowedTtl = Math.min(
    option.maxTimeoutSeconds ?? DEFAULT_TTL_SECONDS,
    MAX_TTL_SECONDS,
  );
  const ttlSeconds = options.ttlSeconds ?? maxAllowedTtl;
  if (
    !Number.isSafeInteger(ttlSeconds) ||
    ttlSeconds <= 0 ||
    ttlSeconds > MAX_TTL_SECONDS
  ) {
    throw new RangeError(
      `ttlSeconds must be an integer between 1 and ${MAX_TTL_SECONDS}`,
    );
  }

  const skew = options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
  if (!Number.isSafeInteger(skew) || skew < 0 || skew > 600) {
    throw new RangeError("clockSkewSeconds must be an integer between 0 and 600");
  }

  const nonce = options.nonce ?? generateAuthorizationNonce();
  if (!/^0x[0-9a-fA-F]{64}$/.test(nonce)) {
    throw new Error("nonce must be a 32-byte hex string (0x + 64 hex chars)");
  }

  const validAfter = BigInt(Math.max(0, nowSeconds - skew));
  const validBefore = BigInt(nowSeconds + ttlSeconds);
  if (validBefore <= validAfter) {
    throw new RangeError("validBefore must be strictly greater than validAfter");
  }

  const chain = option.kiteChain;
  return {
    domain: {
      name: chain.stablecoin.eip712Name,
      version: chain.stablecoin.eip712Version,
      chainId: chain.chainId,
      verifyingContract: chain.stablecoin.address,
    },
    types: EIP3009_TYPES,
    primaryType: "TransferWithAuthorization",
    message: {
      from: payerAddress as `0x${string}`,
      to: option.payTo as `0x${string}`,
      value,
      validAfter,
      validBefore,
      nonce,
    },
  };
}

/**
 * Policy-checks a Kite x402 payment option before optionally signing it as an
 * x402 v2 Base64 `PAYMENT-SIGNATURE` header. Defaults to `dryRun: true`.
 */
export async function signEip3009Authorization(
  option: NormalizedPaymentOption,
  guard: SessionBudgetGuard,
  params: {
    readonly payerAddress?: string;
    readonly signer?: Eip3009Signer;
    readonly dryRun?: boolean;
    readonly authorization?: BuildAuthorizationOptions;
  } = {},
): Promise<SignAuthorizationResult> {
  const dryRun = params.dryRun ?? true;
  const policy = guard.evaluateOption(option);
  if (!policy.allowed) {
    return { allowed: false, dryRun, signed: false, policy };
  }

  const payer = params.signer?.address ?? params.payerAddress;
  if (!payer) {
    throw new Error("Provide either signer or payerAddress to build authorization");
  }

  const typedData = buildEip3009Authorization(
    option,
    payer,
    params.authorization,
  );
  const preview = serializeTypedDataPreview(typedData);

  if (dryRun || !params.signer) {
    return { allowed: true, dryRun: true, signed: false, policy, typedData, preview };
  }

  const signature = await params.signer.signTypedData({
    domain: typedData.domain,
    types: typedData.types,
    primaryType: typedData.primaryType,
    message: typedData.message,
  });
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    throw new Error("Signer returned an invalid 65-byte hex signature");
  }

  const chain = option.kiteChain!;
  const envelope: PaymentSignatureEnvelope = {
    x402Version: 2,
    accepted: {
      scheme: option.scheme,
      network: chain.network,
      amount: option.atomicAmount,
      asset: chain.stablecoin.address,
      payTo: option.payTo,
      ...(option.maxTimeoutSeconds !== undefined
        ? { maxTimeoutSeconds: option.maxTimeoutSeconds }
        : {}),
      extra: {
        name: chain.stablecoin.eip712Name,
        version: chain.stablecoin.eip712Version,
      },
    },
    payload: {
      signature,
      authorization: {
        from: typedData.message.from,
        to: typedData.message.to,
        value: typedData.message.value.toString(),
        validAfter: typedData.message.validAfter.toString(),
        validBefore: typedData.message.validBefore.toString(),
        nonce: typedData.message.nonce,
      },
    },
  };

  const headerBase64 = Buffer.from(JSON.stringify(envelope), "utf8").toString(
    "base64",
  );
  return {
    allowed: true,
    dryRun: false,
    signed: true,
    policy,
    typedData,
    preview,
    headerBase64,
    envelope,
  };
}

/**
 * Cryptographically verifies that an EIP-3009 signature matches `typedData.message.from`.
 */
export async function verifyEip3009Signature(
  typedData: Eip3009TypedData,
  signature: Hex,
): Promise<boolean> {
  return verifyTypedData({
    address: typedData.message.from,
    domain: typedData.domain,
    types: typedData.types,
    primaryType: typedData.primaryType,
    message: typedData.message,
    signature,
  });
}
