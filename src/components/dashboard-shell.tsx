import Link from "next/link";
import type { Dictionary } from "@/i18n/dictionaries/en";
import type { SessionUser } from "@/lib/types";
import { ComplexHeaderSelect } from "@/components/complex-header-select";
import { CopyComplexUuidButton } from "@/components/copy-complex-uuid-button";
import { LogoutButton } from "@/components/logout-button";
import { NavUploadStatusDot } from "@/components/nav-upload-status-dot";
import { SuppliersNavLink } from "@/components/suppliers-nav-link";

export type OnboardingSection =
  | "super-admin"
  | "building"
  | "scheduled-missions"
  | "documents"
  | "residents"
  | "users"
  | "suppliers";

/** Admin pages: not onboarding steps, so they get their own nav group and look. */
export type AdminSection = "user-access" | "property-settings" | "complexes";

export type DashboardSection = OnboardingSection | AdminSection;

type NavItem<K extends DashboardSection> = { key: K; href: string; label: string };

function onboardingNavItems(dict: Dictionary): NavItem<OnboardingSection>[] {
  return [
    { key: "building", href: "/building", label: dict.profile.tabBuilding },
    { key: "users", href: "/users", label: dict.profile.tabUsers },
    { key: "super-admin", href: "/super-admin", label: dict.profile.tabSuperAdmin },
    { key: "scheduled-missions", href: "/scheduled-missions", label: dict.profile.tabScheduledMissions },
    { key: "residents", href: "/residents", label: dict.profile.tabResidents },
    { key: "documents", href: "/documents", label: dict.profile.tabFiles },
  ];
}

function adminNavItems(dict: Dictionary): NavItem<AdminSection>[] {
  return [
    { key: "user-access", href: "/user-access", label: dict.userAccess.nav },
    { key: "property-settings", href: "/property-settings", label: dict.propertySettings.nav },
    { key: "complexes", href: "/complexes", label: dict.complexesPage.nav },
  ];
}

const ADMIN_SECTIONS: readonly DashboardSection[] = ["user-access", "property-settings", "complexes"];

function GearIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      aria-hidden="true"
      className={className}
    >
      <circle cx="10" cy="10" r="2.6" />
      <path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4" strokeLinecap="round" />
    </svg>
  );
}

export function DashboardShell({
  dict,
  user,
  active,
  title,
  subtitle,
  children,
}: {
  dict: Dictionary;
  user: SessionUser;
  active: DashboardSection;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  const onboardingItems = onboardingNavItems(dict);
  const adminItems = adminNavItems(dict);
  const isAdminPage = ADMIN_SECTIONS.includes(active);

  return (
    <div className="flex min-h-[100dvh]">
      <aside className="hidden w-64 shrink-0 flex-col border-l bg-[var(--surface)] lg:flex">
        <div className="flex items-center gap-2.5 border-b px-5 py-5">
          <div className="flex size-9 items-center justify-center rounded-xl bg-[var(--brand-soft)] text-sm font-bold text-[var(--brand-strong)]">
            R
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold">{dict.brand} Onboarding</p>
            <p className="truncate text-xs text-[var(--text-muted)]">אונבורדינג בניינים</p>
          </div>
        </div>
        <nav className="flex flex-1 flex-col gap-5 overflow-y-auto p-3">
          <div className="space-y-1">
            <p className="px-3 pb-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
              {dict.nav.onboardingGroup}
            </p>
            {onboardingItems.map((item) => (
              <Link
                key={item.key}
                href={item.href}
                className={`flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  item.key === active
                    ? "bg-[var(--brand-soft)] text-[var(--brand-strong)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)]"
                }`}
              >
                <span className="min-w-0 truncate">{item.label}</span>
                <NavUploadStatusDot section={item.key} />
              </Link>
            ))}
            <SuppliersNavLink
              label={dict.suppliersTab.title}
              className={`flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                active === "suppliers"
                  ? "bg-[var(--brand-soft)] text-[var(--brand-strong)]"
                  : "text-[var(--text-muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)]"
              }`}
            />
          </div>

          <div className="mt-auto space-y-1 rounded-xl border border-[var(--admin-soft)] bg-[var(--admin-soft)]/60 p-2">
            <p className="flex items-center gap-1.5 px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--admin-strong)]">
              <GearIcon className="size-3.5" />
              {dict.nav.adminGroup}
            </p>
            {adminItems.map((item) => (
              <Link
                key={item.key}
                href={item.href}
                className={`flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm font-medium transition-colors ${
                  item.key === active
                    ? "bg-[var(--admin)] text-white shadow-sm"
                    : "text-[var(--admin-strong)] hover:bg-white/70"
                }`}
              >
                <span className="min-w-0 truncate">{item.label}</span>
              </Link>
            ))}
          </div>
        </nav>
        <div className="border-t p-3">
          <div className="mb-2 truncate px-2 text-xs text-[var(--text-muted)]" dir="ltr">
            {user.email}
          </div>
          <CopyComplexUuidButton
            label={dict.profile.copyComplexUuid}
            copiedLabel={dict.profile.complexUuidCopied}
          />
          <LogoutButton label={dict.profile.logout} />
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between gap-3 border-b bg-[var(--surface)] px-4 py-3 lg:hidden">
          <p className="text-sm font-semibold">{dict.brand} Onboarding</p>
          <LogoutButton label={dict.profile.logout} />
        </header>

        <div className="flex items-center gap-3 border-b bg-[var(--surface)] px-4 py-2.5 sm:px-6">
          <ComplexHeaderSelect />
        </div>

        <nav className="flex items-center gap-1 overflow-x-auto border-b bg-[var(--surface)] px-3 py-2 lg:hidden">
          {onboardingItems.map((item) => (
            <Link
              key={item.key}
              href={item.href}
              className={`flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium ${
                item.key === active
                  ? "bg-[var(--brand-soft)] text-[var(--brand-strong)]"
                  : "text-[var(--text-muted)]"
              }`}
            >
              {item.label}
              <NavUploadStatusDot section={item.key} />
            </Link>
          ))}
          <SuppliersNavLink
            label={dict.suppliersTab.title}
            className={`flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium ${
              active === "suppliers"
                ? "bg-[var(--brand-soft)] text-[var(--brand-strong)]"
                : "text-[var(--text-muted)]"
            }`}
          />
          <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-[var(--border)]" />
          {adminItems.map((item) => (
            <Link
              key={item.key}
              href={item.href}
              className={`flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium ${
                item.key === active
                  ? "bg-[var(--admin)] text-white"
                  : "bg-[var(--admin-soft)] text-[var(--admin-strong)]"
              }`}
            >
              <GearIcon className="size-3.5" />
              {item.label}
            </Link>
          ))}
        </nav>

        <main className="flex-1 overflow-y-auto p-4 sm:p-6 lg:p-8">
          <div className="mx-auto max-w-5xl space-y-6">
            {isAdminPage ? (
              <div className="flex items-start gap-3 rounded-[var(--radius)] border border-[var(--admin-soft)] bg-[var(--admin-soft)] px-4 py-3.5">
                <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-[var(--admin)] text-white">
                  <GearIcon className="size-5" />
                </div>
                <div className="min-w-0">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-[var(--admin-strong)]">
                    {dict.nav.adminBadge}
                  </p>
                  <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
                  {subtitle ? (
                    <p className="mt-0.5 text-sm text-[var(--text-muted)]">{subtitle}</p>
                  ) : null}
                </div>
              </div>
            ) : (
              <div>
                <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
                {subtitle ? (
                  <p className="mt-0.5 text-sm text-[var(--text-muted)]">{subtitle}</p>
                ) : null}
              </div>
            )}
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}
