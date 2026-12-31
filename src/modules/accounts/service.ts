import { isoNow, type Clock } from "../../clock.js";
import type { SqliteDb } from "../../db/sqlite.js";
import { AppError } from "../../errors.js";
import { newId } from "../../ids.js";
import { writeAudit } from "../audit/service.js";

export type CompanyInput = {
  accountNumber: string;
  name: string;
  status?: "active" | "inactive";
  defaultPaymentTermsCode?: string | null;
};

export function listCompanies(db: SqliteDb, limit: number, offset: number) {
  const total = Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM companies")?.n ?? 0);
  const items = db.all("SELECT * FROM companies ORDER BY name LIMIT ? OFFSET ?", [limit, offset]);
  return { items, total, limit, offset };
}

export function getCompany(db: SqliteDb, id: string) {
  return db.get("SELECT * FROM companies WHERE id = ?", [id]);
}

export function createCompany(db: SqliteDb, clock: Clock, input: CompanyInput, actorUserId: string | null) {
  const id = newId();
  const now = isoNow(clock);
  try {
    db.run(
      `INSERT INTO companies (id, account_number, name, status, default_payment_terms_code, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.accountNumber.trim(),
        input.name.trim(),
        input.status ?? "active",
        input.defaultPaymentTermsCode ?? null,
        now,
        now,
      ],
    );
  } catch {
    throw new AppError(409, "duplicate_account", "Account number already exists.");
  }
  writeAudit(db, clock, {
    actorUserId,
    action: "company.create",
    targetType: "company",
    targetId: id,
    summary: `Created company ${input.accountNumber}`,
  });
  return getCompany(db, id);
}

export function updateCompany(
  db: SqliteDb,
  clock: Clock,
  id: string,
  input: Partial<CompanyInput>,
  actorUserId: string | null,
) {
  const existing = getCompany(db, id);
  if (!existing) throw new AppError(404, "not_found", "Company not found.");
  db.run(
    `UPDATE companies SET account_number = ?, name = ?, status = ?, default_payment_terms_code = ?, updated_at = ? WHERE id = ?`,
    [
      input.accountNumber ?? String(existing.account_number),
      input.name ?? String(existing.name),
      input.status ?? String(existing.status),
      input.defaultPaymentTermsCode === undefined
        ? (existing.default_payment_terms_code as string | null)
        : input.defaultPaymentTermsCode,
      isoNow(clock),
      id,
    ],
  );
  writeAudit(db, clock, {
    actorUserId,
    action: "company.update",
    targetType: "company",
    targetId: id,
    summary: "Updated company",
  });
  return getCompany(db, id);
}

export function listLocations(db: SqliteDb, companyId: string, activeOnly = false) {
  if (activeOnly) {
    return db.all("SELECT * FROM company_locations WHERE company_id = ? AND status = 'active' ORDER BY code", [companyId]);
  }
  return db.all("SELECT * FROM company_locations WHERE company_id = ? ORDER BY code", [companyId]);
}

export function getLocation(db: SqliteDb, id: string) {
  return db.get("SELECT * FROM company_locations WHERE id = ?", [id]);
}

export function createLocation(
  db: SqliteDb,
  clock: Clock,
  companyId: string,
  input: {
    kind: "branch" | "job_site";
    code: string;
    name: string;
    addressLine1: string;
    addressLine2?: string | null;
    city: string;
    region: string;
    postalCode: string;
    country: string;
    status?: "active" | "inactive";
  },
  actorUserId: string | null,
) {
  if (!getCompany(db, companyId)) throw new AppError(404, "not_found", "Company not found.");
  const id = newId();
  try {
    db.run(
      `INSERT INTO company_locations
        (id, company_id, kind, code, name, address_line1, address_line2, city, region, postal_code, country, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        companyId,
        input.kind,
        input.code.trim(),
        input.name.trim(),
        input.addressLine1.trim(),
        input.addressLine2 ?? null,
        input.city.trim(),
        input.region.trim(),
        input.postalCode.trim(),
        input.country.trim(),
        input.status ?? "active",
      ],
    );
  } catch {
    throw new AppError(409, "duplicate_location", "Location code already exists for this company.");
  }
  writeAudit(db, clock, {
    actorUserId,
    action: "location.create",
    targetType: "location",
    targetId: id,
    summary: `Created location ${input.code}`,
  });
  return getLocation(db, id);
}

export function updateLocation(
  db: SqliteDb,
  clock: Clock,
  companyId: string,
  locationId: string,
  input: Record<string, unknown>,
  actorUserId: string | null,
) {
  const existing = getLocation(db, locationId);
  if (!existing || existing.company_id !== companyId) throw new AppError(404, "not_found", "Location not found.");
  db.run(
    `UPDATE company_locations SET kind = ?, code = ?, name = ?, address_line1 = ?, address_line2 = ?, city = ?, region = ?, postal_code = ?, country = ?, status = ?
     WHERE id = ?`,
    [
      String(input.kind ?? existing.kind),
      String(input.code ?? existing.code),
      String(input.name ?? existing.name),
      String(input.addressLine1 ?? existing.address_line1),
      (input.addressLine2 as string | null | undefined) ?? (existing.address_line2 as string | null),
      String(input.city ?? existing.city),
      String(input.region ?? existing.region),
      String(input.postalCode ?? existing.postal_code),
      String(input.country ?? existing.country),
      String(input.status ?? existing.status),
      locationId,
    ],
  );
  writeAudit(db, clock, {
    actorUserId,
    action: "location.update",
    targetType: "location",
    targetId: locationId,
    summary: "Updated location",
  });
  return getLocation(db, locationId);
}

export function listPaymentTerms(db: SqliteDb) {
  return db.all("SELECT code, label, net_days, sort_order FROM payment_terms ORDER BY sort_order");
}

export function listCompanyPaymentTerms(db: SqliteDb, companyId: string) {
  return db.all(
    `SELECT pt.code, pt.label, pt.net_days, pt.sort_order
     FROM company_payment_terms cpt
     JOIN payment_terms pt ON pt.code = cpt.terms_code
     WHERE cpt.company_id = ?
     ORDER BY pt.sort_order`,
    [companyId],
  );
}

export function setCompanyPaymentTerms(
  db: SqliteDb,
  clock: Clock,
  companyId: string,
  codes: string[],
  actorUserId: string | null,
) {
  if (!getCompany(db, companyId)) throw new AppError(404, "not_found", "Company not found.");
  db.transaction(() => {
    db.run("DELETE FROM company_payment_terms WHERE company_id = ?", [companyId]);
    for (const code of codes) {
      const term = db.get("SELECT code FROM payment_terms WHERE code = ?", [code]);
      if (!term) throw new AppError(400, "invalid_terms", "Unknown payment terms code.");
      db.run("INSERT INTO company_payment_terms (company_id, terms_code) VALUES (?, ?)", [companyId, code]);
    }
  });
  writeAudit(db, clock, {
    actorUserId,
    action: "company.payment_terms",
    targetType: "company",
    targetId: companyId,
    summary: "Updated allowed payment terms",
  });
  return listCompanyPaymentTerms(db, companyId);
}
