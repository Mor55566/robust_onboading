import { DashboardShell } from "@/components/dashboard-shell";
import { PropertySettingsPanel } from "@/components/property-settings-panel";
import { getDictionary } from "@/i18n/get-dictionary";
import { requireSuperAdmin } from "@/lib/auth";

export default async function PropertySettingsPage() {
  const [user, dict] = await Promise.all([requireSuperAdmin(), getDictionary()]);

  return (
    <DashboardShell
      dict={dict}
      user={user}
      active="property-settings"
      title={dict.propertySettings.title}
      subtitle={dict.propertySettings.subtitle}
    >
      <PropertySettingsPanel dict={dict} />
    </DashboardShell>
  );
}
