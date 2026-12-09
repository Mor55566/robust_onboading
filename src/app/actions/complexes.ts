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
import {
  aiPackagePoliciesInstalled,
  aiPlanIsActive,
  enableAiPackage,
  listActiveAiPlans,
  type AiPlanOption,
} from "@/lib/ai-package";
import { getDictionary } from "@/i18n/get-dictionary";

export type CreateComplexState = {
  error?: string;
  complex?: { id: string; name: string };
  building?: { id: string; name: string };
  seededAgents?: number;
  seededCategories?: number;
  seededForms?: number;
  /** A CBRE complex was created but copying its forms failed. */
  formsError?: string;
  aiPackageEnabled?: boolean;
  /** The complex was created but turning its AI package on failed. */
  aiPackageError?: string;
};

const createComplexSchema = z.object({
  name: z.string().trim().min(1),
  address: z.string().trim().optional(),
  squareMeters: z.string().trim().optional(),
  chainId: z.string().trim().optional(),
  buildingName: z.string().trim().min(1),
  buildingAddress: z.string().trim().optional(),
  aiPackage: z.string().optional(),
});

/** Only complexes in the CBRE chain start with the template complex's forms. */
const CBRE_CHAIN_ID = "c152d9c1-cf5b-400b-a33a-0d35ee12391f";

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
    aiPackage: formData.get("ai_package") ?? undefined,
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

  // The AI package choice is required: "none" or the id of an ai_plans row,
  // never left blank.
  const aiPackageAnswer = parsed.data.aiPackage ?? "";
  if (!aiPackageAnswer) {
    return { error: dict.errors.aiPackageRequired };
  }
  const aiPlanId = aiPackageAnswer === "none" ? null : aiPackageAnswer;
  if (aiPlanId && !z.string().uuid().safeParse(aiPlanId).success) {
    return { error: dict.errors.invalidInput };
  }

  // Check up front that the package can be turned on, so a "yes" that would
  // fail never leaves a new complex without it.
  if (aiPlanId) {
    try {
      if (!(await aiPackagePoliciesInstalled())) {
        return { error: dict.propertySettings.migrationRequired };
      }
      if (!(await aiPlanIsActive(aiPlanId))) {
        return { error: dict.propertySettings.planMissing };
      }
    } catch (error) {
      console.error("AI package pre-check failed:", error);
      return { error: dict.errors.databaseUnavailable };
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

  // CBRE complexes get the template complex's forms, copied by robust_form.
  // A failure never undoes the new complex, but it is reported back so it
  // isn't missed.
  let seededForms = 0;
  let formsError: string | undefined;
  if (chainId === CBRE_CHAIN_ID) {
    try {
      seededForms = await seedFormsForComplex(complexId, complexName, user.id);
      if (seededForms === 0) formsError = "no forms were copied";
    } catch (error) {
      console.error("seedFormsForComplex failed:", error);
      formsError = error instanceof Error ? error.message : String(error);
    }
  }

  let aiPackageEnabled = false;
  let aiPackageError: string | undefined;
  if (aiPlanId) {
    try {
      aiPackageEnabled = await enableAiPackage(complexId, user.id, aiPlanId);
      if (!aiPackageEnabled) aiPackageError = dict.propertySettings.planMissing;
    } catch (error) {
      console.error("enableAiPackage failed:", error);
      aiPackageError = dict.errors.databaseUnavailable;
    }
  }

  return {
    complex: { id: complexId, name: complexName },
    building,
    seededAgents,
    seededCategories,
    seededForms,
    formsError,
    aiPackageEnabled,
    aiPackageError,
  };
}

/** The active AI plans (agents database's ai_plans) for the new-complex form. */
export async function listAiPlansAction(): Promise<{ error?: string; plans?: AiPlanOption[] }> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") return { error: dict.errors.unauthorized };
  try {
    return { plans: await listActiveAiPlans() };
  } catch (error) {
    console.error("listAiPlansAction", error);
    return { error: dict.errors.databaseUnavailable };
  }
}
