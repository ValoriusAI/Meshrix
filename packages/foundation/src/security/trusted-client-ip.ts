import { isIP } from "node:net";

const MAX_FORWARDED_FOR_CHAIN_LENGTH = 32;

type TrustedProxyInput = string | readonly unknown[] | ReadonlySet<unknown>;
interface RequestAddressLike {
  headers?: Record<string, unknown>;
  socket?: { remoteAddress?: string };
  connection?: { remoteAddress?: string };
}

let cachedTrustedProxyText: string | null = null;
let cachedTrustedProxyMatcher: TrustedProxyMatcher | null = null;

interface Ipv4Cidr {
  readonly network: number;
  readonly mask: number;
}

interface TrustedProxyMatcher {
  readonly exact: Set<string>;
  readonly ipv4Cidrs: readonly Ipv4Cidr[];
}

function parseIpv4ToUint32(value: string): number | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/u.test(part)) return null;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    result = ((result << 8) | octet) >>> 0;
  }
  return result;
}

function parseIpv4Cidr(entry: string): Ipv4Cidr | null {
  const slash = entry.indexOf("/");
  if (slash <= 0 || entry.indexOf("/", slash + 1) !== -1) return null;
  const ipPart = entry.slice(0, slash);
  const prefixPart = entry.slice(slash + 1);
  if (!/^(?:0|[1-9][0-9]?)$/u.test(prefixPart)) return null;
  const prefix = Number(prefixPart);
  // Disallow overly broad ranges (e.g. 0.0.0.0/0); require at least /8.
  if (!Number.isInteger(prefix) || prefix < 8 || prefix > 32) return null;
  const ipInt = parseIpv4ToUint32(ipPart);
  if (ipInt === null) return null;
  const mask = prefix === 32 ? 0xffffffff : ((0xffffffff << (32 - prefix)) >>> 0);
  return { network: (ipInt & mask) >>> 0, mask };
}

export function isValidTrustedProxyEntry(value: unknown = ""): boolean {
  const normalized = normalizeIpAddress(value).toLowerCase();
  if (!normalized) return false;
  return isIP(normalized) !== 0 || parseIpv4Cidr(normalized) !== null;
}

function buildTrustedProxyMatcher(entries: readonly unknown[]): TrustedProxyMatcher {
  const exact = new Set<string>();
  const ipv4Cidrs: Ipv4Cidr[] = [];
  for (const raw of entries) {
    const normalized = normalizeIpAddress(raw).toLowerCase();
    if (!normalized) continue;
    if (isIP(normalized) !== 0) {
      exact.add(normalized);
      continue;
    }
    const cidr = parseIpv4Cidr(normalized);
    if (cidr) {
      ipv4Cidrs.push(cidr);
    }
  }
  return { exact, ipv4Cidrs };
}

function matchesTrustedProxy(matcher: TrustedProxyMatcher, ip: string): boolean {
  if (!ip) return false;
  if (matcher.exact.has(ip)) return true;
  if (matcher.ipv4Cidrs.length === 0) return false;
  const ipInt = parseIpv4ToUint32(ip);
  if (ipInt === null) return false;
  return matcher.ipv4Cidrs.some((cidr) => ((ipInt & cidr.mask) >>> 0) === cidr.network);
}

export function normalizeIpAddress(value: unknown = ""): string {
  const text = String(value || "").trim().replace(/^\[|\]$/g, "");
  return text.startsWith("::ffff:") ? text.slice("::ffff:".length) : text;
}

function normalizeNetworkIp(value: unknown = ""): string {
  const normalized = normalizeIpAddress(value);
  return isIP(normalized) ? normalized.toLowerCase() : "";
}

function trustedProxyMatcher(value: TrustedProxyInput = process.env.MESHRIX_TRUSTED_PROXIES || ""): TrustedProxyMatcher {
  if (value instanceof Set || Array.isArray(value)) {
    const entries = value instanceof Set ? [...value] : value;
    return buildTrustedProxyMatcher(entries);
  }
  const text = String(value || "");
  if (text === cachedTrustedProxyText && cachedTrustedProxyMatcher) {
    return cachedTrustedProxyMatcher;
  }
  cachedTrustedProxyText = text;
  cachedTrustedProxyMatcher = buildTrustedProxyMatcher(text.split(","));
  return cachedTrustedProxyMatcher;
}

export function forwardedForChain(request?: RequestAddressLike): string[] {
  const header = request?.headers?.["x-forwarded-for"];
  const text = Array.isArray(header) ? header.join(",") : String(header || "");
  if (!text.trim()) {
    return [];
  }
  const entries = text.split(",").map((entry) => entry.trim());
  if (
    entries.length === 0 ||
    entries.length > MAX_FORWARDED_FOR_CHAIN_LENGTH ||
    entries.some((entry) => !entry)
  ) {
    return [];
  }
  const normalized = entries.map(normalizeNetworkIp);
  return normalized.every(Boolean) ? normalized : [];
}

export function firstForwardedFor(request?: RequestAddressLike): string {
  return forwardedForChain(request)[0] || "";
}

export function isLoopbackAddress(value: unknown = ""): boolean {
  const address = normalizeIpAddress(value).toLowerCase();
  return address === "localhost" ||
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "0:0:0:0:0:0:0:1" ||
    address.startsWith("127.");
}

export function isTrustedProxyAddress(value: unknown = "", {
  trustedProxies = process.env.MESHRIX_TRUSTED_PROXIES || ""
}: { trustedProxies?: TrustedProxyInput } = {}): boolean {
  const remoteAddress = normalizeNetworkIp(value);
  return Boolean(remoteAddress) && matchesTrustedProxy(trustedProxyMatcher(trustedProxies), remoteAddress);
}

export function cfConnectingIp(request?: RequestAddressLike): string {
  const header = request?.headers?.["cf-connecting-ip"];
  if (header === undefined || header === null) {
    return "";
  }
  const text = Array.isArray(header) ? header.join(",") : String(header);
  const entries = text.split(",").map((entry) => entry.trim()).filter(Boolean);
  if (entries.length !== 1) {
    return "";
  }
  return normalizeNetworkIp(entries[0]);
}

function isTrustCfConnectingIpEnabled(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  const raw = String(process.env.MESHRIX_TRUST_CF_CONNECTING_IP || "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function clientIpFromRequest(request?: RequestAddressLike, {
  unknown = "",
  trustedProxies = process.env.MESHRIX_TRUSTED_PROXIES || "",
  trustCfConnectingIp
}: { unknown?: string; trustedProxies?: TrustedProxyInput; trustCfConnectingIp?: boolean } = {}): string {
  const remoteAddress = normalizeNetworkIp(
    request?.socket?.remoteAddress ||
      request?.connection?.remoteAddress ||
      ""
  );
  const trusted = trustedProxyMatcher(trustedProxies);
  const isTrustedPeer = Boolean(remoteAddress) && matchesTrustedProxy(trusted, remoteAddress);
  const isTrustedCfLoopback =
    Boolean(remoteAddress) &&
    isLoopbackAddress(remoteAddress) &&
    isTrustCfConnectingIpEnabled(trustCfConnectingIp);

  if (isTrustedPeer || isTrustedCfLoopback) {
    const cfIp = cfConnectingIp(request);
    if (cfIp) {
      return cfIp;
    }
  }
  if (isTrustedPeer) {
    const forwarded = forwardedForChain(request);
    if (forwarded.length > 0) {
      let clientAddress = remoteAddress;
      for (let index = forwarded.length - 1; index >= 0; index -= 1) {
        if (!matchesTrustedProxy(trusted, clientAddress)) {
          break;
        }
        clientAddress = forwarded[index];
      }
      return clientAddress;
    }
  }
  return remoteAddress || unknown;
}

export function hostnameFromHostHeader(value: unknown = ""): string {
  const host = String(value || "").trim().toLowerCase();
  if (!host) {
    return "";
  }
  if (host.startsWith("[")) {
    const closing = host.indexOf("]");
    return closing > 0 ? host.slice(1, closing) : "";
  }
  const colon = host.indexOf(":");
  return colon >= 0 ? host.slice(0, colon) : host;
}

export function isLocalHttpHost(value: unknown = ""): boolean {
  return isLoopbackAddress(hostnameFromHostHeader(value));
}

export function originHost(value: unknown = ""): string {
  try {
    return new URL(String(value || "")).host.toLowerCase();
  } catch {
    return "";
  }
}

export function isLocalHttpOrigin(value: unknown = ""): boolean {
  try {
    const url = new URL(String(value || ""));
    return ["http:", "https:"].includes(url.protocol) && isLoopbackAddress(url.hostname);
  } catch {
    return false;
  }
}
