import "server-only";

// Shared by the property settings page (setAiPackageAction) and the
// new-complex flow (createComplexAction): the AI package is a live row
// (status 'active' or 'blocked') in the agents database's
// public.complex_ai_plans. Writing it needs
// db/complex_ai_plans_add_super_admin_bypass.sql on AGENTS_DATABASE_URL.

import { agentsSql } from "@/lib/agents-db";

/** The plan a new AI package starts on (Agent-engine's db/ai_usage_billing.sql). */
export const DEFAULT_AI_PLAN = "standard";

/**
 * Without the super_admin policies a super_admin's SELECT silently returns
 * no rows (looks like "no AI package") and every write is rejected, so
 * callers check for them up front.
 */
export async function aiPackagePoliciesInstalled(): Promise<boolean> {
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

/**
 * Turns the AI package on: a new 'active' row on the given plan (the
 * standard plan when none is given). A live
 * row that already exists (even a manually 'blocked' one) is left as it is.
 * Returns false when the standard plan is missing, so nothing could be added.
 */
export async function enableAiPackage(
  complexId: string,
  userId: string,
  planId?: string,
): Promise<boolean> {
  const inserted = await agentsSql`
    INSERT INTO complex_ai_plans (complex_id, plan_id, status, created_by)
    SELECT ${complexId}, id, 'active', ${userId}
    FROM ai_plans
    WHERE is_active
      AND (${planId ?? null}::uuid IS NULL AND name = ${DEFAULT_AI_PLAN} OR id = ${planId ?? null}::uuid)
    ON CONFLICT (complex_id) WHERE status IN ('active', 'blocked') DO NOTHING
    RETURNING id
  `;
  if (inserted.length > 0) return true;
  const live = await agentsSql`
    SELECT 1 FROM complex_ai_plans
    WHERE complex_id = ${complexId} AND status IN ('active', 'blocked')
    LIMIT 1
  `;
  return live.length > 0;
}

/** Whether the standard plan exists, so enableAiPackage can succeed. */
export async function defaultAiPlanExists(): Promise<boolean> {
  const rows = await agentsSql`
    SELECT 1 FROM ai_plans WHERE name = ${DEFAULT_AI_PLAN} AND is_active LIMIT 1
  `;
  return rows.length > 0;
}

export type AiPlanOption = {
  id: string;
  name: string;
  priceUsd: number;
  aiBudgetUsd: number;
  aiCredits: number | null;
  period: string;
};

/** The active plans a complex can be put on, cheapest first. */
export async function listActiveAiPlans(): Promise<AiPlanOption[]> {
  const rows = await agentsSql`
    SELECT id, name, price_usd, ai_budget_usd, ai_credits, period
    FROM ai_plans
    WHERE is_active
    ORDER BY price_usd ASC, name ASC
  `;
  return rows.map((row) => ({
    id: row.id as string,
    name: row.name as string,
    priceUsd: Number(row.price_usd),
    aiBudgetUsd: Number(row.ai_budget_usd),
    aiCredits: row.ai_credits == null ? null : Number(row.ai_credits),
    period: row.period as string,
  }));
}

/** Whether the given plan exists and is active. */
export async function aiPlanIsActive(planId: string): Promise<boolean> {
  const rows = await agentsSql`SELECT 1 FROM ai_plans WHERE id = ${planId} AND is_active LIMIT 1`;
  return rows.length > 0;
}
