import type { RuntimeConfig } from "../config.js";
import {
  parsePaymentRequiredHeader,
  type ParsedX402Challenge,
} from "./challenge.js";
import {
  SessionBudgetGuard,
  type PolicyEvaluationResult,
} from "../policy/budget.js";

const MAX_RESPONSE_BODY_BYTES = 64 * 1024;

export interface UrlInspectionReport {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly httpStatus: number;
  readonly challenge?: ParsedX402Challenge;
  readonly policyEvaluations: ReadonlyArray<{
    readonly optionIndex: number;
    readonly evaluation: PolicyEvaluationResult;
  }>;
  readonly notes: readonly string[];
}

export interface NetworkStatusReport {
  readonly network: string;
  readonly chainId: number;
  readonly rpcUrl: string;
  readonly rpcReachable: boolean;
  readonly latestBlockNumber?: string;
  readonly rpcError?: string;
  readonly facilitatorUrl: string;
  readonly facilitatorReachable: boolean;
  readonly networkSupportedByFacilitator: boolean;
  readonly facilitatorError?: string;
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

/**
 * Performs a read-only probe (no private keys, no payment signing) against an x402
 * HTTP endpoint and evaluates any returned 402 quote against the active budget policy.
 */
export async function inspectEndpointQuote(
  targetUrl: string,
  config: RuntimeConfig,
  method: "GET" | "POST" = "GET",
  fetcher: typeof fetch = fetch,
): Promise<UrlInspectionReport> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(targetUrl);
  } catch {
    throw new Error(`Invalid target URL: "${targetUrl}"`);
  }
  if (!["http:", "https:"].includes(parsedUrl.protocol)) {
    throw new Error("Target URL must use http: or https:");
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error("Target URL must not contain embedded credentials");
  }

  const response = await fetcher(parsedUrl.toString(), {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(config.httpTimeoutMs),
    headers:
      method === "POST"
        ? { "content-type": "application/json", accept: "application/json" }
        : { accept: "application/json" },
  });

  // Drain bounded body cleanly without trusting unbounded upstream streams.
  await readBoundedText(response, MAX_RESPONSE_BODY_BYTES).catch(() => "");

  const notes: string[] = [];
  const rawHeader =
    response.headers.get("payment-required") ??
    response.headers.get("x-payment-required");

  if (response.status !== 402) {
    notes.push(
      `Endpoint returned HTTP ${response.status} instead of 402 Payment Required.`,
    );
    if (!rawHeader) {
      return {
        url: parsedUrl.toString(),
        method,
        httpStatus: response.status,
        policyEvaluations: [],
        notes,
      };
    }
  }

  if (!rawHeader) {
    notes.push(
      "Endpoint returned HTTP 402 without a PAYMENT-REQUIRED header.",
    );
    return {
      url: parsedUrl.toString(),
      method,
      httpStatus: response.status,
      policyEvaluations: [],
      notes,
    };
  }

  const challenge = parsePaymentRequiredHeader(rawHeader);
  const guard = new SessionBudgetGuard(config);
  const policyEvaluations = challenge.options.map((option) => ({
    optionIndex: option.index,
    evaluation: guard.evaluateOption(option),
  }));

  return {
    url: parsedUrl.toString(),
    method,
    httpStatus: response.status,
    challenge,
    policyEvaluations,
    notes,
  };
}

/**
 * Checks read-only liveness of the configured Kite JSON-RPC endpoint and
 * Pieverse x402 Facilitator `/supported` endpoint.
 */
export async function checkKiteNetworkStatus(
  config: RuntimeConfig,
  fetcher: typeof fetch = fetch,
): Promise<NetworkStatusReport> {
  let rpcReachable = false;
  let latestBlockNumber: string | undefined;
  let rpcError: string | undefined;

  try {
    const rpcRes = await fetcher(config.rpcUrl, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(config.httpTimeoutMs),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_blockNumber",
        params: [],
      }),
    });
    if (!rpcRes.ok) {
      throw new Error(`HTTP ${rpcRes.status}`);
    }
    const text = await readBoundedText(rpcRes, MAX_RESPONSE_BODY_BYTES);
    const json = JSON.parse(text) as { result?: unknown; error?: unknown };
    if (typeof json.result === "string" && /^0x[0-9a-fA-F]+$/.test(json.result)) {
      rpcReachable = true;
      latestBlockNumber = BigInt(json.result).toString();
    } else {
      rpcError = "Unexpected JSON-RPC response shape";
    }
  } catch (err) {
    rpcError = err instanceof Error ? err.message : String(err);
  }

  let facilitatorReachable = false;
  let networkSupportedByFacilitator = false;
  let facilitatorError: string | undefined;

  try {
    const facRes = await fetcher(`${config.facilitatorUrl}/supported`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(config.httpTimeoutMs),
      headers: { accept: "application/json" },
    });
    if (!facRes.ok) {
      throw new Error(`HTTP ${facRes.status}`);
    }
    const text = await readBoundedText(facRes, MAX_RESPONSE_BODY_BYTES);
    const json = JSON.parse(text) as {
      kinds?: Array<{ x402Version?: number; scheme?: string; network?: string }>;
    };
    facilitatorReachable = true;
    networkSupportedByFacilitator = Boolean(
      json.kinds?.some(
        (k) =>
          k.x402Version === 2 &&
          k.scheme === "exact" &&
          k.network === config.defaultNetwork.network,
      ),
    );
  } catch (err) {
    facilitatorError = err instanceof Error ? err.message : String(err);
  }

  return {
    network: config.defaultNetwork.network,
    chainId: config.defaultNetwork.chainId,
    rpcUrl: config.rpcUrl,
    rpcReachable,
    latestBlockNumber,
    rpcError,
    facilitatorUrl: config.facilitatorUrl,
    facilitatorReachable,
    networkSupportedByFacilitator,
    facilitatorError,
  };
}
