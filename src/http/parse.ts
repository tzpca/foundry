export function parseLimitOffset(query: Record<string, unknown>): { limit: number; offset: number } {
  const limitRaw = query.limit === undefined ? 25 : Number(query.limit);
  const offsetRaw = query.offset === undefined ? 0 : Number(query.offset);
  const limit = Number.isInteger(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 25;
  const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;
  return { limit, offset };
}

export function asString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

export function asStringArray(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return [];
}

export function parseFormBody(raw: string): Record<string, string | string[]> {
  const params = new URLSearchParams(raw);
  const out: Record<string, string | string[]> = {};
  for (const key of new Set(params.keys())) {
    const values = params.getAll(key);
    out[key] = values.length > 1 ? values : (values[0] ?? "");
  }
  return out;
}

export function collectAttrFilters(query: Record<string, unknown>): {
  equals: Record<string, string[]>;
  ranges: Record<string, { min?: number; max?: number }>;
} {
  const equals: Record<string, string[]> = {};
  const ranges: Record<string, { min?: number; max?: number }> = {};
  for (const [key, value] of Object.entries(query)) {
    const range = /^attr\.([a-z0-9_]+)\.(min|max)$/.exec(key);
    if (range) {
      const code = range[1]!;
      const bound = range[2] as "min" | "max";
      const num = Number(asString(value));
      if (!Number.isFinite(num)) continue;
      ranges[code] = ranges[code] ?? {};
      ranges[code]![bound] = Math.round(num * 1000);
      continue;
    }
    const eq = /^attr\.([a-z0-9_]+)$/.exec(key);
    if (eq) {
      equals[eq[1]!] = asStringArray(value);
    }
  }
  return { equals, ranges };
}
