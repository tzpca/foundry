import { isIP } from "node:net";

const WINDOW_MS = 15 * 60 * 1000;
const MAX_ACCOUNT_FAILURES = 10;
const MAX_CLIENT_FAILURES = 50;
const UNKNOWN_IP = "unknown";

type Bucket = {
  failures: number[];
  inflight: number;
};

function stripZone(ip: string): string {
  const zone = ip.indexOf("%");
  return zone === -1 ? ip : ip.slice(0, zone);
}

function canonicalIpv4(ip: string): string {
  return ip.split(".").map((part) => String(Number(part))).join(".");
}

function parseIpv4MappedTail(value: string): string | null {
  const lastColon = value.lastIndexOf(":");
  if (lastColon === -1 || !value.includes(".")) return value;
  const tail = value.slice(lastColon + 1);
  if (isIP(tail) !== 4) return null;
  const parts = tail.split(".").map((part) => Number(part));
  const high = ((parts[0]! << 8) | parts[1]!).toString(16);
  const low = ((parts[2]! << 8) | parts[3]!).toString(16);
  return `${value.slice(0, lastColon)}:${high}:${low}`;
}

function parseHextets(side: string): number[] | null {
  if (side === "") return [];
  const groups: number[] = [];
  for (const piece of side.split(":")) {
    if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
    groups.push(Number.parseInt(piece, 16));
  }
  return groups;
}

function parseIpv6(ip: string): number[] | null {
  const prepared = parseIpv4MappedTail(stripZone(ip).toLowerCase());
  if (prepared === null) return null;
  const halves = prepared.split("::");
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const groups = parseHextets(halves[0]!);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseHextets(halves[0]!);
  const right = parseHextets(halves[1]!);
  if (!left || !right) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 0) return null;
  return [...left, ...Array.from({ length: fill }, () => 0), ...right];
}

function ipv4FromMapped(groups: number[]): string | null {
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const high = groups[6]!;
    const low = groups[7]!;
    return `${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`;
  }
  return null;
}

export function normalizeClientIp(raw: string | undefined | null): string {
  if (raw == null) return UNKNOWN_IP;
  const trimmed = raw.trim();
  if (!trimmed) return UNKNOWN_IP;
  const candidate = stripZone(trimmed);
  if (isIP(candidate) === 4) return canonicalIpv4(candidate);
  const groups = parseIpv6(trimmed);
  if (!groups) return candidate;
  const mapped = ipv4FromMapped(groups);
  if (mapped) return mapped;
  const prefix = groups.slice(0, 4).map((group) => group.toString(16).padStart(4, "0")).join(":");
  return `${prefix}::/64`;
}

function prune(bucket: Bucket, nowMs: number): void {
  bucket.failures = bucket.failures.filter((ts) => nowMs - ts < WINDOW_MS);
}

export class LoginThrottle {
  private readonly accounts = new Map<string, Bucket>();
  private readonly clients = new Map<string, Bucket>();

  private accountKey(tenantSlug: string, email: string, clientIp: string): string {
    return JSON.stringify([tenantSlug, email, clientIp]);
  }

  private clientKey(tenantSlug: string, clientIp: string): string {
    return JSON.stringify([tenantSlug, clientIp]);
  }

  private bucket(map: Map<string, Bucket>, key: string): Bucket {
    const existing = map.get(key);
    if (existing) return existing;
    const created = { failures: [], inflight: 0 };
    map.set(key, created);
    return created;
  }

  tooMany(tenantSlug: string, email: string, clientIp: string, nowMs: number): boolean {
    const account = this.bucket(this.accounts, this.accountKey(tenantSlug, email, clientIp));
    const client = this.bucket(this.clients, this.clientKey(tenantSlug, clientIp));
    prune(account, nowMs);
    prune(client, nowMs);
    return account.failures.length + account.inflight >= MAX_ACCOUNT_FAILURES
      || client.failures.length + client.inflight >= MAX_CLIENT_FAILURES;
  }

  reserve(tenantSlug: string, email: string, clientIp: string): void {
    this.bucket(this.accounts, this.accountKey(tenantSlug, email, clientIp)).inflight += 1;
    this.bucket(this.clients, this.clientKey(tenantSlug, clientIp)).inflight += 1;
  }

  recordFailure(tenantSlug: string, email: string, clientIp: string, nowMs: number): void {
    const account = this.bucket(this.accounts, this.accountKey(tenantSlug, email, clientIp));
    const client = this.bucket(this.clients, this.clientKey(tenantSlug, clientIp));
    prune(account, nowMs);
    prune(client, nowMs);
    account.failures.push(nowMs);
    client.failures.push(nowMs);
  }

  clearAccount(tenantSlug: string, email: string, clientIp: string): void {
    const key = this.accountKey(tenantSlug, email, clientIp);
    const account = this.accounts.get(key);
    if (!account) return;
    account.failures = [];
  }

  release(tenantSlug: string, email: string, clientIp: string): void {
    const account = this.accounts.get(this.accountKey(tenantSlug, email, clientIp));
    const client = this.clients.get(this.clientKey(tenantSlug, clientIp));
    if (account && account.inflight > 0) account.inflight -= 1;
    if (client && client.inflight > 0) client.inflight -= 1;
  }
}
