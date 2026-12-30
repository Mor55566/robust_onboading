import "server-only";

// The Priority supplier report (company -> [vendor number, name]), built by
// scripts/build_cbre_suppliers.py. Server only: it is a few MB.
import data from "@/data/cbre-company-suppliers.json";

const companies = data as unknown as Record<string, [string, string][]>;

export function listSupplierCompanies(): { name: string; count: number }[] {
  return Object.entries(companies)
    .map(([name, suppliers]) => ({ name, count: suppliers.length }))
    .sort((a, b) => a.name.localeCompare(b.name, "he"));
}

export function companySuppliers(company: string): { supplier_number: string; name: string }[] | null {
  if (!Object.hasOwn(companies, company)) return null;
  return companies[company].map(([supplier_number, name]) => ({ supplier_number, name }));
}
