import { ComplexesChainsBoard } from "@/components/complexes-chains-board";
import { DashboardShell } from "@/components/dashboard-shell";
import { getDictionary } from "@/i18n/get-dictionary";
import { requireSuperAdmin } from "@/lib/auth";
import { sql } from "@/lib/db";

export default async function ComplexesPage() {
  const [user, dict, complexRows, chainRows] = await Promise.all([
    requireSuperAdmin(),
    getDictionary(),
    sql`SELECT id, name, chain_id FROM complexes ORDER BY name ASC`,
    sql`SELECT id, name FROM chains ORDER BY name ASC`,
  ]);

  return (
    <DashboardShell
      dict={dict}
      user={user}
      active="complexes"
      title={dict.complexesPage.title}
      subtitle={dict.complexesPage.subtitle}
    >
      <ComplexesChainsBoard
        dict={dict}
        chains={chainRows.map((r) => ({ id: r.id as string, name: r.name as string }))}
        complexes={complexRows.map((r) => ({
          id: r.id as string,
          name: r.name as string,
          chainId: (r.chain_id as string | null) ?? null,
        }))}
      />
    </DashboardShell>
  );
}
