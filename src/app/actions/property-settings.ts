"use server";

// Property settings (הגדרות הנכס) for one complex. Today that is only the
// AI package (חבילת ה-AI): a live row (status 'active' or 'blocked') in the
// agents database's public.complex_ai_plans - the same row with_robust_app's
// complexHasAiPackage() (src/lib/ai-usage.ts) checks through the
// complex_ai_usage_current view. Writing it needs
// db/complex_ai_plans_add_super_admin_bypass.sql on AGENTS_DATABASE_URL.

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { sql } from "@/lib/db";
import { agentsSql } from "@/lib/agents-db";
import { getDictionary } from "@/i18n/get-dictionary";

/** The plan a new AI package starts on (Agent-engine's db/ai_usage_billing.sql). */
const DEFAULT_AI_PLAN = "standard";

export type AiPackageStatus = "active" | "blocked" | "none";

export type PropertySettings = {
  aiPackage: {
    status: AiPackageStatus;
    planName: string | null;
    since: string | null;
  };
  /** False until db/complex_ai_plans_add_super_admin_bypass.sql has been run. */
  writable: boolean;
};

const complexIdSchema = z.string().uuid();

async function requireSuperAdminAction() {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") return { dict, error: dict.errors.unauthorized } as const;
  return { dict, user } as const;
}

async function complexExists(complexId: string): Promise<boolean> {
  const rows = await sql`SELECT 1 FROM complexes WHERE id = ${complexId} LIMIT 1`;
  return rows.length > 0;
}

/**
 * Without the super_admin policies a super_admin's SELECT silently returns
 * no rows (looks like "no AI package") and every write is rejected, so the
 * page checks for them up front instead of showing a wrong "off".
 */
async function superAdminPoliciesInstalled(): Promise<boolean> {
  const rows = await agentsSql`
    SELECT count(*)::int AS n
    FROM pg_policy
    WHERE polrelid = 'public.complex_ai_plans'::regclass
      AND polname IN (
        'complex_ai_plans_select_super_admin',
        'complex_ai_plans_insert_super_admin',
        'complex_ai_plans_update_super_admin'
      )
  `;
  return (rows[0]?.n as number) === 3;
}

export async function getPropertySettingsAction(
  complexId: string,
): Promise<{ error?: string; settings?: PropertySettings }> {
  const auth = await requireSuperAdminAction();
  if ("error" in auth) return { error: auth.error };
  const parsed = complexIdSchema.safeParse(complexId);
  if (!parsed.success) return { error: auth.dict.errors.invalidInput };

  try {
    const writable = await superAdminPoliciesInstalled();
    const rows = writable
      ? await agentsSql`
          SELECT cp.status, cp.created_at, p.name AS plan_name
          FROM complex_ai_plans cp
          JOIN ai_plans p ON p.id = cp.plan_id
          WHERE cp.complex_id = ${parsed.data}
            AND cp.status IN ('active', 'blocked')
          LIMIT 1
        `
      : [];
    const row = rows[0];
    return {
      settings: {
        writable,
        aiPackage: row
          ? {
              status: row.status as AiPackageStatus,
              planName: row.plan_name as string,
              since: new Date(row.created_at as string).toISOString(),
            }
          : { status: "none", planName: null, since: null },
      },
    };
  } catch (error) {
    console.error("getPropertySettingsAction", error);
    return { error: auth.dict.errors.databaseUnavailable };
  }
}

/**
 * Turns the complex's AI package on (a new 'active' row on the standard plan;
 * a live row that already exists, even a manually 'blocked' one, is left as
 * it is) or off (the live row becomes 'cancelled', keeping its history).
 */
export async function setAiPackageAction(params: {
  complexId: string;
  enabled: boolean;
}): Promise<{ error?: string; settings?: PropertySettings }> {
  const auth = await requireSuperAdminAction();
  if ("error" in auth) return { error: auth.error };
  const parsed = z
    .object({ complexId: complexIdSchema, enabled: z.boolean() })
    .safeParse(params);
  if (!parsed.success) return { error: auth.dict.errors.invalidInput };
  const { complexId, enabled } = parsed.data;
  const copy = auth.dict.propertySettings;

  try {
    if (!(await superAdminPoliciesInstalled())) return { error: copy.migrationRequired };
    if (!(await complexExists(complexId))) return { error: auth.dict.errors.invalidInput };

    if (enabled) {
      const inserted = await agentsSql`
        INSERT INTO complex_ai_plans (complex_id, plan_id, status, created_by)
        SELECT ${complexId}, id, 'active', ${auth.user.id}
        FROM ai_plans
        WHERE name = ${DEFAULT_AI_PLAN} AND is_active
        ON CONFLICT (complex_id) WHERE status IN ('active', 'blocked') DO NOTHING
        RETURNING id
      `;
      if (inserted.length === 0) {
        const live = await agentsSql`
          SELECT 1 FROM complex_ai_plans
          WHERE complex_id = ${complexId} AND status IN ('active', 'blocked')
          LIMIT 1
        `;
        if (live.length === 0) return { error: copy.planMissing };
      }
    } else {
      await agentsSql`
        UPDATE complex_ai_plans
        SET status = 'cancelled'
        WHERE complex_id = ${complexId} AND status IN ('active', 'blocked')
      `;
    }
  } catch (error) {
    console.error("setAiPackageAction", error);
    if (error instanceof Error && /row-level security/i.test(error.message)) {
      return { error: copy.migrationRequired };
    }
    return { error: auth.dict.errors.databaseUnavailable };
  }

  revalidatePath("/property-settings");
  return getPropertySettingsAction(complexId);
}
