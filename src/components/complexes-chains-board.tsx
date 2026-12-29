"use client";

import { useMemo, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import { moveComplexToChainAction } from "@/app/actions/chains-admin";
import type { Dictionary } from "@/i18n/dictionaries/en";
import { t } from "@/i18n/t";

type Chain = { id: string; name: string };
type Complex = { id: string; name: string; chainId: string | null };

const ALL = "__all__";
const NONE = "__none__";

export function ComplexesChainsBoard({
  dict,
  chains,
  complexes: initialComplexes,
}: {
  dict: Dictionary;
  chains: Chain[];
  complexes: Complex[];
}) {
  const copy = dict.complexesPage;
  const [complexes, setComplexes] = useState(initialComplexes);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState(ALL);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const [target, setTarget] = useState<Complex | null>(null);
  const [toChainId, setToChainId] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const chainName = useMemo(() => new Map(chains.map((c) => [c.id, c.name])), [chains]);
  const nameOf = (chainId: string | null) => (chainId ? chainName.get(chainId) ?? "—" : copy.noChain);

  const visible = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    return complexes
      .filter((c) => {
        if (q && !c.name.toLocaleLowerCase().includes(q)) return false;
        if (filter === NONE) return c.chainId === null;
        if (filter !== ALL) return c.chainId === filter;
        return true;
      })
      .sort((a, b) => {
        // Grouped by chain name (complexes without a chain last), then by complex name.
        if (a.chainId === null !== (b.chainId === null)) return a.chainId === null ? 1 : -1;
        const byChain = (chainName.get(a.chainId ?? "") ?? "").localeCompare(
          chainName.get(b.chainId ?? "") ?? "",
        );
        return byChain || a.name.localeCompare(b.name);
      });
  }, [complexes, search, filter, chainName]);

  function openModal(complex: Complex) {
    setTarget(complex);
    setToChainId("");
    setConfirmed(false);
    setModalError(null);
  }

  function closeModal() {
    if (!pending) setTarget(null);
  }

  function submit() {
    if (!target || !toChainId || !confirmed) return;
    const complex = target;
    const chainId = toChainId;
    setModalError(null);
    startTransition(async () => {
      const result = await moveComplexToChainAction(complex.id, chainId);
      if (result.error) {
        setModalError(`${copy.failed}: ${result.error}`);
        return;
      }
      setComplexes((list) => list.map((c) => (c.id === complex.id ? { ...c, chainId } : c)));
      setMessage({
        kind: "ok",
        text: t(copy.moved, { name: complex.name, chain: chainName.get(chainId) ?? "" }),
      });
      setTarget(null);
    });
  }

  const options = target ? chains.filter((c) => c.id !== target.chainId) : [];

  return (
    <div className="space-y-4">
      {message ? (
        <p
          role="status"
          className={
            message.kind === "ok"
              ? "rounded-lg bg-[var(--brand-soft)] px-3 py-2 text-sm text-[var(--brand-strong)]"
              : "banner-error"
          }
        >
          {message.text}
        </p>
      ) : null}

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <input
          type="text"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={copy.searchPlaceholder}
          aria-label={copy.searchPlaceholder}
          className="sm:max-w-xs"
        />
        <select
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          aria-label={copy.colChain}
          className="sm:max-w-[14rem]"
        >
          <option value={ALL}>{copy.filterAll}</option>
          <option value={NONE}>{copy.noChain}</option>
          {chains.map((chain) => (
            <option key={chain.id} value={chain.id}>
              {chain.name}
            </option>
          ))}
        </select>
        <span className="text-xs text-[var(--text-muted)] sm:ms-auto">
          {t(copy.count, { count: visible.length })}
        </span>
      </div>

      <div className="surface-card overflow-hidden rounded-[var(--radius)] border">
        <table className="w-full text-sm">
          <thead className="bg-[var(--surface-muted)] text-xs text-[var(--text-muted)]">
            <tr>
              <th className="px-4 py-2.5 text-start font-semibold">{copy.colComplex}</th>
              <th className="px-4 py-2.5 text-start font-semibold">{copy.colChain}</th>
              <th className="px-4 py-2.5 text-end font-semibold">{copy.colAction}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {visible.map((complex) => (
              <tr key={complex.id}>
                <td className="px-4 py-3 font-medium">{complex.name}</td>
                <td className="px-4 py-3">
                  <span
                    className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${
                      complex.chainId
                        ? "bg-[var(--brand-soft)] text-[var(--brand-strong)]"
                        : "bg-[var(--surface-muted)] text-[var(--text-muted)]"
                    }`}
                  >
                    {nameOf(complex.chainId)}
                  </span>
                </td>
                <td className="px-4 py-3 text-end">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => openModal(complex)}
                    disabled={chains.length === 0 || (chains.length === 1 && chains[0]!.id === complex.chainId)}
                  >
                    {copy.move}
                  </button>
                </td>
              </tr>
            ))}
            {visible.length === 0 ? (
              <tr>
                <td colSpan={3} className="px-4 py-10 text-center text-[var(--text-muted)]">
                  {copy.empty}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {target && typeof document !== "undefined"
        ? createPortal(
            <div className="fixed inset-0 z-[70] flex items-end justify-center p-0 sm:items-center sm:p-6">
              <div aria-hidden="true" className="absolute inset-0 bg-black/45 backdrop-blur-[2px]" />
              <div
                role="dialog"
                aria-modal="true"
                aria-labelledby="move-complex-title"
                className="surface-card relative z-10 w-full max-w-md space-y-4 rounded-t-2xl p-5 pb-[env(safe-area-inset-bottom)] shadow-xl sm:rounded-2xl sm:p-6"
              >
                <button
                  type="button"
                  onClick={closeModal}
                  disabled={pending}
                  aria-label={copy.cancel}
                  className="absolute end-3 top-3 flex size-9 items-center justify-center rounded-full text-[var(--text-muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)] disabled:opacity-50"
                >
                  <span aria-hidden="true" className="text-xl leading-none">×</span>
                </button>
                <h2 id="move-complex-title" className="text-lg font-semibold">
                  {copy.modalTitle}
                </h2>

                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                  <dt className="text-[var(--text-muted)]">{copy.modalComplex}</dt>
                  <dd className="font-medium">{target.name}</dd>
                  <dt className="text-[var(--text-muted)]">{copy.modalFrom}</dt>
                  <dd className="font-medium">{nameOf(target.chainId)}</dd>
                </dl>

                <div className="space-y-1.5">
                  <label htmlFor="move-complex-chain" className="field-label">
                    {copy.modalTo}
                  </label>
                  <select
                    id="move-complex-chain"
                    value={toChainId}
                    disabled={pending}
                    onChange={(event) => {
                      setToChainId(event.target.value);
                      setConfirmed(false);
                    }}
                  >
                    <option value="">{copy.modalPick}</option>
                    {options.map((chain) => (
                      <option key={chain.id} value={chain.id}>
                        {chain.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="rounded-lg border border-[var(--danger)]/30 bg-[var(--danger-soft)] p-3 text-sm text-[var(--danger)]">
                  <p className="font-semibold">⚠ {copy.warningTitle}</p>
                  <p className="mt-1">{copy.warningBody}</p>
                  {toChainId ? (
                    <p className="mt-2 font-semibold">
                      {t(copy.summary, {
                        name: target.name,
                        from: nameOf(target.chainId),
                        to: nameOf(toChainId),
                      })}
                    </p>
                  ) : null}
                </div>

                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="mt-0.5 size-4 shrink-0"
                    checked={confirmed}
                    disabled={!toChainId || pending}
                    onChange={(event) => setConfirmed(event.target.checked)}
                  />
                  <span>{copy.confirmCheck}</span>
                </label>

                {modalError ? <p className="banner-error">{modalError}</p> : null}

                <div className="flex justify-end gap-2">
                  <button type="button" className="btn btn-secondary" onClick={closeModal} disabled={pending}>
                    {copy.cancel}
                  </button>
                  <button
                    type="button"
                    className="btn bg-[var(--danger)] text-white hover:opacity-90"
                    onClick={submit}
                    disabled={!toChainId || !confirmed || pending}
                  >
                    {pending ? copy.moving : copy.confirmButton}
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
