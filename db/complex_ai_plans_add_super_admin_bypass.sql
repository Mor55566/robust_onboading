-- Run once on AGENTS_DATABASE_URL (the agents database, NOT DATABASE_URL),
-- as a role that owns public.complex_ai_plans (neondb_owner), not app_user.
-- Requires Agent-engine's db/ai_usage_billing.sql to be applied already.
--
-- The "AI package" (חבילת ה-AI) of a complex is a live row (status 'active'
-- or 'blocked') in public.complex_ai_plans - with_robust_app's
-- complexHasAiPackage() (src/lib/ai-usage.ts) reads it through the
-- complex_ai_usage_current view. This app's property settings page
-- (/property-settings, src/app/actions/property-settings.ts) lets a
-- super_admin turn it on (INSERT an 'active' row on the 'standard' plan) or
-- off (UPDATE the live row to 'cancelled').
--
-- app_user already has SELECT/INSERT/UPDATE grants on the table, but RLS is
-- FORCED with only complex_ai_plans_select_scoped, which is keyed on
-- app.user_complex_ids - a super_admin usually has no per-complex grants, so
-- they can neither read nor write the row. Same super_admin bypass as
-- db/tasks_add_super_admin_bypass.sql and the other *_super_admin_bypass
-- files. Nobody else gets write access.

BEGIN;

DROP POLICY IF EXISTS complex_ai_plans_select_super_admin ON public.complex_ai_plans;
CREATE POLICY complex_ai_plans_select_super_admin ON public.complex_ai_plans
  FOR SELECT
  USING (current_setting('app.user_role', true) = 'super_admin');

DROP POLICY IF EXISTS complex_ai_plans_insert_super_admin ON public.complex_ai_plans;
CREATE POLICY complex_ai_plans_insert_super_admin ON public.complex_ai_plans
  FOR INSERT
  WITH CHECK (current_setting('app.user_role', true) = 'super_admin');

DROP POLICY IF EXISTS complex_ai_plans_update_super_admin ON public.complex_ai_plans;
CREATE POLICY complex_ai_plans_update_super_admin ON public.complex_ai_plans
  FOR UPDATE
  USING (current_setting('app.user_role', true) = 'super_admin')
  WITH CHECK (current_setting('app.user_role', true) = 'super_admin');

COMMIT;
