import { DashboardShell } from "@/components/dashboard-shell";
import { SuppliersPanel } from "@/components/suppliers-panel";
import { getDictionary } from "@/i18n/get-dictionary";
import { requireSuperAdmin } from "@/lib/auth";
import { listSupplierCompanies } from "@/lib/cbre-suppliers";

export default async function SuppliersPage() {
  const [user, dict] = await Promise.all([requireSuperAdmin(), getDictionary()]);

  return (
    <DashboardShell
      dict={dict}
      user={user}
      active="suppliers"
      title={dict.suppliersTab.title}
      subtitle={dict.suppliersTab.subtitle}
    >
      <SuppliersPanel dict={dict} companies={listSupplierCompanies()} />
    </DashboardShell>
  );
}
