const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 10;

type Bucket = number[];

export class LoginThrottle {
  private readonly failures = new Map<string, Bucket>();

  private key(tenantSlug: string, email: string): string {
    return `${tenantSlug}::${email}`;
  }

  tooMany(tenantSlug: string, email: string, nowMs: number): boolean {
    const key = this.key(tenantSlug, email);
    const recent = (this.failures.get(key) ?? []).filter((ts) => nowMs - ts < WINDOW_MS);
    this.failures.set(key, recent);
    return recent.length >= MAX_FAILURES;
  }

  recordFailure(tenantSlug: string, email: string, nowMs: number): void {
    const key = this.key(tenantSlug, email);
    const recent = (this.failures.get(key) ?? []).filter((ts) => nowMs - ts < WINDOW_MS);
    recent.push(nowMs);
    this.failures.set(key, recent);
  }

  clear(tenantSlug: string, email: string): void {
    this.failures.delete(this.key(tenantSlug, email));
  }
}
