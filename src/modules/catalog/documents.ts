import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isoNow, type Clock } from "../../clock.js";
import { sha256Hex } from "../../crypto.js";
import type { SqliteDb } from "../../db/sqlite.js";
import { AppError } from "../../errors.js";
import { newId, newStorageKey } from "../../ids.js";
import { writeAudit } from "../audit/service.js";

const MAX_BYTES = 20 * 1024 * 1024;

const TYPES: Record<
  string,
  { ext: string[]; contentType: string; cad: boolean; magic?: (buf: Buffer) => boolean }
> = {
  pdf: {
    ext: [".pdf"],
    contentType: "application/pdf",
    cad: false,
    magic: (buf) => buf.subarray(0, 4).toString("utf8") === "%PDF",
  },
  png: {
    ext: [".png"],
    contentType: "image/png",
    cad: false,
    magic: (buf) => buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47,
  },
  jpeg: {
    ext: [".jpg", ".jpeg"],
    contentType: "image/jpeg",
    cad: false,
    magic: (buf) => buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff,
  },
  dxf: { ext: [".dxf"], contentType: "application/dxf", cad: true },
  dwg: {
    ext: [".dwg"],
    contentType: "application/acad",
    cad: true,
    magic: (buf) => buf.subarray(0, 4).toString("utf8").startsWith("AC10"),
  },
  step: {
    ext: [".step", ".stp"],
    contentType: "application/step",
    cad: true,
    magic: (buf) => buf.subarray(0, 12).toString("utf8").includes("ISO-10303-21") || buf.toString("utf8").includes("ISO-10303-21"),
  },
};

function sanitizeFilename(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 180) || "document";
}

function detect(filename: string, buf: Buffer) {
  const lower = filename.toLowerCase();
  for (const spec of Object.values(TYPES)) {
    if (!spec.ext.some((ext) => lower.endsWith(ext))) continue;
    if (spec.magic && !spec.magic(buf)) {
      throw new AppError(400, "mismatched_file", "File contents do not match the declared type.");
    }
    return spec;
  }
  throw new AppError(400, "disallowed_file", "File type is not allowed.");
}

export function saveDocument(
  db: SqliteDb,
  clock: Clock,
  fileRoot: string,
  input: {
    skuId: string;
    kind: "spec_sheet" | "sds" | "cad" | "other";
    title: string;
    filename: string;
    bytes: Buffer;
    actorUserId: string | null;
  },
) {
  const sku = db.get("SELECT id FROM skus WHERE id = ?", [input.skuId]);
  if (!sku) throw new AppError(404, "not_found", "SKU not found.");
  if (input.bytes.length > MAX_BYTES) throw new AppError(400, "file_too_large", "File exceeds 20 MiB.");
  const spec = detect(input.filename, input.bytes);
  const ext = spec.ext.find((item) => input.filename.toLowerCase().endsWith(item)) ?? spec.ext[0]!;
  const storageKey = newStorageKey(ext);
  mkdirSync(fileRoot, { recursive: true });
  writeFileSync(join(fileRoot, storageKey), input.bytes);
  const id = newId();
  db.run(
    `INSERT INTO sku_documents
      (id, sku_id, kind, title, original_filename, storage_key, content_type, byte_size, sha256, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.skuId,
      input.kind,
      input.title.trim(),
      sanitizeFilename(input.filename),
      storageKey,
      spec.contentType,
      input.bytes.length,
      sha256Hex(input.bytes),
      input.actorUserId,
      isoNow(clock),
    ],
  );
  writeAudit(db, clock, {
    actorUserId: input.actorUserId,
    action: "document.upload",
    targetType: "document",
    targetId: id,
    summary: `Uploaded document ${sanitizeFilename(input.filename)}`,
  });
  return db.get("SELECT * FROM sku_documents WHERE id = ?", [id]);
}

export function loadDocument(db: SqliteDb, fileRoot: string, documentId: string) {
  const row = db.get<{
    id: string;
    storage_key: string;
    content_type: string;
    original_filename: string;
    kind: string;
  }>("SELECT id, storage_key, content_type, original_filename, kind FROM sku_documents WHERE id = ?", [documentId]);
  if (!row) throw new AppError(404, "not_found", "Document not found.");
  const bytes = readFileSync(join(fileRoot, row.storage_key));
  const cad = row.kind === "cad" || row.content_type.includes("dxf") || row.content_type.includes("acad") || row.content_type.includes("step");
  return { row, bytes, cad };
}

export function listSkuDocuments(db: SqliteDb, skuId: string) {
  return db.all(
    "SELECT id, sku_id, kind, title, original_filename, content_type, byte_size, created_at FROM sku_documents WHERE sku_id = ? ORDER BY created_at",
    [skuId],
  );
}
