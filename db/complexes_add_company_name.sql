-- The complex's company name as registered with the Companies Registrar,
-- picked in the suppliers tab (src/app/actions/suppliers.ts). Nullable, so
-- nothing else that reads or writes complexes is affected. Updating it is
-- already covered by the complexes_update_admin policy.
--
-- Run once as the database owner (the Neon SQL editor works). Safe to re-run.

BEGIN;

ALTER TABLE public.complexes
  ADD COLUMN IF NOT EXISTS company_name text NULL;

-- The complexes linked on 2026-12-30, before the name was saved (taken from
-- the server log). Only fills empty values.
SELECT set_config('app.user_role', 'super_admin', true);

UPDATE public.complexes c
SET company_name = v.company_name
FROM (VALUES
  ('9a176485-8e8f-4717-95fc-99113a458a8d'::uuid, 'סי.בי.אר.אי בזל פ"ת בע"מ'),          -- בזל פתח תקווה
  ('31806e25-d658-4482-a780-64c79da8161c'::uuid, 'רמות אלייד סיב פארק בע"מ'),          -- אלייד פארק סיב
  ('91f60273-cd8d-4820-a3d4-c382f5db44a9'::uuid, 'מגדל לנדמרק ניהול בע"מ'),            -- לנדמרק
  ('081556d1-6d6c-4139-8b29-6c40f6fda5ba'::uuid, 'רמות סונול בע"מ'),                   -- מגדל סונול
  ('a6cff0e8-1f6e-415b-a91a-129785d7c9fe'::uuid, 'רמות מגדל היובל'),                   -- מגדל היובל
  ('c4c85637-4085-4761-8a4e-3ef08b0eacb5'::uuid, 'רמות בנייני רובינשטיין בע"מ'),       -- TOU Towers
  ('64b8ecb1-3bdf-4d66-acd9-e77155239efc'::uuid, 'רמות רובינשטיין בע"מ')               -- בית רובינשטיין
) AS v(id, company_name)
WHERE c.id = v.id AND c.company_name IS NULL;

COMMIT;
