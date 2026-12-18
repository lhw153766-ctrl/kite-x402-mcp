import yaml from "js-yaml";
import { z } from "zod";
import { resolveKiteNetwork, usdToAtomicUnits } from "./chains.js";

export const OFFICIAL_SERVICES_REPO = "gokite-ai/kite-x402-services";
const MAX_TREE_ENTRIES = 10_000;
const MAX_MANIFESTS = 200;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_TREE_JSON_BYTES = 2 * 1024 * 1024;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;

export const SERVICE_STATUSES = ["draft", "testnet", "live"] as const;
export const SERVICE_CATEGORIES = [
  "ai",
  "data",
  "finance",
  "geo",
  "media",
  "messaging",
  "search",
  "shopping",
  "weather",
  "web",
  "other",
] as const;

const ServiceEndpointSchema = z
  .object({
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
    path: z.string().regex(/^\/v1\/[^\s?#]*$/),
    summary: z.string().min(10).max(200),
    price_usd: z.string().regex(/^(0|[1-9][0-9]*)(\.[0-9]{1,6})?$/),
    example_request: z
      .object({
        query: z.record(z.unknown()).optional(),
        headers: z.record(z.unknown()).optional(),
        body: z.unknown().optional(),
      })
      .strict()
      .optional(),
    pitfalls: z.array(z.string().max(200)).optional(),
  })
  .strict();

export const ServiceManifestSchema = z
  .object({
    schema: z.literal(1),
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/),
    display_name: z.string().min(2).max(80),
    description: z.string().min(20).max(500),
    maintainer: z
      .object({
        github: z
          .string()
          .regex(/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/),
        contact: z.string().email().optional(),
      })
      .strict(),
    status: z.enum(SERVICE_STATUSES),
    base_url: z.string().regex(/^https:\/\/[^/\s]+$/).optional(),
    network: z.enum(["eip155:2366", "eip155:2368"]),
    pay_to: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    upstream: z
      .object({
        name: z.string().min(1),
        url: z.string().regex(/^https:\/\//),
        requires_api_key: z.boolean().optional(),
        terms_url: z.string().regex(/^https:\/\//).optional(),
      })
      .strict(),
    endpoints: z.array(ServiceEndpointSchema).min(1).max(50),
    categories: z.array(z.enum(SERVICE_CATEGORIES)).min(1).max(3),
    tags: z.array(z.string().regex(/^[a-z0-9-]{2,30}$/)).max(10).optional(),
    source: z.enum(["go-gin", "typescript-express", "custom"]).optional(),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    if (manifest.status === "live") {
      if (!manifest.base_url) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["base_url"],
          message: 'base_url is required when status is "live"',
        });
      }
      if (manifest.network !== "eip155:2366") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["network"],
          message: 'live services must use network "eip155:2366"',
        });
      }
    } else if (manifest.status === "testnet") {
      if (!manifest.base_url) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["base_url"],
          message: 'base_url is required when status is "testnet"',
        });
      }
      if (manifest.network !== "eip155:2368") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["network"],
          message: 'testnet services must use network "eip155:2368"',
        });
      }
    }
  });

export type ServiceManifest = z.infer<typeof ServiceManifestSchema>;
export type ServiceCategory = (typeof SERVICE_CATEGORIES)[number];
export type ServiceStatus = (typeof SERVICE_STATUSES)[number];

export interface ManifestParseResult {
  readonly ok: boolean;
  readonly manifest?: ServiceManifest;
  readonly error?: string;
}

export interface DiscoveredService {
  readonly manifest: ServiceManifest;
  readonly manifestUrl: string;
}

export interface RegistrySnapshot {
  readonly repository: string;
  readonly commit: string;
  readonly fetchedAt: string;
  readonly cached: boolean;
  readonly services: readonly DiscoveredService[];
  readonly errors: ReadonlyArray<{ readonly path: string; readonly error: string }>;
}

export interface RegistryFetchOptions {
  readonly repository?: string;
  readonly commit?: string;
  readonly timeoutMs?: number;
  readonly cacheTtlMs?: number;
  readonly forceRefresh?: boolean;
  readonly githubToken?: string;
  readonly fetcher?: typeof fetch;
  readonly now?: () => number;
}

export interface ServiceDiscoveryFilter {
  readonly network?: string;
  readonly status?: ServiceStatus;
  readonly category?: ServiceCategory;
  readonly query?: string;
  readonly maxPriceUsd?: string;
}

interface GitTreeEntry {
  path?: string;
  type?: string;
  mode?: string;
  size?: number;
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
        throw new Error(`Registry response exceeded ${maxBytes} bytes`);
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
 * Parses a Kite `service.yaml` manifest using YAML 1.2 core schema semantics
 * (matching official `gokite-ai/kite-x402-services` validation rules).
 */
export function parseServiceManifest(
  rawYaml: string,
  expectedServiceName?: string,
): ManifestParseResult {
  let decoded: unknown;
  try {
    decoded = yaml.load(rawYaml, { schema: yaml.CORE_SCHEMA });
  } catch (err) {
    return {
      ok: false,
      error: `YAML parse error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    return { ok: false, error: "Manifest YAML must evaluate to an object" };
  }

  const parsed = ServiceManifestSchema.safeParse(decoded);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
      .join("; ");
    return { ok: false, error: `Schema validation failed: ${details}` };
  }

  if (expectedServiceName && parsed.data.name !== expectedServiceName) {
    return {
      ok: false,
      error: `Manifest name "${parsed.data.name}" does not match directory "${expectedServiceName}"`,
    };
  }

  return { ok: true, manifest: parsed.data };
}

function priceToMicroUsd(priceUsd: string): bigint {
  // Official manifest schema caps price_usd at 6 fractional digits.
  const trimmed = priceUsd.trim().replace(/^\$/, "");
  if (trimmed === "0" || /^0\.0+$/.test(trimmed)) return 0n;
  return usdToAtomicUnits(trimmed, 6);
}

/**
 * Filters discovered Kite service manifests by network, status, category,
 * free-text search, and exact USD endpoint ceiling.
 */
export function filterDiscoveredServices(
  services: readonly DiscoveredService[],
  filter: ServiceDiscoveryFilter = {},
): DiscoveredService[] {
  const targetNetwork = filter.network
    ? resolveKiteNetwork(filter.network)?.network
    : undefined;
  if (filter.network && !targetNetwork) {
    throw new Error(
      `Unsupported network filter "${filter.network}" (expected testnet, mainnet, 2368, 2366, eip155:2368, or eip155:2366)`,
    );
  }

  const maxMicroUsd =
    filter.maxPriceUsd !== undefined
      ? usdToAtomicUnits(filter.maxPriceUsd, 6)
      : undefined;

  const query = filter.query?.trim().toLowerCase();

  return services.filter(({ manifest }) => {
    if (targetNetwork && manifest.network !== targetNetwork) return false;
    if (filter.status && manifest.status !== filter.status) return false;
    if (filter.category && !manifest.categories.includes(filter.category)) {
      return false;
    }
    if (maxMicroUsd !== undefined) {
      const hasAffordable = manifest.endpoints.some(
        (ep) => priceToMicroUsd(ep.price_usd) <= maxMicroUsd,
      );
      if (!hasAffordable) return false;
    }
    if (query) {
      const haystack = [
        manifest.name,
        manifest.display_name,
        manifest.description,
        ...(manifest.tags ?? []),
        ...manifest.endpoints.flatMap((ep) => [ep.path, ep.summary]),
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

/**
 * Commit-pinned, bounded client for discovering registered `services/<name>/service.yaml`
 * manifests from `gokite-ai/kite-x402-services` with optional in-memory TTL caching.
 */
export class KiteServiceRegistryClient {
  private cachedSnapshot?: RegistrySnapshot;
  private cacheExpiresAt = 0;

  public async fetchSnapshot(
    options: RegistryFetchOptions = {},
  ): Promise<RegistrySnapshot> {
    const repository = options.repository ?? OFFICIAL_SERVICES_REPO;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
      throw new Error(`Invalid GitHub repository identifier "${repository}"`);
    }
    if (options.commit && !/^[a-f0-9]{40}$/i.test(options.commit)) {
      throw new Error("commit must be a full 40-character Git SHA");
    }

    const now = options.now ?? Date.now;
    const ttlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    if (
      !options.forceRefresh &&
      this.cachedSnapshot &&
      this.cachedSnapshot.repository === repository &&
      (!options.commit || this.cachedSnapshot.commit === options.commit) &&
      now() < this.cacheExpiresAt
    ) {
      return { ...this.cachedSnapshot, cached: true };
    }

    const fetcher = options.fetcher ?? fetch;
    const timeoutMs = options.timeoutMs ?? 12_000;
    const apiBase = `https://api.github.com/repos/${repository}`;
    const apiHeaders: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "kite-x402-mcp",
    };
    if (options.githubToken?.trim()) {
      apiHeaders.Authorization = `Bearer ${options.githubToken.trim()}`;
    }

    const getJson = async <T>(url: string, maxBytes: number): Promise<T> => {
      const response = await fetcher(url, {
        headers: apiHeaders,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new Error(`Registry HTTP ${response.status} from ${url}`);
      }
      return JSON.parse(await readBoundedText(response, maxBytes)) as T;
    };

    let commit = options.commit;
    if (!commit) {
      const ref = await getJson<{ object?: { type?: string; sha?: string } }>(
        `${apiBase}/git/ref/heads/main`,
        64 * 1024,
      );
      if (ref.object?.type !== "commit" || !ref.object.sha) {
        throw new Error("Registry main ref did not resolve to a commit");
      }
      commit = ref.object.sha;
    }
    if (!/^[a-f0-9]{40}$/i.test(commit)) {
      throw new Error("Resolved registry commit SHA is invalid");
    }

    const tree = await getJson<{ truncated?: boolean; tree?: GitTreeEntry[] }>(
      `${apiBase}/git/trees/${commit}?recursive=1`,
      MAX_TREE_JSON_BYTES,
    );
    if (tree.truncated || !Array.isArray(tree.tree)) {
      throw new Error("Official registry tree response is incomplete");
    }
    if (tree.tree.length > MAX_TREE_ENTRIES) {
      throw new Error(`Registry tree exceeds ${MAX_TREE_ENTRIES} entries`);
    }

    const entries: Array<{ path: string; name: string; size?: number }> = [];
    const seenNames = new Set<string>();
    for (const item of tree.tree) {
      if (typeof item.path !== "string") continue;
      const parts = item.path.split("/");
      if (
        parts.length !== 3 ||
        parts[0] !== "services" ||
        parts[2] !== "service.yaml"
      ) {
        continue;
      }
      const serviceName = parts[1]!;
      if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(serviceName)) {
        throw new Error(`Invalid manifest directory name "${serviceName}"`);
      }
      if (
        item.type !== "blob" ||
        (item.mode !== undefined && !["100644", "100755"].includes(item.mode))
      ) {
        throw new Error(`Invalid manifest tree entry "${item.path}"`);
      }
      if (seenNames.has(serviceName)) {
        throw new Error(`Duplicate service manifest "${serviceName}"`);
      }
      seenNames.add(serviceName);
      entries.push({ path: item.path, name: serviceName, size: item.size });
    }

    if (entries.length > MAX_MANIFESTS) {
      throw new Error(`Registry exceeds ${MAX_MANIFESTS} manifests`);
    }

    const services: DiscoveredService[] = [];
    const errors: Array<{ path: string; error: string }> = [];

    for (const entry of entries) {
      const manifestUrl = `https://raw.githubusercontent.com/${repository}/${commit}/${entry.path}`;
      if ((entry.size ?? 0) > MAX_MANIFEST_BYTES) {
        errors.push({ path: entry.path, error: "Manifest exceeds 64 KiB limit" });
        continue;
      }
      try {
        const res = await fetcher(manifestUrl, {
          headers: { "User-Agent": "kite-x402-mcp" },
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          errors.push({ path: entry.path, error: `HTTP ${res.status}` });
          continue;
        }
        const raw = await readBoundedText(res, MAX_MANIFEST_BYTES);
        const parsed = parseServiceManifest(raw, entry.name);
        if (!parsed.ok || !parsed.manifest) {
          errors.push({
            path: entry.path,
            error: parsed.error ?? "Invalid manifest",
          });
          continue;
        }
        services.push({ manifest: parsed.manifest, manifestUrl });
      } catch (err) {
        errors.push({
          path: entry.path,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const snapshot: RegistrySnapshot = Object.freeze({
      repository,
      commit,
      fetchedAt: new Date(now()).toISOString(),
      cached: false,
      services: Object.freeze(services),
      errors: Object.freeze(errors),
    });

    this.cachedSnapshot = snapshot;
    this.cacheExpiresAt = now() + ttlMs;
    return snapshot;
  }
}
