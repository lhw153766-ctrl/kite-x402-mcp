import type { RuntimeConfig } from "../config.js";
import type {
  PolicyEvaluationResult,
  SessionBudgetGuard,
} from "../policy/budget.js";
import type { SpendAuditLedger } from "../policy/ledger.js";
import {
  parsePaymentRequiredHeader,
  parsePaymentResponseHeader,
  type PaymentReceiptInfo,
} from "./challenge.js";
import {
  buildEip3009Authorization,
  serializePaymentSignaturePreview,
  serializeTypedDataPreview,
  type BuildAuthorizationOptions,
  type Eip3009Signer,
  type PaymentSignatureEnvelope,
} from "./eip3009.js";
import { assertSafeTargetUrl, type DnsLookupFn } from "./ssrf.js";
import {
  selectPaymentOption,
  type PaymentSelectionOptions,
} from "./selector.js";

const MAX_RESPONSE_BODY_BYTES = 128 * 1024;

export interface PaidRequestOptions {
  readonly method?: "GET" | "POST";
  readonly body?: string;
  readonly headers?: Record<string, string>;
  readonly optionIndex?: number;
  readonly selection?: PaymentSelectionOptions;
  readonly dryRun?: boolean;
  readonly signer?: Eip3009Signer;
  readonly payerAddress?: string;
  readonly authorization?: BuildAuthorizationOptions;
  readonly ledger?: SpendAuditLedger;
  readonly simulated?: boolean;
  readonly fetcher?: typeof fetch;
  readonly allowPrivateNetwork?: boolean;
  readonly dnsLookup?: DnsLookupFn;
}

export interface PaidRequestResult {
  readonly status: number;
  readonly body: string;
  readonly paid: boolean;
  readonly dryRun: boolean;
  readonly policyAllowed: boolean;
  readonly selectedOptionIndex?: number;
  readonly policy?: PolicyEvaluationResult;
  readonly receipt?: PaymentReceiptInfo;
  readonly paymentPreview?: ReturnType<typeof serializePaymentSignaturePreview>;
  readonly typedDataPreview?: ReturnType<typeof serializeTypedDataPreview>;
  readonly error?: string;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`Response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isSettleableStatus(status: number): boolean {
  return (status >= 200 && status < 300) || status === 304;
}

/**
 * Executes an HTTP request with automatic Kite x402 v2 payment handling:
 * 1. Sends an initial unpaid request.
 * 2. On HTTP 402, validates PAYMENT-REQUIRED and atomically reserves budget.
 * 3. Defaults to `dryRun: true` (returns unsigned preview and releases reservation).
 * 4. When `dryRun: false` with a signer, attaches PAYMENT-SIGNATURE, retries once,
 *    commits the reservation only on 2xx/304, and releases it on any error/non-2xx.
 */
export async function executePaidRequest(
  targetUrl: string,
  config: RuntimeConfig,
  guard: SessionBudgetGuard,
  options: PaidRequestOptions = {},
): Promise<PaidRequestResult> {
  const url = (
    await assertSafeTargetUrl(targetUrl, {
      allowPrivateNetwork:
        options.allowPrivateNetwork ?? Boolean(config.allowPrivateUrls),
      dnsLookup: options.dnsLookup,
    })
  ).toString();
  const method = options.method ?? "GET";
  const dryRun = options.dryRun ?? true;
  const fetcher = options.fetcher ?? fetch;
  const baseHeaders: Record<string, string> = {
    accept: "application/json",
    ...(method === "POST" ? { "content-type": "application/json" } : {}),
    ...options.headers,
  };

  const initialRes = await fetcher(url, {
    method,
    headers: baseHeaders,
    body: method === "POST" ? options.body : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(config.httpTimeoutMs),
  });
  const initialBody = await readBoundedText(
    initialRes,
    MAX_RESPONSE_BODY_BYTES,
  );

  if (initialRes.status !== 402) {
    return {
      status: initialRes.status,
      body: initialBody,
      paid: false,
      dryRun,
      policyAllowed: true,
    };
  }

  const rawHeader =
    initialRes.headers.get("payment-required") ??
    initialRes.headers.get("x-payment-required");
  if (!rawHeader) {
    return {
      status: 402,
      body: initialBody,
      paid: false,
      dryRun,
      policyAllowed: false,
      error: "HTTP 402 received without a PAYMENT-REQUIRED header",
    };
  }

  const challenge = parsePaymentRequiredHeader(rawHeader);
  let index: number;
  if (options.optionIndex !== undefined) {
    index = options.optionIndex;
  } else if (options.selection) {
    const selection = selectPaymentOption(challenge, guard, options.selection);
    if (selection.selectedIndex === null) {
      return {
        status: 402,
        body: initialBody,
        paid: false,
        dryRun,
        policyAllowed: false,
        policy: selection.candidates[0]?.evaluation,
        error: selection.reason,
      };
    }
    index = selection.selectedIndex;
  } else {
    index = 0;
  }
  const option = challenge.options[index];
  if (!option) {
    throw new Error(
      `Option index ${index} out of range (${challenge.options.length} option(s))`,
    );
  }

  const reservationResult = guard.reserveOption(option);
  if (!reservationResult.allowed || !reservationResult.reservation) {
    if (options.ledger && option.kiteChain) {
      options.ledger.append({
        kind: "policy_blocked",
        network: option.kiteChain.network,
        tokenSymbol: option.kiteChain.stablecoin.symbol,
        payTo: option.payTo,
        atomicAmount: option.atomicAmount,
        formattedAmount: option.formattedAmount ?? option.atomicAmount,
        targetUrl: url,
        simulated: options.simulated ?? false,
        httpStatus: 402,
        reasons: reservationResult.policy.reasons,
      });
    }
    return {
      status: 402,
      body: initialBody,
      paid: false,
      dryRun,
      policyAllowed: false,
      policy: reservationResult.policy,
    };
  }

  const reservation = reservationResult.reservation;
  let committed = false;
  let recordedRelease = false;
  const isSimulated = options.simulated ?? false;
  try {
    const payer = options.signer?.address ?? options.payerAddress;
    if (!payer) {
      throw new Error(
        "Provide either signer or payerAddress to build authorization",
      );
    }

    const typedData = buildEip3009Authorization(
      option,
      payer,
      options.authorization,
    );
    const typedDataPreview = serializeTypedDataPreview(typedData);

    if (dryRun || !options.signer) {
      if (options.ledger && option.kiteChain) {
        options.ledger.append({
          kind: "dry_run",
          network: option.kiteChain.network,
          tokenSymbol: option.kiteChain.stablecoin.symbol,
          payTo: option.payTo,
          atomicAmount: option.atomicAmount,
          formattedAmount: option.formattedAmount ?? option.atomicAmount,
          targetUrl: url,
          simulated: isSimulated,
          httpStatus: 402,
        });
        recordedRelease = true;
      }
      return {
        status: 402,
        body: initialBody,
        paid: false,
        dryRun: true,
        policyAllowed: true,
        selectedOptionIndex: index,
        policy: reservationResult.policy,
        typedDataPreview,
      };
    }

    const signature = await options.signer.signTypedData({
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

    const paidRes = await fetcher(url, {
      method,
      headers: {
        ...baseHeaders,
        "payment-signature": headerBase64,
      },
      body: method === "POST" ? options.body : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(config.httpTimeoutMs),
    });
    const paidBody = await readBoundedText(paidRes, MAX_RESPONSE_BODY_BYTES);
    const rawReceipt =
      paidRes.headers.get("payment-response") ??
      paidRes.headers.get("x-payment-response");
    const receipt = rawReceipt
      ? parsePaymentResponseHeader(rawReceipt)
      : undefined;

    if (isSettleableStatus(paidRes.status)) {
      reservation.commit();
      committed = true;
      if (options.ledger) {
        options.ledger.append({
          kind: "payment_committed",
          network: chain.network,
          tokenSymbol: chain.stablecoin.symbol,
          payTo: option.payTo,
          atomicAmount: option.atomicAmount,
          formattedAmount: option.formattedAmount ?? option.atomicAmount,
          targetUrl: url,
          txHash:
            receipt?.transaction && /^0x[0-9a-fA-F]{64}$/.test(receipt.transaction)
              ? receipt.transaction
              : undefined,
          explorerTxUrl: receipt?.explorerTxUrl,
          simulated: isSimulated || receipt?.raw.simulated === true,
          httpStatus: paidRes.status,
        });
      }
      return {
        status: paidRes.status,
        body: paidBody,
        paid: true,
        dryRun: false,
        policyAllowed: true,
        selectedOptionIndex: index,
        policy: reservationResult.policy,
        receipt,
        paymentPreview: serializePaymentSignaturePreview(envelope),
        typedDataPreview,
      };
    }

    if (options.ledger) {
      options.ledger.append({
        kind: "payment_released",
        network: chain.network,
        tokenSymbol: chain.stablecoin.symbol,
        payTo: option.payTo,
        atomicAmount: option.atomicAmount,
        formattedAmount: option.formattedAmount ?? option.atomicAmount,
        targetUrl: url,
        simulated: isSimulated || receipt?.raw.simulated === true,
        httpStatus: paidRes.status,
        reasons: [`Upstream returned HTTP ${paidRes.status}`],
      });
      recordedRelease = true;
    }

    return {
      status: paidRes.status,
      body: paidBody,
      paid: false,
      dryRun: false,
      policyAllowed: true,
      selectedOptionIndex: index,
      policy: reservationResult.policy,
      receipt,
      paymentPreview: serializePaymentSignaturePreview(envelope),
      typedDataPreview,
    };
  } finally {
    if (!committed) {
      reservation.release();
      if (!recordedRelease && options.ledger && option.kiteChain) {
        try {
          options.ledger.append({
            kind: "payment_released",
            network: option.kiteChain.network,
            tokenSymbol: option.kiteChain.stablecoin.symbol,
            payTo: option.payTo,
            atomicAmount: option.atomicAmount,
            formattedAmount: option.formattedAmount ?? option.atomicAmount,
            targetUrl: url,
            simulated: isSimulated,
            reasons: ["Request failed or aborted before settlement"],
          });
        } catch {
          /* preserve original error */
        }
      }
    }
  }
}
