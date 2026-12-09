"use client";

import { useActionState, useEffect } from "react";
import { createPortal } from "react-dom";
import { createComplexAction, type CreateComplexState } from "@/app/actions/complexes";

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
    seededAgents: number,
    aiPackage: { enabled: boolean; error?: string },
    forms: { seeded: number; error?: string },
  ) => void;
}) {
  const [state, action, pending] = useActionState(createComplexAction, initialState);

  useEffect(() => {
    if (state.complex) {
      onCreated(state.complex, state.seededAgents ?? 0, {
        enabled: state.aiPackageEnabled ?? false,
        error: state.aiPackageError,
      }, { seeded: state.seededForms ?? 0, error: state.formsError });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-end justify-center p-0 sm:items-center sm:p-6">
      <button
        type="button"
        aria-label="סגירה"
        className="absolute inset-0 bg-black/45 backdrop-blur-[2px]"
        onClick={pending ? undefined : onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-complex-title"
        className="surface-card relative z-10 w-full max-w-md rounded-t-2xl p-5 pb-[env(safe-area-inset-bottom)] shadow-xl sm:rounded-2xl sm:p-6"
      >
        <h2 id="create-complex-title" className="mb-4 text-lg font-semibold">
          מתחם חדש
        </h2>
        <form key={open ? "open" : "closed"} action={action} className="space-y-4">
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
          <fieldset className="space-y-2">
            <legend className="field-label">
              להוסיף חבילת AI? <span aria-hidden="true">*</span>
            </legend>
            <p className="text-xs text-[var(--text-muted)]">
              סוכני AI, ניתוח מסמכים ופתיחת קריאה מהירה, בתוכנית החודשית הרגילה.
            </p>
            <div className="flex gap-4">
              <label className="flex items-center gap-2 text-sm">
                <input type="radio" name="ai_package" value="yes" required />
                כן, להוסיף
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="radio" name="ai_package" value="no" required />
                לא
              </label>
            </div>
          </fieldset>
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
          <p className="text-xs text-[var(--text-muted)]">
            סוכני ברירת המחדל של המערכת (ורשת, אם נבחרה) וקטגוריות ברירת המחדל יועתקו אוטומטית למתחם החדש.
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
