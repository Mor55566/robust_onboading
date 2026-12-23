// Attach the images of a documents export (CSV) to documents that ALREADY
// exist in one complex. Same matching as the app's images upload, but:
//   - never creates or changes a document series (title, tags, resident),
//   - never changes an existing version's dates / creator,
//   - every write is pinned to the given complex id.
// Dry run by default; --apply uploads to S3 and writes.
//
//   npx tsx --env-file=.env.local scripts/attach_document_images.mts <complex-id> <file.csv> [--apply]

import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";
import {
  parseFileAttachmentsImportContent,
  resolveFileAttachmentImportRows,
  type FileAttachmentImportDocument,
} from "../src/lib/file-import";
import { fileNameForMime } from "../src/lib/file-meta";
import { uploadUrlsToS3Settled } from "../src/lib/s3-documents";

const [complexId, csvPath, ...flags] = process.argv.slice(2);
const apply = flags.includes("--apply");
if (!complexId || !/^[0-9a-f-]{36}$/i.test(complexId) || !csvPath) {
  console.error("usage: attach_document_images.mts <complex-id> <file.csv> [--apply]");
  process.exit(1);
}

const db = neon(process.env.DATABASE_URL!);
// Users live in their own database.
const usersDb = neon(process.env.USERS_DATABASE_URL!);
const ctx = () =>
  db`SELECT set_config('app.user_role','super_admin',true), set_config('app.user_id','00000000-0000-0000-0000-000000000000',true), set_config('app.user_complex_ids','{}',true), set_config('app.user_admin_complex_ids','{}',true)`;
async function q(query: ReturnType<typeof db>) {
  const [, rows] = await db.transaction([ctx(), query]);
  return rows as Record<string, unknown>[];
}

const [complex] = await q(db`SELECT id, name FROM complexes WHERE id = ${complexId}`);
if (!complex) {
  console.error(`Complex ${complexId} not found`);
  process.exit(1);
}
console.log(`Complex: ${complex.name} (${complex.id})`);
console.log(apply ? "MODE: APPLY\n" : "MODE: dry run (nothing is written)\n");

const parsed = parseFileAttachmentsImportContent(readFileSync(csvPath, "utf8"), csvPath);
if ("error" in parsed) {
  console.error("CSV parse error:", parsed.error, parsed.message ?? "");
  process.exit(1);
}

const [series, versions, attachments, tags, users] = await Promise.all([
  q(db`SELECT id, title, external_id FROM file_series WHERE complex_id = ${complexId} AND external_id IS NOT NULL`),
  q(db`SELECT f.id, f.series_id, f.version, f.external_id AS file_external_id FROM files f JOIN file_series fs ON fs.id = f.series_id WHERE fs.complex_id = ${complexId}`),
  q(db`SELECT f.series_id, fa.file_id, fa.file_name, fa.mime_type, fa.storage_url, fa.storage_key, f.external_id FROM file_attachments fa JOIN files f ON f.id = fa.file_id JOIN file_series fs ON fs.id = f.series_id WHERE fs.complex_id = ${complexId} AND f.external_id IS NOT NULL ORDER BY fa.created_at`),
  q(db`SELECT id, complex_id, name FROM file_tags WHERE complex_id = ${complexId}`),
  usersDb.transaction([
    usersDb`SELECT set_config('app.user_role','super_admin',true), set_config('app.user_id','00000000-0000-0000-0000-000000000000',true), set_config('app.user_complex_ids','{}',true), set_config('app.user_admin_complex_ids','{}',true)`,
    usersDb`SELECT DISTINCT u.id, u.full_name, ucp.complex_id FROM users u JOIN user_complex_permissions ucp ON ucp.user_id = u.id WHERE ucp.complex_id = ${complexId}`,
  ]).then((r) => r[1] as Record<string, unknown>[]),
]);

const context = {
  complexId,
  existingSeries: series.map((r) => ({ id: r.id as string, title: r.title as string, external_id: r.external_id as string })),
  existingVersions: versions.map((r) => ({ id: r.id as string, series_id: r.series_id as string, version: Number(r.version), file_external_id: (r.file_external_id as string | null) ?? null })),
  existingAttachments: attachments.map((r) => ({ series_id: r.series_id as string, file_id: r.file_id as string, file_name: r.file_name as string, mime_type: r.mime_type as string, storage_url: r.storage_url as string, storage_key: (r.storage_key as string | null) ?? null, external_id: (r.external_id as string | null) ?? null })),
  tags: tags.map((r) => ({ id: r.id as string, complex_id: r.complex_id as string, name: r.name as string })),
  residents: [],
  users: users.map((r) => ({ id: r.id as string, complex_id: r.complex_id as string, full_name: r.full_name as string })),
};

// Resolve one document at a time so one unmatched document doesn't hide the rest.
type Item = Extract<ReturnType<typeof resolveFileAttachmentImportRows>, { ok: true }>["items"][number];
const items: Item[] = [];
for (const row of parsed.rows as FileAttachmentImportDocument[]) {
  const result = resolveFileAttachmentImportRows({ ...context, rows: [row] });
  if (!result.ok) {
    console.log(`SKIP ${row.externalId} v${row.version}: ${result.code} not found in this complex (${result.value})`);
    continue;
  }
  const item = result.items[0]!;
  const toUpload = item.attachments.filter((a) => !a.alreadyOnFile && !a.reuse);
  const reuse = item.attachments.filter((a) => !a.alreadyOnFile && a.reuse);
  const already = item.attachments.filter((a) => a.alreadyOnFile);
  console.log(
    `${item.action === "create" ? "NEW VERSION" : "EXISTING VERSION"} "${item.title}" v${item.version} (series ${item.seriesId}): upload ${toUpload.length}, reuse ${reuse.length}, already there ${already.length}`,
  );
  items.push(item);
}

if (!apply) {
  console.log("\nDry run done. Re-run with --apply to upload and write.");
  process.exit(0);
}

for (const item of items) {
  const toUpload = item.attachments.filter((a) => !a.alreadyOnFile && !a.reuse);
  const reuse = item.attachments.filter((a) => !a.alreadyOnFile && a.reuse);
  if (toUpload.length === 0 && reuse.length === 0) continue;

  const settled = await uploadUrlsToS3Settled(
    toUpload.map((a) => a.storageUrl),
    { complexId, ownerId: item.seriesId },
    { concurrency: 3 },
  );
  const failed = settled.flatMap((s, i) => (s.ok ? [] : [`${toUpload[i]!.storageUrl}: ${String((s.error as Error)?.message ?? s.error)}`]));
  if (failed.length > 0) {
    // All or nothing per document: don't leave it half attached.
    console.log(`FAILED "${item.title}" v${item.version}, nothing written:\n  ${failed.join("\n  ")}`);
    continue;
  }

  const files = [
    ...reuse.map((a) => ({ file_name: a.reuse!.file_name, mime_type: a.reuse!.mime_type, storage_url: a.reuse!.storage_url, storage_key: a.reuse!.storage_key })),
    ...settled.map((s, i) => {
      const file = (s as { ok: true; file: { file_name: string; mime_type: string; storage_url: string } }).file;
      const source = toUpload[i]!;
      return {
        file_name: fileNameForMime(source.fileName || file.file_name, file.mime_type || source.mimeType),
        mime_type: file.mime_type || source.mimeType,
        storage_url: file.storage_url,
        storage_key: file.storage_url.slice("s3://".length),
      };
    }),
  ];

  const queries = [ctx()];
  if (item.action === "create") {
    // Only inserts when the series belongs to this complex.
    queries.push(db`
      INSERT INTO files (id, series_id, version, start_date, expiration_date, created_by_user_id, created_at, external_id)
      SELECT ${item.id}, fs.id, ${item.version}, ${item.startDate}, ${item.expirationDate}, ${item.createdByUserId}::uuid,
             COALESCE(${item.createdAt}::timestamptz, now()), ${item.fileExternalId}
      FROM file_series fs
      WHERE fs.id = ${item.seriesId} AND fs.complex_id = ${complexId}
    `);
  }
  // The file must belong to a series of this complex, or nothing is inserted.
  queries.push(db`
    INSERT INTO file_attachments (file_id, file_name, mime_type, storage_url, storage_key)
    SELECT f.id, x.file_name, x.mime_type, x.storage_url, x.storage_key
    FROM unnest(${files.map((f) => f.file_name)}::text[], ${files.map((f) => f.mime_type)}::text[], ${files.map((f) => f.storage_url)}::text[], ${files.map((f) => f.storage_key)}::text[])
      AS x(file_name, mime_type, storage_url, storage_key)
    JOIN files f ON f.id = ${item.id}
    JOIN file_series fs ON fs.id = f.series_id AND fs.complex_id = ${complexId}
    WHERE NOT EXISTS (
      SELECT 1 FROM file_attachments fa
      WHERE fa.file_id = f.id AND (fa.file_name = x.file_name OR fa.storage_url = x.storage_url)
    )
    RETURNING id
  `);
  const results = await db.transaction(queries);
  const inserted = (results[results.length - 1] as unknown[]).length;
  console.log(`DONE "${item.title}" v${item.version}: ${inserted} images attached`);
}
