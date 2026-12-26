import { normalizeForComplexGuard } from "@/lib/complex-guard";
import {
  buildCsvTemplate,
  buildExcelTemplate,
  findHeaderIndex,
  normalizeHeader,
  parseRawRows,
  type ImportParseError,
} from "@/lib/data-import";

export type BuildingImportRow = {
  /** 1-based spreadsheet row (header is row 1). */
  rowNumber: number;
  name: string;
  address: string;
};

const HEADERS = ["name", "address"];
const SAMPLE_ROWS = [
  ["בניין A", "הברזל 1, תל אביב"],
  ["בניין B", ""],
];

export function buildBuildingsCsvTemplate(): string {
  return buildCsvTemplate(HEADERS, SAMPLE_ROWS);
}

export function buildBuildingsExcelTemplate(): string {
  return buildExcelTemplate(
    "Buildings",
    HEADERS,
    SAMPLE_ROWS.map((row) => row.map((value) => ({ value, type: "String" as const }))),
  );
}

export function parseBuildingsImportContent(
  content: string,
  fileName: string,
): { rows: BuildingImportRow[] } | { error: ImportParseError } {
  const raw = parseRawRows(content, fileName);
  if ("error" in raw) return raw;

  const header = raw.rows[0].map((cell) => normalizeHeader(cell));
  const nameIndex = findHeaderIndex(header, ["name", "שם", "בניין", "שם הבניין"]);
  const addressIndex = findHeaderIndex(header, ["address", "כתובת"]);
  if (nameIndex < 0) return { error: "invalid" };

  const rows: BuildingImportRow[] = [];
  for (const [index, cells] of raw.rows.slice(1).entries()) {
    const name = (cells[nameIndex] ?? "").trim();
    const address = addressIndex >= 0 ? (cells[addressIndex] ?? "").trim() : "";
    if (!name) {
      if (cells.every((cell) => !cell.trim())) continue;
      return { error: "invalidRow" };
    }
    rows.push({ rowNumber: index + 2, name, address });
  }

  return rows.length > 0 ? { rows } : { error: "empty" };
}

/** Marks each row as new, or skipped when the name already exists (in the complex or earlier in the file). */
export function planBuildingsImport<T extends { name: string }>(
  rows: T[],
  existingNames: string[],
): { row: T; isNew: boolean }[] {
  const seen = new Set(existingNames.map(normalizeForComplexGuard));
  return rows.map((row) => {
    const key = normalizeForComplexGuard(row.name);
    const isNew = !seen.has(key);
    seen.add(key);
    return { row, isNew };
  });
}
