"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { getBuildingsForComplexAction } from "@/app/actions/buildings";
import {
  deleteTicketsAction,
  getDeletableTicketsAction,
  importAutomationsAction,
  previewAutomationImportAction,
  prepareTaskCategoriesAction,
  previewTaskImportAction,
  type DeletableTicket,
} from "@/app/actions/super-admin";
import { postImportBatch, runInParallel } from "@/lib/import-client";
import { useRouter } from "next/navigation";
import { CategoriesUploadPanels } from "@/components/categories-upload-panels";
import { useComplexContext } from "@/components/complex-context";
import {
  DataUploadModal,
  type ImportFailure,
  type ImportPreviewRow,
  type ImportProgressCounts,
} from "@/components/data-upload-modal";
import { DevtoolsScriptGuideModal } from "@/components/devtools-script-guide-modal";
import { UploadCard, UploadMessage } from "@/components/upload-card";
import type { Dictionary } from "@/i18n/dictionaries/en";
import { t } from "@/i18n/t";
import {
  findUnknownBuildingNames,
  buildTasksCsvTemplate,
  buildTasksExcelTemplate,
  parseTasksImportContent,
  type TaskImportRow,
} from "@/lib/task-import";
import {
  buildAutomationsCsvTemplate,
  buildAutomationsExcelTemplate,
  parseAutomationsImportContent,
  type AutomationImportRow,
} from "@/lib/automation-import";
import { AUTOMATION_EXPORT_SCRIPT } from "@/lib/automation-export-script";
import {
  importScheduledCallsAction,
  previewScheduledCallImportAction,
} from "@/app/actions/scheduled-calls";
import {
  buildScheduledCallsCsvTemplate,
  buildScheduledCallsExcelTemplate,
  parseScheduledCallsImportContent,
  UNKNOWN_CALL_SCHEDULE_PREFIX,
  type ScheduledCallImportRow,
} from "@/lib/scheduled-call-import";

export function SuperAdminPanels({ dict }: { dict: Dictionary }) {
  const { complexId, uploadStatus, refreshUploadStatus } =
    useComplexContext();
  const router = useRouter();
  const [uploadOpen, setUploadOpen] = useState(false);
  const [automationsUploadOpen, setAutomationsUploadOpen] = useState(false);
  const [automationsGuideOpen, setAutomationsGuideOpen] = useState(false);
  const [scheduledCallsUploadOpen, setScheduledCallsUploadOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [message, setMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  async function previewRows(
    rows: TaskImportRow[],
  ): Promise<ImportPreviewRow[] | { error: string }> {
    const [result, buildings] = await Promise.all([
      previewTaskImportAction(
        complexId,
        rows.map((row) => row.callNumber),
      ),
      getBuildingsForComplexAction(complexId),
    ]);
    const unknownBuildings = findUnknownBuildingNames(
      rows.map((row) => row.building),
      buildings,
    );
    if (result.error || !result.existing) {
      return { error: result.error ?? dict.admin.uploadImportFailed };
    }
    const existing = new Set(result.existing);
    return rows.map((row) => {
      const isExisting = existing.has(row.callNumber.trim());
      const unknownBuilding = unknownBuildings.has(row.building);
      const bits = [
        row.callNumber ? `#${row.callNumber}` : null,
        row.building || null,
        row.status,
        row.urgency,
        isExisting && !unknownBuilding
          ? dict.superAdmin.uploadPreviewExisting
          : null,
        unknownBuilding
          ? t(dict.superAdmin.uploadUnknownBuilding, { name: row.building })
          : null,
      ].filter(Boolean);
      return {
        key: `task-${row.rowNumber}`,
        label: row.description.slice(0, 80) || `Row ${row.rowNumber}`,
        detail: bits.join(" · ") || undefined,
        action: unknownBuilding
          ? ("error" as const)
          : isExisting
            ? ("update" as const)
            : ("create" as const),
      };
    });
  }

  async function handleImport(
    rows: TaskImportRow[],
    reportProgress: (percent: number, counts?: ImportProgressCounts) => void,
  ) {
    setMessage(null);
    reportProgress(0);

    const BATCH_SIZE = 40;
    let created = 0;
    let updated = 0;
    let unchanged = 0;
    let doneRows = 0;
    const failures: ImportFailure[] = [];
    const failureLabel = (callNumber: string | null | undefined) =>
      callNumber
        ? t(dict.admin.uploadFailureCallNumber, { callNumber })
        : undefined;

    // Rows sharing a call number stay in one batch, so two parallel batches
    // never both try to create the same ticket.
    const groups = new Map<string, TaskImportRow[]>();
    for (const row of rows) {
      const key = row.callNumber.trim() || `row:${row.rowNumber}`;
      const group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    }
    function toBatches(rowGroups: TaskImportRow[][]) {
      const batches: TaskImportRow[][] = [];
      let current: TaskImportRow[] = [];
      for (const group of rowGroups) {
        if (current.length > 0 && current.length + group.length > BATCH_SIZE) {
          batches.push(current);
          current = [];
        }
        current.push(...group);
      }
      if (current.length > 0) batches.push(current);
      return batches;
    }
    // Rows without a call number get an automatic one, so they go last: by then
    // every number the file names is taken and none can collide with it.
    const allGroups = [...groups.values()];
    const numbered = toBatches(allGroups.filter((group) => group[0]!.callNumber.trim()));
    const unnumbered = toBatches(allGroups.filter((group) => !group[0]!.callNumber.trim()));

    // One bad row (or batch) must not stop the other rows: collect failures
    // and report them all at the end.
    async function runBatch(batch: TaskImportRow[]) {
      let batchError: string | null = null;
      try {
        const result = await postImportBatch("tasks", complexId, batch);
        created += result.created ?? 0;
        updated += result.updated ?? 0;
        unchanged += result.unchanged ?? 0;
        for (const failure of result.failures ?? []) {
          failures.push({
            rowNumber: failure.rowNumber,
            label: failureLabel(failure.callNumber),
            error: failure.error,
          });
        }
        if (result.error) batchError = result.error;
      } catch (error) {
        batchError =
          error instanceof Error && error.message
            ? `${dict.admin.uploadImportFailed} (${error.message})`
            : dict.admin.uploadImportFailed;
      }

      if (batchError) {
        for (const row of batch) {
          failures.push({
            rowNumber: row.rowNumber,
            label: failureLabel(row.callNumber.trim()),
            error: batchError,
          });
        }
      }

      doneRows += batch.length;
      reportProgress((doneRows / rows.length) * 100, {
        done: doneRows,
        total: rows.length,
      });
    }

    try {
      const prepared = await prepareTaskCategoriesAction(
        complexId,
        rows.map(({ rowNumber, building, callNumber, category, subcategory }) => ({
          rowNumber,
          building,
          callNumber,
          category,
          subcategory,
        })),
      );
      if (prepared.error) return { error: prepared.error };
    } catch (error) {
      console.error("Preparing ticket categories failed", error);
      return { error: dict.admin.uploadImportFailed };
    }
    await runInParallel(numbered, runBatch);
    await runInParallel(unnumbered, runBatch);

    void refreshUploadStatus();
    router.refresh();

    if (failures.length > 0) {
      failures.sort((a, b) => a.rowNumber - b.rowNumber);
      return { failures, succeeded: created + updated + unchanged };
    }

    const success =
      unchanged > 0
        ? t(dict.superAdmin.uploadSuccessUnchanged, { created, updated, unchanged })
        : updated > 0
          ? t(dict.superAdmin.uploadSuccessDetailed, { created, updated })
          : t(dict.superAdmin.uploadSuccess, { count: created });
    setMessage({
      type: "success",
      text: success,
    });
  }

  async function previewAutomationRows(
    rows: AutomationImportRow[],
  ): Promise<ImportPreviewRow[] | { error: string }> {
    const result = await previewAutomationImportAction(complexId, rows);
    if (result.error || !result.rows) {
      return { error: result.error ?? dict.superAdmin.automationsUploadFailed };
    }
    const review = new Map(result.rows.map((row) => [row.rowNumber, row]));
    return rows.map((row) => {
      const rowReview = review.get(row.rowNumber);
      const filters = [row.buildingNames.join(", "), row.categoryNames.join(", "), row.subcategoryNames.join(", ")];
      return {
        key: `automation-${row.rowNumber}`,
        label: `${row.rulePreview} ← ${row.actionPreview}`,
        detail: rowReview?.skipped
          ?? ([row.incompleteReason, ...filters].filter(Boolean).join(" · ") || undefined),
        action: rowReview?.skipped ? ("error" as const) : ("create" as const),
        warnings: rowReview?.warnings,
      };
    });
  }

  async function handleAutomationsImport(rows: AutomationImportRow[]) {
    setMessage(null);
    if (!complexId) return { error: dict.admin.complexNotFound };
    const result = await importAutomationsAction(complexId, rows);
    if (result.error) return { error: result.error };
    setMessage({
      type: "success",
      text: t(dict.superAdmin.automationsUploadSuccess, {
        created: result.created ?? 0,
        updated: result.updated ?? 0,
      }),
    });
    void refreshUploadStatus();
  }

  async function previewScheduledCallRows(
    rows: ScheduledCallImportRow[],
  ): Promise<ImportPreviewRow[] | { error: string }> {
    const result = await previewScheduledCallImportAction(complexId, rows);
    if (result.error || !result.rows) {
      return { error: result.error ?? dict.superAdmin.scheduledCallsUploadFailed };
    }
    const review = new Map(result.rows.map((row) => [row.rowNumber, row]));
    return rows.map((row) => {
      const rowReview = review.get(row.rowNumber);
      const warnings = [
        ...(rowReview?.warnings ?? []),
        ...(row.resident ? [dict.superAdmin.scheduledCallsResidentIgnored] : []),
      ];
      return {
        key: `scheduled-call-${row.rowNumber}`,
        label: row.description.slice(0, 80),
        detail:
          rowReview?.error ??
          ([
            row.frequency,
            row.location,
            row.nextRun ? row.nextRun.split("-").reverse().join("/") : null,
            rowReview?.existing ? dict.superAdmin.scheduledCallsPreviewExisting : null,
          ]
            .filter(Boolean)
            .join(" · ") || undefined),
        action: rowReview?.error
          ? ("error" as const)
          : rowReview?.existing
            ? ("update" as const)
            : ("create" as const),
        warnings: warnings.length > 0 ? warnings : undefined,
      };
    });
  }

  async function handleScheduledCallsImport(rows: ScheduledCallImportRow[]) {
    setMessage(null);
    if (!complexId) return { error: dict.admin.complexNotFound };
    const result = await importScheduledCallsAction(complexId, rows);
    if (result.error) return { error: result.error };
    void refreshUploadStatus();
    const created = result.created ?? 0;
    const updated = result.updated ?? 0;
    if (result.failures && result.failures.length > 0) {
      return {
        failures: result.failures.map((failure) => ({
          rowNumber: failure.rowNumber,
          label: failure.externalId ?? undefined,
          error: failure.error,
        })),
        succeeded: created + updated,
      };
    }
    setMessage({
      type: "success",
      text: t(dict.superAdmin.scheduledCallsUploadSuccess, { created, updated }),
    });
  }

  return (
    <div className="space-y-4">
      <UploadMessage message={message} />

      <CategoriesUploadPanels dict={dict} stepNumber={1} />

      <UploadCard
        title={dict.superAdmin.uploadTitle}
        subtitle={dict.superAdmin.uploadSubtitle}
        buttonLabel={dict.admin.uploadData}
        onOpen={() => setUploadOpen(true)}
        disabled={!complexId}
        done={complexId ? uploadStatus?.tasks : undefined}
        stepNumber={2}
      />

      <UploadCard
        title={dict.superAdmin.automationsUploadTitle}
        subtitle={dict.superAdmin.automationsUploadSubtitle}
        buttonLabel={dict.admin.uploadData}
        onOpen={() => setAutomationsUploadOpen(true)}
        disabled={!complexId}
        done={complexId ? uploadStatus?.automations : undefined}
        stepNumber={3}
        guideLabel={dict.superAdmin.fileTagsImportGuideButton}
        onGuide={() => setAutomationsGuideOpen(true)}
      />

      <UploadCard
        title={dict.superAdmin.scheduledCallsUploadTitle}
        subtitle={dict.superAdmin.scheduledCallsUploadSubtitle}
        buttonLabel={dict.admin.uploadData}
        onOpen={() => setScheduledCallsUploadOpen(true)}
        disabled={!complexId}
        done={complexId ? uploadStatus?.scheduledCalls : undefined}
        stepNumber={4}
      />

      <section className="surface-card space-y-4 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h2 className="text-base font-semibold">
              {dict.superAdmin.deleteTicketsTitle}
            </h2>
            <p className="text-sm text-[var(--text-muted)]">
              {dict.superAdmin.deleteTicketsAttachmentsHint}
            </p>
          </div>
          <button
            type="button"
            className="btn btn-danger shrink-0"
            disabled={!complexId}
            onClick={() => setDeleteOpen(true)}
          >
            {dict.superAdmin.deleteTickets}
          </button>
        </div>
      </section>

      <DataUploadModal
        open={uploadOpen}
        dict={dict}
        copy={{
          title: dict.superAdmin.uploadTitle,
          subtitle: dict.superAdmin.uploadSubtitle,
          empty: dict.superAdmin.uploadEmpty,
          invalid: dict.superAdmin.uploadInvalid,
          invalidRow: dict.superAdmin.uploadInvalidRow,
          missingDescription: dict.superAdmin.uploadMissingDescription,
        }}
        csvFilename="tasks-template.csv"
        excelFilename="tasks-template.xls"
        buildCsv={buildTasksCsvTemplate}
        buildExcel={buildTasksExcelTemplate}
        parse={(content, fileName) => {
          const parsed = parseTasksImportContent(content, fileName);
          if ("error" in parsed && parsed.message === "__missing_description__") {
            return {
              error: parsed.error,
              message: dict.superAdmin.uploadMissingDescription,
            };
          }
          if ("error" in parsed && parsed.message?.startsWith("__row__:")) {
            const row = parsed.message.slice("__row__:".length);
            return {
              error: parsed.error,
              message: t(dict.superAdmin.uploadRowError, {
                row,
                message: dict.superAdmin.uploadInvalidRow,
              }),
            };
          }
          if ("error" in parsed) return parsed;
          const { skippedRows } = parsed;
          if (skippedRows.length === 0) return parsed;
          const MAX_LISTED = 30;
          const listed = skippedRows.slice(0, MAX_LISTED).join(", ");
          return {
            rows: parsed.rows,
            notices: [
              t(dict.superAdmin.uploadSkippedNoDescription, {
                count: skippedRows.length,
                rows:
                  skippedRows.length > MAX_LISTED ? `${listed}, …` : listed,
              }),
            ],
          };
        }}
        previewAsync={previewRows}
        onClose={() => setUploadOpen(false)}
        onImport={handleImport}
      />
      <DataUploadModal
        open={automationsUploadOpen}
        dict={dict}
        copy={{
          title: dict.superAdmin.automationsUploadTitle,
          subtitle: dict.superAdmin.automationsUploadSubtitle,
          empty: dict.superAdmin.automationsUploadEmpty,
          invalid: dict.superAdmin.automationsUploadInvalid,
          invalidRow: dict.superAdmin.automationsUploadInvalidRow,
        }}
        csvFilename="automations-template.csv"
        excelFilename="automations-template.xls"
        buildCsv={buildAutomationsCsvTemplate}
        buildExcel={buildAutomationsExcelTemplate}
        parse={parseAutomationsImportContent}
        previewAsync={previewAutomationRows}
        onClose={() => setAutomationsUploadOpen(false)}
        onImport={handleAutomationsImport}
      />
      <DataUploadModal
        open={scheduledCallsUploadOpen}
        dict={dict}
        copy={{
          title: dict.superAdmin.scheduledCallsUploadTitle,
          subtitle: dict.superAdmin.scheduledCallsUploadSubtitle,
          empty: dict.superAdmin.scheduledCallsUploadEmpty,
          invalid: dict.superAdmin.scheduledCallsUploadInvalid,
          invalidRow: dict.superAdmin.scheduledCallsUploadInvalidRow,
        }}
        csvFilename="scheduled-calls-template.csv"
        excelFilename="scheduled-calls-template.xls"
        buildCsv={buildScheduledCallsCsvTemplate}
        buildExcel={buildScheduledCallsExcelTemplate}
        parse={(content, fileName) => {
          const parsed = parseScheduledCallsImportContent(content, fileName);
          if ("error" in parsed && parsed.message?.startsWith(UNKNOWN_CALL_SCHEDULE_PREFIX)) {
            const rest = parsed.message.slice(UNKNOWN_CALL_SCHEDULE_PREFIX.length);
            const separator = rest.indexOf(":");
            return {
              error: parsed.error,
              message: t(dict.superAdmin.uploadRowError, {
                row: rest.slice(0, separator),
                message: t(dict.superAdmin.scheduledCallsUnknownSchedule, {
                  value: rest.slice(separator + 1),
                }),
              }),
            };
          }
          if ("error" in parsed && parsed.message?.startsWith("__row__:")) {
            return {
              error: parsed.error,
              message: t(dict.superAdmin.uploadRowError, {
                row: parsed.message.slice("__row__:".length),
                message: dict.superAdmin.scheduledCallsUploadInvalidRow,
              }),
            };
          }
          return parsed;
        }}
        previewAsync={previewScheduledCallRows}
        onClose={() => setScheduledCallsUploadOpen(false)}
        onImport={handleScheduledCallsImport}
      />
      <DevtoolsScriptGuideModal
        open={automationsGuideOpen}
        dict={dict}
        script={AUTOMATION_EXPORT_SCRIPT}
        copy={{
          title: dict.superAdmin.automationsImportGuideTitle,
          intro: dict.superAdmin.automationsImportGuideIntro,
          step1Title: dict.superAdmin.automationsImportGuideStep1Title,
          step1Body: dict.superAdmin.automationsImportGuideStep1Body,
          step4Title: dict.superAdmin.automationsImportGuideStep4Title,
          step4Body: dict.superAdmin.automationsImportGuideStep4Body,
          scriptNote: dict.superAdmin.automationsImportGuideScriptNote,
        }}
        onClose={() => setAutomationsGuideOpen(false)}
      />
      <DeleteTicketsModal
        open={deleteOpen && !!complexId}
        complexId={complexId}
        dict={dict}
        onClose={() => setDeleteOpen(false)}
        onDeleted={(text) => {
          setDeleteOpen(false);
          setMessage({ type: "success", text });
        }}
      />
    </div>
  );
}

function plainTicketName(value: string) {
  const element = typeof document === "undefined" ? null : document.createElement("div");
  if (!element) return value;
  element.innerHTML = value;
  return element.textContent?.trim() || value;
}

function DeleteTicketsModal({
  open,
  complexId,
  dict,
  onClose,
  onDeleted,
}: {
  open: boolean;
  complexId: string | null;
  dict: Dictionary;
  onClose: () => void;
  onDeleted: (message: string) => void;
}) {
  const [tickets, setTickets] = useState<DeletableTicket[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void Promise.resolve()
      .then(() => {
        if (!active) return null;
        setLoading(true);
        setError(null);
        setSelected(new Set());
        setConfirming(false);
        return getDeletableTicketsAction(complexId ?? "");
      })
      .then((result) => {
        if (!active || !result) return;
        if (result.error) setError(result.error);
        setTickets(result.tickets ?? []);
      })
      .catch(() => {
        if (active) setError(dict.superAdmin.deleteTicketsFailed);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, complexId, dict.superAdmin.deleteTicketsFailed]);

  if (!open || typeof document === "undefined") return null;

  const allSelected =
    tickets.length > 0 && tickets.every((ticket) => selected.has(ticket.id));

  function toggleSelectAll() {
    setConfirming(false);
    setError(null);
    setSelected(
      allSelected ? new Set() : new Set(tickets.map((ticket) => ticket.id)),
    );
  }

  async function handleDelete() {
    if (selected.size === 0) {
      setError(dict.superAdmin.deleteTicketsNoneSelected);
      return;
    }
    setDeleting(true);
    setError(null);
    try {
      const result = await deleteTicketsAction(complexId ?? "", [...selected]);
      if (result.error) {
        setError(result.error);
        return;
      }
      onDeleted(
        result.success ??
          t(dict.superAdmin.deleteTicketsSuccess, { count: result.deleted ?? selected.size }),
      );
    } catch {
      setError(dict.superAdmin.deleteTicketsFailed);
    } finally {
      setDeleting(false);
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-end justify-center p-0 sm:items-center sm:p-6">
      <div aria-hidden="true" className="absolute inset-0 bg-black/45 backdrop-blur-[2px]" />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-tickets-title"
        className="surface-card relative z-10 flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl pb-[env(safe-area-inset-bottom)] shadow-xl sm:rounded-2xl"
      >
        <div className="shrink-0 border-b bg-[var(--surface)] px-5 py-5 sm:px-6">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 id="delete-tickets-title" className="text-lg font-semibold">
                {dict.superAdmin.deleteTicketsTitle}
              </h2>
              <p className="mt-1 text-sm text-[var(--text-muted)]">
                {dict.superAdmin.deleteTicketsSubtitle}
              </p>
            </div>
            <button
              type="button"
              className="flex size-9 shrink-0 items-center justify-center rounded-full text-[var(--text-muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)]"
              onClick={onClose}
              disabled={deleting}
              aria-label={dict.common.close}
            >
              <span aria-hidden="true" className="text-xl leading-none">×</span>
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 sm:px-6">
          {loading ? (
            <p className="py-8 text-center text-sm text-[var(--text-muted)]">{dict.superAdmin.deleteTicketsLoading}</p>
          ) : tickets.length === 0 ? (
            <p className="py-8 text-center text-sm text-[var(--text-muted)]">{dict.superAdmin.deleteTicketsEmpty}</p>
          ) : (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-3 rounded-xl border bg-[var(--surface-muted)] px-4 py-2.5">
                <span className="text-xs font-medium text-[var(--text-muted)]">
                  {t(dict.superAdmin.deleteTicketsSelected, {
                    count: selected.size,
                  })}
                </span>
                <button
                  type="button"
                  className="rounded-lg px-2.5 py-1.5 text-sm font-semibold text-[var(--danger)] hover:bg-[var(--danger-soft)] disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={deleting}
                  onClick={toggleSelectAll}
                >
                  {allSelected
                    ? dict.superAdmin.deleteTicketsClearAll
                    : dict.superAdmin.deleteTicketsSelectAll}
                </button>
              </div>
              <div className="space-y-2">
                {tickets.map((ticket) => (
                  <label key={ticket.id} className="flex cursor-pointer items-start gap-3 rounded-xl border bg-[var(--surface)] px-4 py-3 hover:bg-[var(--surface-muted)]">
                    <input
                      type="checkbox"
                      className="mt-0.5 h-4 w-4 rounded accent-[var(--danger)]"
                      checked={selected.has(ticket.id)}
                      disabled={deleting}
                      onChange={(event) => {
                        setConfirming(false);
                        setSelected((current) => {
                          const next = new Set(current);
                          if (event.target.checked) next.add(ticket.id);
                          else next.delete(ticket.id);
                          return next;
                        });
                      }}
                    />
                    <span className="min-w-0 break-words text-sm font-medium">
                      {plainTicketName(ticket.name)}
                    </span>
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="shrink-0 border-t bg-[var(--surface)] px-5 py-4 sm:px-6">
          {error ? <p className="mb-3 banner-error" role="alert">{error}</p> : null}
          {confirming ? (
            <div className="space-y-3">
              <p className="text-sm font-medium leading-relaxed text-[var(--danger)]" role="alert">
                {t(dict.superAdmin.deleteTicketsAreYouSure, { count: selected.size })}
              </p>
              <p className="text-xs text-[var(--text-muted)]">{dict.superAdmin.deleteTicketsAttachmentsHint}</p>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={deleting}
                  onClick={() => setConfirming(false)}
                >
                  {dict.common.cancel}
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={deleting}
                  onClick={() => void handleDelete()}
                >
                  {deleting ? dict.superAdmin.deleteTicketsDeleting : dict.superAdmin.deleteTicketsYesDelete}
                </button>
              </div>
            </div>
          ) : (
            <>
              <p className="mb-3 text-xs text-[var(--text-muted)]">{dict.superAdmin.deleteTicketsAttachmentsHint}</p>
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm text-[var(--text-muted)]">
                  {t(dict.superAdmin.deleteTicketsSelected, { count: selected.size })}
                </span>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={selected.size === 0 || loading}
                  onClick={() => {
                    setError(null);
                    setConfirming(true);
                  }}
                >
                  {dict.superAdmin.deleteTicketsConfirm}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
