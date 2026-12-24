import { lookup as dnsLookupDefault } from "node:dns/promises";
import net from "node:net";

export interface DnsAddressRecord {
  readonly address: string;
  readonly family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<readonly DnsAddressRecord[]>;

export interface SafeTargetUrlOptions {
  readonly allowPrivateNetwork?: boolean;
  readonly dnsLookup?: DnsLookupFn;
}

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  const results = await dnsLookupDefault(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family,
  }));
};

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets as [number, number, number, number];
}

function checkIpv4Octets(octets: [number, number, number, number]): string | null {
  const [a, b, c] = octets;
  if (a === 0) return "unspecified/this-network IPv4 (0.0.0.0/8)";
  if (a === 10) return "private IPv4 (10.0.0.0/8)";
  if (a === 100 && b >= 64 && b <= 127) return "carrier-grade NAT IPv4 (100.64.0.0/10)";
  if (a === 127) return "loopback IPv4 (127.0.0.0/8)";
  if (a === 169 && b === 254) return "link-local/metadata IPv4 (169.254.0.0/16)";
  if (a === 172 && b >= 16 && b <= 31) return "private IPv4 (172.16.0.0/12)";
  if (a === 192 && b === 0 && c === 0) return "IETF protocol IPv4 (192.0.0.0/24)";
  if (a === 192 && b === 0 && c === 2) return "documentation IPv4 (192.0.2.0/24)";
  if (a === 192 && b === 168) return "private IPv4 (192.168.0.0/16)";
  if (a === 198 && (b === 18 || b === 19)) return "benchmarking IPv4 (198.18.0.0/15)";
  if (a === 198 && b === 51 && c === 100) return "documentation IPv4 (198.51.100.0/24)";
  if (a === 203 && b === 0 && c === 113) return "documentation IPv4 (203.0.113.0/24)";
  if (a >= 224) return "multicast or reserved IPv4 (224.0.0.0/4+)";
  return null;
}

function expandIpv6(raw: string): number[] | null {
  const zoneIdx = raw.indexOf("%");
  const withoutZone = zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw;
  const halves = withoutZone.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const octets = parseIpv4Octets(token);
        if (!octets) return null;
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  const left = parseSide(halves[0] ?? "");
  const right = halves.length === 2 ? parseSide(halves[1] ?? "") : [];
  if (!left || !right) return null;

  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
  }
  return left.length === 8 ? left : null;
}

/**
 * Returns a human-readable block reason when an IPv4 or IPv6 address belongs to
 * a non-public range (loopback, RFC1918, link-local/cloud metadata, CGNAT, ULA,
 * multicast, or IPv4-mapped non-public IPv6). Returns `null` for public unicast IPs.
 */
export function isBlockedIpAddress(rawIp: string): string | null {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, "");
  const family = net.isIP(cleaned.split("%")[0] ?? "");
  if (family === 4) {
    const octets = parseIpv4Octets(cleaned);
    return octets ? checkIpv4Octets(octets) : "invalid IPv4 address";
  }
  if (family === 6) {
    const groups = expandIpv6(cleaned);
    if (!groups) return "invalid IPv6 address";

    const allZeroPrefix =
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0;

    if (allZeroPrefix && groups[5] === 0 && groups[6] === 0 && groups[7] === 0) {
      return "unspecified IPv6 (::)";
    }
    if (allZeroPrefix && groups[5] === 0 && groups[6] === 0 && groups[7] === 1) {
      return "loopback IPv6 (::1)";
    }
    // IPv4-mapped IPv6 (::ffff:a.b.c.d or ::ffff:7f00:1) and IPv4-compatible IPv6.
    if (allZeroPrefix && (groups[5] === 0xffff || groups[5] === 0)) {
      const hi = groups[6]!;
      const lo = groups[7]!;
      const mappedReason = checkIpv4Octets([
        (hi >> 8) & 0xff,
        hi & 0xff,
        (lo >> 8) & 0xff,
        lo & 0xff,
      ]);
      if (mappedReason) {
        return `IPv4-mapped/compatible ${mappedReason}`;
      }
      return null;
    }
    // 6to4 prefix (2002::/16) embedding an IPv4 address in groups 1..2.
    if (groups[0] === 0x2002) {
      const hi = groups[1]!;
      const lo = groups[2]!;
      const embeddedReason = checkIpv4Octets([
        (hi >> 8) & 0xff,
        hi & 0xff,
        (lo >> 8) & 0xff,
        lo & 0xff,
      ]);
      if (embeddedReason) {
        return `6to4-embedded ${embeddedReason}`;
      }
    }
    if ((groups[0]! & 0xfe00) === 0xfc00) {
      return "unique local IPv6 (fc00::/7)";
    }
    if ((groups[0]! & 0xffc0) === 0xfe80) {
      return "link-local IPv6 (fe80::/10)";
    }
    if ((groups[0]! & 0xff00) === 0xff00) {
      return "multicast IPv6 (ff00::/8)";
    }
    if (groups[0] === 0x2001 && groups[1] === 0x0db8) {
      return "documentation IPv6 (2001:db8::/32)";
    }
    return null;
  }
  return null;
}

function isBlockedHostname(hostname: string): string | null {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!normalized) return "empty hostname";
  if (normalized === "localhost" || normalized.endsWith(".localhost")) {
    return `loopback hostname "${normalized}"`;
  }
  if (normalized.endsWith(".local") || normalized.endsWith(".internal")) {
    return `private/internal hostname "${normalized}"`;
  }
  return null;
}

/**
 * Validates HTTP(S) syntax, forbids embedded credentials, and (unless
 * `allowPrivateNetwork` is explicitly enabled) blocks SSRF targets including
 * private hostnames, literal non-public IPs, and DNS records resolving to
 * non-public addresses.
 */
export async function assertSafeTargetUrl(
  rawUrl: string,
  options: SafeTargetUrlOptions = {},
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid target URL: "${rawUrl}"`);
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Target URL must use http: or https:");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Target URL must not contain embedded credentials");
  }
  if (options.allowPrivateNetwork) {
    return parsed;
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const blockedHost = isBlockedHostname(host);
  if (blockedHost) {
    throw new Error(`Blocked target URL (${blockedHost}); set KITE_ALLOW_PRIVATE_URLS=true only for trusted local testing`);
  }

  const literalIpFamily = net.isIP(host.split("%")[0] ?? "");
  if (literalIpFamily !== 0) {
    const reason = isBlockedIpAddress(host);
    if (reason) {
      throw new Error(`Blocked target URL (${reason}); set KITE_ALLOW_PRIVATE_URLS=true only for trusted local testing`);
    }
    return parsed;
  }

  const lookupFn = options.dnsLookup ?? defaultDnsLookup;
  let records: readonly DnsAddressRecord[];
  try {
    records = await lookupFn(host);
  } catch (err) {
    throw new Error(
      `Failed to resolve target host "${host}" for SSRF check: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (records.length === 0) {
    throw new Error(`Target host "${host}" did not resolve to any IP address`);
  }
  for (const record of records) {
    const reason = isBlockedIpAddress(record.address);
    if (reason) {
      throw new Error(
        `Blocked target URL: "${host}" resolved to ${reason}; set KITE_ALLOW_PRIVATE_URLS=true only for trusted local testing`,
      );
    }
  }
  return parsed;
}
