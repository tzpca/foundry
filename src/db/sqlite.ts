import { DatabaseSync } from "node:sqlite";
import { normalizePartNumber } from "../crypto.js";

export type SqlValue = string | number | bigint | null | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

type OrderedSku = {
  id: string;
  sku: string;
  rank: number;
  rowid: number;
};

function sqlText(value: unknown): string {
  if (value == null) return "";
  return String(value);
}

function sqlNumber(value: unknown): number {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return value;
  return Number(value);
}

function registerCatalogSqlFunctions(db: DatabaseSync): void {
  db.function("foundry_normalize_part_number", { deterministic: true }, (value) =>
    normalizePartNumber(sqlText(value)),
  );
  db.function("foundry_lower", { deterministic: true }, (value) => sqlText(value).toLowerCase());
  db.function("foundry_number_display", { deterministic: true }, (value) => String(sqlNumber(value) / 1000));
  db.function("foundry_starts_with", { deterministic: true }, (haystack, needle) =>
    sqlText(haystack).startsWith(sqlText(needle)) ? 1 : 0,
  );
  db.function("foundry_includes", { deterministic: true }, (haystack, needle) =>
    sqlText(haystack).includes(sqlText(needle)) ? 1 : 0,
  );
  db.aggregate("foundry_catalog_ordered_ids", {
    deterministic: true,
    start: () => [] as unknown as null,
    step: (acc, id, sku, rank, rowid) => {
      const rows = acc as unknown as OrderedSku[];
      rows.push({
        id: sqlText(id),
        sku: sqlText(sku),
        rank: sqlNumber(rank),
        rowid: sqlNumber(rowid),
      });
      return rows as unknown as null;
    },
    result: (acc) => {
      const rows = ((acc as unknown as OrderedSku[] | null) ?? []).slice();
      rows.sort((a, b) => a.rank - b.rank || a.sku.localeCompare(b.sku) || a.rowid - b.rowid);
      return JSON.stringify(rows.map((row) => row.id));
    },
  });
}

export class SqliteDb {
  readonly path: string;
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.path = path;
    this.db = new DatabaseSync(path);
    registerCatalogSqlFunctions(this.db);
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  prepare(sql: string) {
    return this.db.prepare(sql);
  }

  run(sql: string, params: SqlValue[] = []): void {
    this.db.prepare(sql).run(...params);
  }

  get<T extends SqlRow = SqlRow>(sql: string, params: SqlValue[] = []): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  all<T extends SqlRow = SqlRow>(sql: string, params: SqlValue[] = []): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
