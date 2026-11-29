"use client";

import { useCallback, useEffect, useState, useTransition } from "react";
import {
  getPropertySettingsAction,
  setAiPackageAction,
  type PropertySettings,
} from "@/app/actions/property-settings";
import { useComplexContext } from "@/components/complex-context";
import type { Dictionary } from "@/i18n/dictionaries/en";
import { t } from "@/i18n/t";

export function PropertySettingsPanel({ dict }: { dict: Dictionary }) {
  const copy = dict.propertySettings;
  const { complexId, selectedComplex } = useComplexContext();
  const [settings, setSettings] = useState<PropertySettings | null>(null);
  const [loadedFor, setLoadedFor] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, startSaving] = useTransition();

  const load = useCallback(async (id: string) => {
    const result = await getPropertySettingsAction(id);
    setLoadedFor(id);
    setSettings(result.settings ?? null);
    setError(result.error ?? null);
  }, []);

  useEffect(() => {
    if (!complexId) return;
    let active = true;
    setNotice(null);
    getPropertySettingsAction(complexId).then((result) => {
      if (!active) return;
      setLoadedFor(complexId);
      setSettings(result.settings ?? null);
      setError(result.error ?? null);
    });
    return () => {
      active = false;
    };
  }, [complexId]);

  if (!complexId) {
    return (
      <div className="rounded-[var(--radius)] border border-dashed bg-[var(--surface)] p-6 text-sm text-[var(--text-muted)]">
        {copy.selectComplex}
      </div>
    );
  }

  const loading = loadedFor !== complexId;
  const ai = settings?.aiPackage;
  const enabled = ai ? ai.status !== "none" : false;
  const writable = settings?.writable ?? false;

  function toggle() {
    const next = !enabled;
    setError(null);
    setNotice(null);
    startSaving(async () => {
      const result = await setAiPackageAction({ complexId, enabled: next });
      if (result.error) {
        setError(result.error);
        await load(complexId);
        return;
      }
      setSettings(result.settings ?? null);
      setNotice(next ? copy.aiEnabledNotice : copy.aiDisabledNotice);
    });
  }

  return (
    <section className="overflow-hidden rounded-[var(--radius)] border bg-[var(--surface)]">
      <div className="flex items-center justify-between gap-3 border-b bg-[var(--admin-soft)] px-5 py-3">
        <h2 className="text-sm font-semibold text-[var(--admin-strong)]">{copy.featuresTitle}</h2>
        {selectedComplex ? (
          <span className="truncate text-xs text-[var(--text-muted)]">{selectedComplex.name}</span>
        ) : null}
      </div>

      <div className="flex flex-col gap-4 p-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold">{copy.aiPackageTitle}</h3>
            {!loading && ai ? <StatusBadge status={ai.status} dict={dict} /> : null}
          </div>
          <p className="text-sm text-[var(--text-muted)]">{copy.aiPackageDescription}</p>
          {!loading && ai && ai.status !== "none" && ai.planName ? (
            <p className="text-xs text-[var(--text-muted)]">
              {t(copy.aiPlanLine, {
                plan: ai.planName,
                date: ai.since ? new Date(ai.since).toLocaleDateString() : "",
              })}
            </p>
          ) : null}
          {!loading && ai?.status === "blocked" ? (
            <p className="text-xs text-[var(--danger)]">{copy.aiBlockedHint}</p>
          ) : null}
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={copy.aiPackageTitle}
          disabled={loading || saving || !writable}
          onClick={toggle}
          className={`inline-flex h-7 w-12 shrink-0 items-center rounded-full p-1 transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
            enabled ? "justify-end bg-[var(--admin)]" : "justify-start bg-[var(--border)]"
          }`}
        >
          <span className="inline-block size-5 rounded-full bg-white shadow" />
        </button>
      </div>

      {loading ? (
        <p className="border-t px-5 py-3 text-xs text-[var(--text-muted)]">{dict.common.loading}</p>
      ) : null}
      {!loading && settings && !writable ? (
        <p className="border-t bg-[var(--surface-muted)] px-5 py-3 text-xs text-[var(--text-muted)]">
          {copy.migrationRequired}
        </p>
      ) : null}
      {error ? (
        <p className="border-t bg-[var(--danger-soft)] px-5 py-3 text-sm text-[var(--danger)]">{error}</p>
      ) : null}
      {notice ? (
        <p className="border-t bg-[var(--success-soft)] px-5 py-3 text-sm text-[var(--success)]">{notice}</p>
      ) : null}
    </section>
  );
}

function StatusBadge({ status, dict }: { status: PropertySettings["aiPackage"]["status"]; dict: Dictionary }) {
  const copy = dict.propertySettings;
  const styles = {
    active: "bg-[var(--success-soft)] text-[var(--success)]",
    blocked: "bg-[var(--danger-soft)] text-[var(--danger)]",
    none: "bg-[var(--surface-muted)] text-[var(--text-muted)]",
  } as const;
  const labels = { active: copy.statusActive, blocked: copy.statusBlocked, none: copy.statusNone };
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${styles[status]}`}>{labels[status]}</span>
  );
}
