"use server";

// Suppliers tab (CBRE only): links a complex to the suppliers of its company
// in the Priority report. Writes the same rows with_robust_app's
// linkChainSupplierAction does (its src/app/actions/suppliers.ts): a
// public.suppliers row per site, pointing at the chain catalog
// (public.chain_suppliers). Suppliers missing from the catalog are added to it.
// The picked company is saved on complexes.company_name
// (db/complexes_add_company_name.sql).

import * as Sentry from "@sentry/nextjs";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { companySuppliers } from "@/lib/cbre-suppliers";
import { CBRE_CHAIN_ID } from "@/lib/constants";
import { sql } from "@/lib/db";
import { getDictionary } from "@/i18n/get-dictionary";

export type SupplierSummary = {
  /** Suppliers the report lists for the company. */
  total: number;
  /** Already on the complex, or removed from it by hand (not brought back). */
  existing: number;
  /** Inactive, payment blocked or internal billing (133-1) in the catalog. */
  blocked: number;
  /** Still to be linked. */
  toLink: number;
};

const inputSchema = z.object({
  complexId: z.string().uuid(),
  company: z.string().min(1).max(200),
});

async function context(input: z.input<typeof inputSchema>) {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") return { dict, error: dict.errors.unauthorized } as const;
  const parsed = inputSchema.safeParse(input);
  const suppliers = parsed.success ? companySuppliers(parsed.data.company) : null;
  if (!parsed.success || !suppliers) return { dict, error: dict.errors.invalidInput } as const;
  const { complexId } = parsed.data;
  const [complex] = await sql`SELECT chain_id FROM complexes WHERE id = ${complexId}::uuid`;
  if (complex?.chain_id !== CBRE_CHAIN_ID) return { dict, error: dict.suppliersTab.cbreOnly } as const;
  return { dict, user, complexId, company: parsed.data.company, suppliers } as const;
}

async function summarize(complexId: string, suppliersJson: string): Promise<SupplierSummary> {
  const [row] = await sql`
    WITH wanted AS (
      SELECT r.supplier_number
      FROM jsonb_to_recordset(${suppliersJson}::jsonb) AS r(supplier_number text)
    ),
    state AS (
      SELECT
        EXISTS (
          SELECT 1 FROM suppliers s
          WHERE s.complex_id = ${complexId}::uuid AND s.chain_supplier_id = cs.id
        ) AS existing,
        cs.id IS NOT NULL AND (
          cs.status <> 'active' OR EXISTS (
            SELECT 1 FROM chain_supplier_classification_links l
            JOIN chain_supplier_classifications k ON k.id = l.classification_id
            WHERE l.chain_supplier_id = cs.id AND k.code = '133-1'
          )
        ) AS blocked
      FROM wanted w
      LEFT JOIN chain_suppliers cs
        ON cs.chain_id = ${CBRE_CHAIN_ID}::uuid AND cs.supplier_number = w.supplier_number
    )
    SELECT
      count(*)::int AS total,
      count(*) FILTER (WHERE existing)::int AS existing,
      count(*) FILTER (WHERE NOT existing AND blocked)::int AS blocked
    FROM state
  `;
  const total = Number(row.total);
  const existing = Number(row.existing);
  const blocked = Number(row.blocked);
  return { total, existing, blocked, toLink: total - existing - blocked };
}

/** The company saved on the complex, if any. */
export async function getComplexCompanyAction(complexId: string): Promise<{ company: string | null }> {
  const user = await requireUser();
  if (user.role !== "super_admin" || !z.string().uuid().safeParse(complexId).success) {
    return { company: null };
  }
  // to_jsonb: no error before db/complexes_add_company_name.sql is applied.
  const [row] = await sql`
    SELECT to_jsonb(c) ->> 'company_name' AS company_name
    FROM complexes c WHERE c.id = ${complexId}::uuid
  `;
  return { company: (row?.company_name as string | null) ?? null };
}

export async function previewCompanySuppliersAction(input: {
  complexId: string;
  company: string;
}): Promise<{ error?: string; summary?: SupplierSummary }> {
  const ctx = await context(input);
  if ("error" in ctx) return { error: ctx.error };
  try {
    return { summary: await summarize(ctx.complexId, JSON.stringify(ctx.suppliers)) };
  } catch (error) {
    console.error("previewCompanySuppliersAction", error);
    Sentry.captureException(error);
    return { error: ctx.dict.errors.databaseUnavailable };
  }
}

export async function linkCompanySuppliersAction(input: {
  complexId: string;
  company: string;
}): Promise<{ error?: string; linked?: number; summary?: SupplierSummary }> {
  const ctx = await context(input);
  if ("error" in ctx) return { error: ctx.error };
  const { complexId, user } = ctx;
  const suppliersJson = JSON.stringify(ctx.suppliers);

  try {
    const before = await summarize(complexId, suppliersJson);
    // One transaction, in order: each statement sees the one before it.
    await sql.transaction([
      sql`UPDATE complexes SET company_name = ${ctx.company} WHERE id = ${complexId}::uuid`,
      // Never overwrites a catalog row: the chain's own import is richer.
      sql`
        INSERT INTO chain_suppliers (chain_id, supplier_number, name)
        SELECT ${CBRE_CHAIN_ID}::uuid, r.supplier_number, r.name
        FROM jsonb_to_recordset(${suppliersJson}::jsonb) AS r(supplier_number text, name text)
        ON CONFLICT (chain_id, supplier_number) DO NOTHING
      `,
      // A supplier already typed in on the site under the same name is linked,
      // not duplicated (one card per catalog supplier and vice versa).
      sql`
        WITH picked AS (
          SELECT cs.id, lower(btrim(coalesce(cs.display_name, cs.name))) AS key
          FROM jsonb_to_recordset(${suppliersJson}::jsonb) AS r(supplier_number text)
          JOIN chain_suppliers cs
            ON cs.chain_id = ${CBRE_CHAIN_ID}::uuid AND cs.supplier_number = r.supplier_number
          WHERE cs.status = 'active'
            AND NOT EXISTS (
              SELECT 1 FROM suppliers s
              WHERE s.complex_id = ${complexId}::uuid AND s.chain_supplier_id = cs.id
            )
        ),
        first_picked AS (
          SELECT DISTINCT ON (key) id, key FROM picked ORDER BY key, id
        ),
        manual AS (
          SELECT DISTINCT ON (lower(btrim(name))) id, lower(btrim(name)) AS key
          FROM suppliers
          WHERE complex_id = ${complexId}::uuid AND chain_supplier_id IS NULL AND is_hidden = false
          ORDER BY lower(btrim(name)), created_at
        )
        UPDATE suppliers SET chain_supplier_id = p.id
        FROM manual m
        JOIN first_picked p ON p.key = m.key
        WHERE suppliers.id = m.id
      `,
      sql`
        INSERT INTO suppliers (
          complex_id, name, activity_fields, email, phone, created_by_user_id, chain_supplier_id
        )
        SELECT
          ${complexId}::uuid,
          coalesce(cs.display_name, cs.name),
          ARRAY(
            SELECT k.name FROM chain_supplier_classification_links l
            JOIN chain_supplier_classifications k ON k.id = l.classification_id
            WHERE l.chain_supplier_id = cs.id ORDER BY k.code
          ),
          coalesce(cs.email_override, cs.email),
          coalesce(cs.phone_override, cs.phone),
          ${user.id}::uuid,
          cs.id
        FROM jsonb_to_recordset(${suppliersJson}::jsonb) AS r(supplier_number text)
        JOIN chain_suppliers cs
          ON cs.chain_id = ${CBRE_CHAIN_ID}::uuid AND cs.supplier_number = r.supplier_number
        WHERE cs.status = 'active'
          AND NOT EXISTS (
            SELECT 1 FROM chain_supplier_classification_links l
            JOIN chain_supplier_classifications k ON k.id = l.classification_id
            WHERE l.chain_supplier_id = cs.id AND k.code = '133-1'
          )
          AND NOT EXISTS (
            SELECT 1 FROM suppliers s
            WHERE s.complex_id = ${complexId}::uuid AND s.chain_supplier_id = cs.id
          )
      `,
    ]);
    const summary = await summarize(complexId, suppliersJson);
    return { linked: summary.existing - before.existing, summary };
  } catch (error) {
    // 42703: the column is not there yet, so nothing was written.
    if ((error as { code?: unknown } | null)?.code === "42703") {
      return { error: ctx.dict.suppliersTab.migrationRequired };
    }
    console.error("linkCompanySuppliersAction", error);
    Sentry.captureException(error);
    return { error: ctx.dict.errors.databaseUnavailable };
  }
}
