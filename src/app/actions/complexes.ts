"use server";

// New for robust_onboading — with_robust_app has no complex-creation action
// at all (only updateComplexAction, which edits an existing row; see
// src/app/actions/admin.ts). Modeled on the closest existing pattern,
// createChainAction in with_robust_app's src/app/actions/chains.ts (same
// auth/validation shape), plus src/lib/agents-db.ts's new
// seedDefaultAgentsForComplex for the "copy default agents" step.

import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { sql } from "@/lib/db";
import { seedDefaultAgentsForComplex } from "@/lib/agents-db";
import { seedDefaultCategoriesForComplex } from "@/lib/default-categories";
import { seedFormsForComplex } from "@/lib/forms-seed";
import { grantChainUsersAccessToNewComplex } from "@/lib/chain-permissions";
import { getDictionary } from "@/i18n/get-dictionary";

export type CreateComplexState = {
  error?: string;
  complex?: { id: string; name: string };
  building?: { id: string; name: string };
  seededAgents?: number;
  seededCategories?: number;
  seededForms?: number;
};

const createComplexSchema = z.object({
  name: z.string().trim().min(1),
  address: z.string().trim().optional(),
  squareMeters: z.string().trim().optional(),
  chainId: z.string().trim().optional(),
  buildingName: z.string().trim().min(1),
  buildingAddress: z.string().trim().optional(),
});

export async function createComplexAction(
  _prev: CreateComplexState,
  formData: FormData,
): Promise<CreateComplexState> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }

  const parsed = createComplexSchema.safeParse({
    name: formData.get("name"),
    address: formData.get("address") ?? undefined,
    squareMeters: formData.get("square_meters") ?? undefined,
    chainId: formData.get("chain_id") ?? undefined,
    buildingName: formData.get("building_name"),
    buildingAddress: formData.get("building_address") ?? undefined,
  });
  if (!parsed.success) {
    return { error: dict.errors.nameRequired };
  }

  let squareMeters: number | null = null;
  if (parsed.data.squareMeters) {
    const value = Number(parsed.data.squareMeters);
    if (!Number.isFinite(value) || value < 0) {
      return { error: dict.errors.invalidInput };
    }
    squareMeters = value;
  }

  // The chain must be chosen explicitly: "none" means no chain, an empty
  // value means the user never picked one.
  const rawChainId = parsed.data.chainId ?? "";
  if (!rawChainId) {
    return { error: dict.errors.invalidChain };
  }
  const chainId = rawChainId === "none" ? null : rawChainId;
  if (chainId) {
    const parsedChainId = z.string().uuid().safeParse(chainId);
    if (!parsedChainId.success) {
      return { error: dict.errors.invalidInput };
    }
  }

  // Every complex must start with at least one building. Both rows are
  // inserted in a single statement so a failure never leaves an empty complex.
  const rows = await sql`
    WITH new_complex AS (
      INSERT INTO complexes (name, address, square_meters, chain_id)
      VALUES (
        ${parsed.data.name},
        ${parsed.data.address || null},
        ${squareMeters},
        ${chainId}
      )
      RETURNING id, name
    ),
    new_building AS (
      INSERT INTO buildings (name, address, complex_id, sort_order)
      SELECT ${parsed.data.buildingName}, ${parsed.data.buildingAddress || null}, id, 0
      FROM new_complex
      RETURNING id, name
    )
    SELECT
      new_complex.id,
      new_complex.name,
      new_building.id AS building_id,
      new_building.name AS building_name
    FROM new_complex, new_building
  `;
  const row = rows[0];
  const complexId = row.id as string;
  const complexName = row.name as string;
  const building = { id: row.building_id as string, name: row.building_name as string };

  if (chainId) {
    await grantChainUsersAccessToNewComplex(complexId, chainId);
  }

  let seededAgents = 0;
  try {
    seededAgents = await seedDefaultAgentsForComplex(complexId, chainId, user.id);
  } catch (error) {
    console.error("seedDefaultAgentsForComplex failed:", error);
  }

  let seededCategories = 0;
  try {
    seededCategories = await seedDefaultCategoriesForComplex(complexId);
  } catch (error) {
    console.error("seedDefaultCategoriesForComplex failed:", error);
  }

  // Forms are copied from the template complex by robust_form, best-effort
  // like the other seeds: a failure never undoes the new complex.
  let seededForms = 0;
  try {
    seededForms = await seedFormsForComplex(complexId, complexName, user.id);
  } catch (error) {
    console.error("seedFormsForComplex failed:", error);
  }

  return {
    complex: { id: complexId, name: complexName },
    building,
    seededAgents,
    seededCategories,
    seededForms,
  };
}
