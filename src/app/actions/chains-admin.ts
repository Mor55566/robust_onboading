"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { sql } from "@/lib/db";
import { grantChainUsersAccessToNewComplex } from "@/lib/chain-permissions";
import { getDictionary } from "@/i18n/get-dictionary";

const moveSchema = z.object({
  complexId: z.string().uuid(),
  chainId: z.string().uuid().nullable(),
});

/** Moves a complex under another chain (or out of any chain when chainId is null). */
export async function moveComplexToChainAction(
  complexId: string,
  chainId: string | null,
): Promise<{ error?: string }> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") return { error: dict.errors.unauthorized };

  const parsed = moveSchema.safeParse({ complexId, chainId });
  if (!parsed.success) return { error: dict.errors.invalidInput };

  if (parsed.data.chainId) {
    const chain = await sql`SELECT id FROM chains WHERE id = ${parsed.data.chainId} LIMIT 1`;
    if (chain.length === 0) return { error: dict.errors.invalidInput };
  }

  const updated = await sql`
    UPDATE complexes SET chain_id = ${parsed.data.chainId}
    WHERE id = ${parsed.data.complexId}
    RETURNING id
  `;
  if (updated.length === 0) return { error: dict.admin.complexNotFound };

  // Users holding a permission on the new chain get access to the moved complex
  // (idempotent, best effort). Access from the old chain is left untouched.
  if (parsed.data.chainId) {
    await grantChainUsersAccessToNewComplex(parsed.data.complexId, parsed.data.chainId);
  }

  revalidatePath("/complexes");
  return {};
}
