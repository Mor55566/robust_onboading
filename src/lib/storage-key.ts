/**
 * Where a migrated file lives in S3, and how the app addresses it. Pure
 * helpers (no AWS SDK) so they can be unit-tested and shared with scripts.
 */

export type StoredFileKind =
  | "fa" // file_attachments (documents)
  | "ea" // employee_document_attachments
  | "cx" // complexes.contract_file_url
  | "sp" // suppliers.contract_url
  | "rc" // residents.contract_url (management contract)
  | "rl" // residents.lease_contract_url
  | "ta"; // task_attachments

export const STORED_FILE_KINDS: readonly StoredFileKind[] = ["fa", "ea", "cx", "sp", "rc", "rl", "ta"];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isStoredFileKind(value: string): value is StoredFileKind {
  return (STORED_FILE_KINDS as readonly string[]).includes(value);
}

/**
 * The route segment is `<uuid><.ext>`: the extension is cosmetic (components
 * decide "is this a PDF / image" from the URL's extension) and is ignored.
 */
export function parseStoredFileId(segment: string): string | null {
  const id = segment.replace(/\.[A-Za-z0-9]{1,8}$/, "");
  return UUID.test(id) ? id.toLowerCase() : null;
}

function safeName(fileName: string): string {
  const cleaned = fileName
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(-80);
  return cleaned || "file";
}

/**
 * `<area>/<complexId>/<ownerId>/<uuid>-<name>`. The original (possibly Hebrew)
 * file name stays in the database; the key only carries an ASCII-safe tail.
 * The database `*_key` column is the source of truth, never re-derived.
 */
export function buildStorageKey(parts: {
  area: "documents" | "employee-files" | "contracts" | "tasks";
  complexId: string;
  ownerId: string;
  uuid: string;
  fileName: string;
}): string {
  return `${parts.area}/${parts.complexId}/${parts.ownerId}/${parts.uuid}-${safeName(parts.fileName)}`;
}
