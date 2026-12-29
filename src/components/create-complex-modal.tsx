"use client";

import { startTransition, useActionState, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { createComplexAction, listAiPlansAction, type CreateComplexState } from "@/app/actions/complexes";
import type { AiPlanOption } from "@/lib/ai-package";

const PERIOD_LABELS: Record<string, string> = { monthly: "לחודש", yearly: "לשנה", annual: "לשנה" };

function formatPlan(plan: AiPlanOption): string {
  const period = PERIOD_LABELS[plan.period] ?? plan.period;
  const credits = plan.aiCredits != null ? ` · ${plan.aiCredits.toLocaleString("he-IL")} קרדיטים` : "";
  return `${plan.name} — $${plan.priceUsd.toLocaleString("en-US")} ${period}${credits}`;
}

const initialState: CreateComplexState = {};

export function CreateComplexModal({
  open,
  chains,
  onClose,
  onCreated,
}: {
  open: boolean;
  chains: { id: string; name: string }[];
  onClose: () => void;
  onCreated: (
    complex: { id: string; name: string },
    aiPackage: { enabled: boolean; error?: string },
    forms: { seeded: number; error?: string },
  ) => void;
}) {
  const [state, action, pending] = useActionState(createComplexAction, initialState);
  const [plans, setPlans] = useState<AiPlanOption[] | null>(null);
  const [plansError, setPlansError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    listAiPlansAction().then((result) => {
      if (cancelled) return;
      setPlans(result.plans ?? []);
      setPlansError(result.error ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (state.complex) {
      onCreated(state.complex, {
        enabled: state.aiPackageEnabled ?? false,
        error: state.aiPackageError,
      }, { seeded: state.seededForms ?? 0, error: state.formsError });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-end justify-center p-0 sm:items-center sm:p-6">
      <div aria-hidden="true" className="absolute inset-0 bg-black/45 backdrop-blur-[2px]" />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-complex-title"
        className="surface-card relative z-10 w-full max-w-md rounded-t-2xl p-5 pb-[env(safe-area-inset-bottom)] shadow-xl sm:rounded-2xl sm:p-6"
      >
        <button
          type="button"
          onClick={onClose}
          disabled={pending}
          aria-label="סגירה"
          className="absolute end-3 top-3 flex size-9 items-center justify-center rounded-full text-[var(--text-muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)] disabled:opacity-50"
        >
          <span aria-hidden="true" className="text-xl leading-none">×</span>
        </button>
        <h2 id="create-complex-title" className="mb-4 text-lg font-semibold">
          מתחם חדש
        </h2>
        <form
          key={open ? "open" : "closed"}
          // Submitted by hand rather than through `action={...}`: a form action
          // resets every field after it runs, which wiped what was typed
          // whenever the server came back with an error.
          onSubmit={(event) => {
            event.preventDefault();
            const formData = new FormData(event.currentTarget);
            startTransition(() => action(formData));
          }}
          className="space-y-4"
        >
          <div className="space-y-1.5">
            <label htmlFor="new-complex-name" className="field-label">
              שם המתחם
            </label>
            <input id="new-complex-name" name="name" type="text" required autoFocus />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="new-complex-address" className="field-label">
              כתובת (אופציונלי)
            </label>
            <input id="new-complex-address" name="address" type="text" />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="new-complex-sqm" className="field-label">
              שטח במ״ר (אופציונלי)
            </label>
            <input id="new-complex-sqm" name="square_meters" type="number" min="0" step="0.01" />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="new-complex-chain" className="field-label">
              רשת
            </label>
            <select id="new-complex-chain" name="chain_id" defaultValue="" required>
              <option value="" disabled>
                בחרו רשת…
              </option>
              <option value="none">ללא רשת</option>
              {chains.map((chain) => (
                <option key={chain.id} value={chain.id}>
                  {chain.name}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="new-complex-ai-plan" className="field-label">
              חבילת AI <span aria-hidden="true">*</span>
            </label>
            <select
              id="new-complex-ai-plan"
              name="ai_package"
              defaultValue=""
              required
              disabled={plans === null}
            >
              <option value="" disabled>
                {plans === null ? "טוען חבילות…" : "בחרו חבילה…"}
              </option>
              <option value="none">ללא חבילת AI</option>
              {(plans ?? []).map((plan) => (
                <option key={plan.id} value={plan.id}>
                  {formatPlan(plan)}
                </option>
              ))}
            </select>
            <p className="text-xs text-[var(--text-muted)]">
              סוכני AI, ניתוח מסמכים ופתיחת קריאה מהירה.
            </p>
            {plansError ? <p className="banner-error">{plansError}</p> : null}
          </div>
          <fieldset className="space-y-3 border-t border-[var(--border)] pt-4">
            <legend className="text-sm font-semibold">בניין ראשון</legend>
            <div className="space-y-1.5">
              <label htmlFor="new-complex-building-name" className="field-label">
                שם הבניין
              </label>
              <input id="new-complex-building-name" name="building_name" type="text" required />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="new-complex-building-address" className="field-label">
                כתובת הבניין (אופציונלי)
              </label>
              <input id="new-complex-building-address" name="building_address" type="text" />
            </div>
          </fieldset>
          <label className="flex items-center gap-2 text-sm">
            <input
              id="new-complex-copy-forms"
              name="copy_forms"
              type="checkbox"
              defaultChecked
              className="!w-auto"
            />
            להעתיק טפסי בטיחות למתחם החדש
          </label>
          <p className="text-xs text-[var(--text-muted)]">
            קטגוריות ברירת המחדל יועתקו אוטומטית למתחם החדש. סוכנים לא מועתקים.
          </p>
          {state.error ? (
            <p className="banner-error" role="alert">
              {state.error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" className="btn btn-secondary" disabled={pending} onClick={onClose}>
              ביטול
            </button>
            <button type="submit" disabled={pending} className="btn btn-primary">
              {pending ? "יוצר…" : "יצירת מתחם"}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}
