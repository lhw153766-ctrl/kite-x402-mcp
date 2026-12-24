import { isAddress } from "viem";
import {
  DEFAULT_FACILITATOR_URL,
  resolveKiteNetwork,
  usdToAtomicUnits,
  type KiteCaip2Network,
  type KiteChainDescriptor,
} from "./kite/chains.js";

export interface RuntimeConfig {
  readonly defaultNetwork: KiteChainDescriptor;
  readonly allowedNetworks: readonly KiteCaip2Network[];
  readonly maxCallUsd: string;
  readonly sessionBudgetUsd: string;
  readonly allowedPayTo: readonly `0x${string}`[];
  readonly rpcUrl: string;
  readonly facilitatorUrl: string;
  readonly httpTimeoutMs: number;
  readonly ledgerPath?: string;
  readonly allowPrivateUrls?: boolean;
}

export interface ConfigValidationResult {
  readonly ok: boolean;
  readonly config?: RuntimeConfig;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

function validateHttpOrigin(
  rawUrl: string,
  label: string,
  errors: string[],
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    errors.push(`${label} must be a valid HTTP(S) URL`);
    return rawUrl;
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    errors.push(`${label} must use http: or https:`);
  }
  if (parsed.username || parsed.password) {
    errors.push(`${label} must not embed credentials`);
  }
  return rawUrl.replace(/\/+$/, "");
}

function parsePositiveUsd(
  raw: string,
  field: string,
  errors: string[],
): string {
  const cleaned = raw.trim().replace(/^\$/, "");
  try {
    // Validate against lowest precision Kite token (USDC.e 6 decimals) so values are valid on both chains.
    usdToAtomicUnits(cleaned, 6);
    return cleaned;
  } catch (err) {
    errors.push(
      `${field}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return cleaned;
  }
}

/**
 * Loads and validates runtime configuration from environment variables without mutating process state.
 */
export function validateConfig(
  env: Record<string, string | undefined> = process.env,
): ConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const rawNetwork = (env.KITE_NETWORK ?? "testnet").trim();
  const defaultNetwork = resolveKiteNetwork(rawNetwork);
  if (!defaultNetwork) {
    errors.push(
      `KITE_NETWORK "${rawNetwork}" is unsupported (expected testnet, mainnet, 2368, 2366, eip155:2368, or eip155:2366)`,
    );
  }

  const rawAllowed = (
    env.KITE_ALLOWED_NETWORKS ??
    defaultNetwork?.network ??
    "testnet"
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const allowedSet = new Set<KiteCaip2Network>();
  for (const item of rawAllowed) {
    const resolved = resolveKiteNetwork(item);
    if (!resolved) {
      errors.push(`KITE_ALLOWED_NETWORKS contains invalid network "${item}"`);
    } else {
      allowedSet.add(resolved.network);
    }
  }
  if (allowedSet.size === 0 && defaultNetwork) {
    errors.push("KITE_ALLOWED_NETWORKS must include at least one network");
  }
  if (allowedSet.has("eip155:2366")) {
    warnings.push(
      "Mainnet (eip155:2366 / USDC.e) is enabled in KITE_ALLOWED_NETWORKS; verify spending limits carefully.",
    );
  }

  const maxCallUsd = parsePositiveUsd(
    env.KITE_MAX_CALL_USD ?? "0.05",
    "KITE_MAX_CALL_USD",
    errors,
  );
  const sessionBudgetUsd = parsePositiveUsd(
    env.KITE_SESSION_BUDGET_USD ?? "0.50",
    "KITE_SESSION_BUDGET_USD",
    errors,
  );

  if (errors.length === 0) {
    const maxCallAtomic = usdToAtomicUnits(maxCallUsd, 6);
    const sessionAtomic = usdToAtomicUnits(sessionBudgetUsd, 6);
    if (maxCallAtomic > sessionAtomic) {
      errors.push(
        "KITE_MAX_CALL_USD cannot exceed KITE_SESSION_BUDGET_USD",
      );
    }
  }

  const allowedPayTo: `0x${string}`[] = [];
  if (env.KITE_ALLOWED_PAY_TO?.trim()) {
    for (const addr of env.KITE_ALLOWED_PAY_TO.split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
      if (!isAddress(addr, { strict: false })) {
        errors.push(`KITE_ALLOWED_PAY_TO contains invalid EVM address "${addr}"`);
      } else {
        allowedPayTo.push(addr as `0x${string}`);
      }
    }
  }

  const rpcUrl = validateHttpOrigin(
    env.KITE_RPC_URL?.trim() || defaultNetwork?.rpcUrl || "https://rpc-testnet.gokite.ai",
    "KITE_RPC_URL",
    errors,
  );
  const facilitatorUrl = validateHttpOrigin(
    env.KITE_FACILITATOR_URL?.trim() ||
      defaultNetwork?.facilitatorUrl ||
      DEFAULT_FACILITATOR_URL,
    "KITE_FACILITATOR_URL",
    errors,
  );
  if (!facilitatorUrl.endsWith("/v2")) {
    warnings.push(
      `KITE_FACILITATOR_URL "${facilitatorUrl}" does not end with /v2; standard Pieverse facilitator endpoints expect a /v2 base path.`,
    );
  }

  const rawTimeout = env.KITE_HTTP_TIMEOUT_MS?.trim() || "8000";
  const httpTimeoutMs = Number(rawTimeout);
  if (
    !Number.isSafeInteger(httpTimeoutMs) ||
    httpTimeoutMs < 1000 ||
    httpTimeoutMs > 60000
  ) {
    errors.push(
      "KITE_HTTP_TIMEOUT_MS must be an integer between 1000 and 60000",
    );
  }

  if (errors.length > 0 || !defaultNetwork) {
    return { ok: false, errors, warnings };
  }

  const ledgerPath = env.KITE_LEDGER_PATH?.trim() || undefined;
  const rawAllowPrivate = env.KITE_ALLOW_PRIVATE_URLS?.trim().toLowerCase();
  const allowPrivateUrls = rawAllowPrivate === "true" || rawAllowPrivate === "1";
  if (allowPrivateUrls) {
    warnings.push(
      "KITE_ALLOW_PRIVATE_URLS is enabled; SSRF protection for loopback/private hosts is disabled.",
    );
  }

  return {
    ok: true,
    config: Object.freeze({
      defaultNetwork,
      allowedNetworks: Object.freeze([...allowedSet]),
      maxCallUsd,
      sessionBudgetUsd,
      allowedPayTo: Object.freeze(allowedPayTo),
      rpcUrl,
      facilitatorUrl,
      httpTimeoutMs,
      ...(ledgerPath ? { ledgerPath } : {}),
      ...(allowPrivateUrls ? { allowPrivateUrls: true } : {}),
    }),
    errors,
    warnings,
  };
}

/**
 * Loads configuration or throws a consolidated error message for CLI/server startup.
 */
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): RuntimeConfig {
  const result = validateConfig(env);
  if (!result.ok || !result.config) {
    throw new Error(`Invalid configuration:\n- ${result.errors.join("\n- ")}`);
  }
  return result.config;
}
