import type {
  importMissionHistoryAction,
  importTasksAction,
} from "@/app/actions/super-admin";

type ImportActions = {
  tasks: typeof importTasksAction;
  "mission-history": typeof importMissionHistoryAction;
};

/** Sends one batch of import rows. Throws when the server didn't answer it. */
export async function postImportBatch<K extends keyof ImportActions>(
  kind: K,
  complexId: string,
  rows: Parameters<ImportActions[K]>[1],
): Promise<Awaited<ReturnType<ImportActions[K]>>> {
  const response = await fetch(`/api/import/${kind}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ complexId, rows }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** Batches in flight at once. */
export const IMPORT_CONCURRENCY = 4;

/** Runs `run` over the items, a few at a time. */
export async function runInParallel<T>(
  items: T[],
  run: (item: T) => Promise<void>,
  concurrency = IMPORT_CONCURRENCY,
) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) await run(items[next++]!);
    }),
  );
}
