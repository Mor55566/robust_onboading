"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { ComplexOption } from "@/components/complex-context";

/** Ignores punctuation and spaces, so "סי בי אר אי" finds "סי.בי.אר.אי" and בעמ finds בע"מ. */
function searchKey(value: string) {
  return value.toLocaleLowerCase().replace(/[\s."'׳״()_-]+/g, "");
}

/** Searchable replacement for a native <select> of complexes. */
export function ComplexCombobox({
  value,
  options,
  onChange,
  label = "מתחם פעיל",
  placeholder = "בחרו מתחם…",
  searchPlaceholder = "חיפוש מתחם…",
  emptyText = "לא נמצאו מתחמים",
  className = "min-w-0 flex-1 sm:w-72 sm:flex-initial",
}: {
  value: string;
  options: ComplexOption[];
  onChange: (id: string) => void;
  label?: string;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  /** Sizing of the whole control. */
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();

  const selected = options.find((option) => option.id === value);
  const needle = searchKey(search);
  const matches = needle
    ? options.filter((option) => searchKey(option.name).includes(needle))
    : options;

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    listRef.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  function show() {
    setSearch("");
    setActive(Math.max(0, options.findIndex((option) => option.id === value)));
    setOpen(true);
  }

  function close() {
    setOpen(false);
    triggerRef.current?.focus();
  }

  function choose(id: string) {
    onChange(id);
    close();
  }

  function onKeyDown(event: React.KeyboardEvent) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((index) => Math.min(Math.max(index + step, 0), Math.max(matches.length - 1, 0)));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const match = matches[active];
      if (match) choose(match.id);
    } else if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  }

  return (
    <div ref={rootRef} className={`relative ${className}`}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={label}
        onClick={() => (open ? setOpen(false) : show())}
        className="flex w-full items-center justify-between gap-2 rounded-lg border bg-[var(--surface)] px-3 py-1.5 text-sm transition-colors hover:bg-[var(--surface-muted)]"
      >
        <span className={`truncate ${selected ? "font-semibold" : "text-[var(--text-muted)]"}`}>
          {selected?.name ?? placeholder}
        </span>
        <svg
          aria-hidden="true"
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          className={`size-4 shrink-0 text-[var(--text-muted)] transition-transform ${open ? "rotate-180" : ""}`}
        >
          <path d="M5 7.5l5 5 5-5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {open ? (
        <div className="surface-card absolute start-0 top-full z-50 mt-1.5 w-full min-w-[16rem] overflow-hidden shadow-xl">
          <div className="border-b p-2">
            <input
              type="text"
              autoFocus
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-activedescendant={matches[active] ? `${listId}-${matches[active].id}` : undefined}
              aria-label={searchPlaceholder}
              placeholder={searchPlaceholder}
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setActive(0);
              }}
              onKeyDown={onKeyDown}
            />
          </div>
          <ul ref={listRef} id={listId} role="listbox" className="max-h-72 overflow-y-auto p-1">
            {matches.map((option, index) => (
              <li
                key={option.id}
                id={`${listId}-${option.id}`}
                role="option"
                aria-selected={option.id === value}
                onClick={() => choose(option.id)}
                onMouseEnter={() => setActive(index)}
                className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm ${
                  index === active ? "bg-[var(--brand-soft)]" : ""
                } ${option.id === value ? "font-semibold text-[var(--brand-strong)]" : ""}`}
              >
                <span className="truncate">{option.name}</span>
                {option.id === value ? <span aria-hidden="true">✓</span> : null}
              </li>
            ))}
          </ul>
          {matches.length === 0 ? (
            <p className="px-4 pb-3 pt-1 text-sm text-[var(--text-muted)]">{emptyText}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
