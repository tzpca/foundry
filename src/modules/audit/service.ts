import { isoNow, type Clock } from "../../clock.js";
import { newId } from "../../ids.js";
import type { SqliteDb } from "../../db/sqlite.js";

export function writeAudit(
  db: SqliteDb,
  clock: Clock,
  input: {
    actorUserId: string | null;
    action: string;
    targetType: string;
    targetId: string | null;
    summary: string;
  },
): void {
  db.run(
    "INSERT INTO audit_events (id, actor_user_id, action, target_type, target_id, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [newId(), input.actorUserId, input.action, input.targetType, input.targetId, input.summary, isoNow(clock)],
  );
}

export function listAuditEvents(db: SqliteDb, limit: number, offset: number) {
  const total = Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_events")?.n ?? 0);
  const items = db.all(
    "SELECT id, actor_user_id, action, target_type, target_id, summary, created_at FROM audit_events ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
    [limit, offset],
  );
  return { items, total, limit, offset };
}
