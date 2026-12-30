"use client";

import { useEffect, useState, useTransition } from "react";
import {
  getComplexCompanyAction,
  linkCompanySuppliersAction,
  previewCompanySuppliersAction,
  type SupplierSummary,
} from "@/app/actions/suppliers";
import { ComplexCombobox } from "@/components/complex-combobox";
import { useComplexContext } from "@/components/complex-context";
import type { Dictionary } from "@/i18n/dictionaries/en";
import { t } from "@/i18n/t";
import { CBRE_CHAIN_ID } from "@/lib/constants";

type Company = { name: string; count: number };

export function SuppliersPanel({ dict, companies }: { dict: Dictionary; companies: Company[] }) {
  const copy = dict.suppliersTab;
  const { complexId, selectedComplex } = useComplexContext();

  if (!selectedComplex || selectedComplex.chainId !== CBRE_CHAIN_ID) {
    return (
      <div className="rounded-[var(--radius)] border border-dashed bg-[var(--surface)] p-6 text-sm text-[var(--text-muted)]">
        {selectedComplex ? copy.cbreOnly : copy.selectComplex}
      </div>
    );
  }

  // Keyed by complex, so a choice never carries over to another one.
  return <CompanyLinker key={complexId} complexId={complexId} dict={dict} companies={companies} />;
}

function CompanyLinker({
  complexId,
  dict,
  companies,
}: {
  complexId: string;
  dict: Dictionary;
  companies: Company[];
}) {
  const copy = dict.suppliersTab;
  const { refreshUploadStatus } = useComplexContext();
  const [company, setCompany] = useState("");
  const [savedCompany, setSavedCompany] = useState<string | null>(null);
  const [summary, setSummary] = useState<SupplierSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [linking, startLinking] = useTransition();

  useEffect(() => {
    let active = true;
    getComplexCompanyAction(complexId).then((result) => {
      if (!active || !result.company) return;
      setSavedCompany(result.company);
      // A choice made while this was loading wins.
      setCompany((current) => current || (result.company as string));
    });
    return () => {
      active = false;
    };
  }, [complexId]);

  useEffect(() => {
    if (!company) return;
    let active = true;
    previewCompanySuppliersAction({ complexId, company }).then((result) => {
      if (!active) return;
      setSummary(result.summary ?? null);
      setError(result.error ?? null);
    });
    return () => {
      active = false;
    };
  }, [complexId, company]);

  function choose(name: string) {
    // The choice stays put while a link is running.
    if (linking || name === company) return;
    setCompany(name);
    setSummary(null);
    setError(null);
    setNotice(null);
  }

  function link() {
    setError(null);
    setNotice(null);
    startLinking(async () => {
      const result = await linkCompanySuppliersAction({ complexId, company });
      if (result.error) {
        setError(result.error);
        return;
      }
      setSummary(result.summary ?? null);
      setSavedCompany(company);
      setNotice(t(copy.linkedNotice, { count: result.linked ?? 0 }));
      await refreshUploadStatus();
    });
  }

  return (
    <section className="rounded-[var(--radius)] border bg-[var(--surface)] p-5">
      <p className="field-label">{copy.companyLabel}</p>
      <ComplexCombobox
        value={company}
        options={companies.map((item) => ({ id: item.name, name: item.name }))}
        onChange={choose}
        label={copy.companyLabel}
        placeholder={copy.companyPlaceholder}
        searchPlaceholder={copy.companySearch}
        emptyText={copy.companyNotFound}
        className="w-full max-w-lg"
      />

      {company && !summary && !error ? (
        <p className="mt-4 text-sm text-[var(--text-muted)]">{dict.common.loading}</p>
      ) : null}

      {summary ? (
        <div className="mt-4 space-y-3">
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              [copy.total, summary.total],
              [copy.existing, summary.existing],
              [copy.toLink, summary.toLink],
              [copy.blocked, summary.blocked],
            ].map(([label, value]) => (
              <div key={label} className="rounded-lg bg-[var(--surface-muted)] px-3 py-2">
                <dt className="text-xs text-[var(--text-muted)]">{label}</dt>
                <dd className="text-lg font-semibold tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          <button
            type="button"
            className="btn btn-primary"
            disabled={linking || (summary.toLink === 0 && company === savedCompany)}
            onClick={link}
          >
            {linking
              ? copy.linking
              : summary.toLink === 0
                ? copy.saveName
                : t(copy.linkButton, { count: summary.toLink })}
          </button>
        </div>
      ) : null}

      {error ? <p className="mt-3 text-sm text-[var(--danger)]">{error}</p> : null}
      {notice ? <p className="mt-3 text-sm text-[var(--success)]">{notice}</p> : null}
    </section>
  );
}
