import { ComplexProvider } from "@/components/complex-context";
import { requireSuperAdmin } from "@/lib/auth";
import { sql } from "@/lib/db";

// The create-complex server action runs under this layout and, for CBRE, waits
// on robust_form copying ~19 forms (can take over a minute). Default limits would cut it off.
export const maxDuration = 300;

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await requireSuperAdmin();

  const [complexRows, chainRows] = await Promise.all([
    sql`SELECT id, name, under_construction, chain_id FROM complexes ORDER BY name ASC`,
    sql`SELECT id, name FROM chains ORDER BY name ASC`,
  ]);

  return (
    <ComplexProvider
      initialComplexes={complexRows.map((row) => ({
        id: row.id as string,
        name: row.name as string,
        underConstruction: row.under_construction === true,
        chainId: row.chain_id as string | null,
      }))}
      initialChains={chainRows.map((row) => ({
        id: row.id as string,
        name: row.name as string,
      }))}
    >
      {children}
    </ComplexProvider>
  );
}
