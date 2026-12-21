import {
  buildCsvTemplate,
  buildExcelTemplate,
  findHeaderIndex,
  normalizeHeader,
  parseRawRows,
  type ImportParseError,
} from "@/lib/data-import";
import { parseMissionNextRun } from "@/lib/mission-import";
import { normalizeLookup } from "@/lib/task-import";

/** Headers of the Visitt scheduled-missions export (only some are read). */
export const MISSION_DESCRIPTION_IMPORT_HEADERS = [
  "שם",
  "בניינים",
  "ריצה הבאה",
  "תיאור",
] as const;

export type MissionDescriptionImportRow = {
  rowNumber: number;
  title: string;
  /** Building names from the file (may be several). */
  buildings: string[];
  description: string;
  /** ISO date (YYYY-MM-DD) of Visitt's next run, when the file has one. */
  nextRun: string | null;
};

/**
 * The Visitt tasks export writes Israeli day-first dates ("22/12/26, 0:00"),
 * unlike the month-first dates the scheduled-missions parser expects.
 */
function parseDayFirstNextRun(value: string): string | null {
  const match = value
    .trim()
    .match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:[,\s].*)?$/);
  if (!match) return parseMissionNextRun(value);
  const day = Number(match[1]);
  const month = Number(match[2]);
  let year = Number(match[3]);
  if (year < 100) year += 2000;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${year}-${pad(month)}-${pad(day)}`;
}

const SAMPLE_ROWS: string[][] = [
  ["בדיקת ארון חירום", "בניין A", "1/1/27, 0:00", "בדיקת כשירות ציוד חירום"],
];

export function buildMissionDescriptionsCsvTemplate(): string {
  return buildCsvTemplate([...MISSION_DESCRIPTION_IMPORT_HEADERS], SAMPLE_ROWS);
}

export function buildMissionDescriptionsExcelTemplate(): string {
  return buildExcelTemplate(
    "Mission descriptions",
    [...MISSION_DESCRIPTION_IMPORT_HEADERS],
    SAMPLE_ROWS.map((row) =>
      row.map((value) => ({ value, type: "String" as const })),
    ),
  );
}

export function parseMissionDescriptionsImportContent(
  content: string,
  fileName: string,
):
  | { rows: MissionDescriptionImportRow[] }
  | { error: ImportParseError; message?: string } {
  const raw = parseRawRows(content, fileName);
  if ("error" in raw) return raw;

  const header = raw.rows[0]!.map((cell) => normalizeHeader(cell));
  const titleIndex = findHeaderIndex(header, ["שם", "משימה", "title", "name"]);
  const descriptionIndex = findHeaderIndex(header, [
    "תיאור",
    "description",
  ]);
  const buildingsIndex = findHeaderIndex(header, [
    "בניינים",
    "buildings",
    "building",
  ]);
  const nextRunIndex = findHeaderIndex(header, [
    "ריצה הבאה",
    "next run",
    "next_run",
  ]);

  if (titleIndex < 0 || descriptionIndex < 0) {
    return { error: "invalid", message: "__missing_required__" };
  }

  const rows: MissionDescriptionImportRow[] = [];
  for (let i = 1; i < raw.rows.length; i += 1) {
    const cells = raw.rows[i]!;
    if (cells.every((cell) => !cell.trim())) continue;

    const rowNumber = i + 1;
    const title = (cells[titleIndex] ?? "").trim();
    if (!title) return { error: "invalidRow", message: `__row__:${rowNumber}` };

    const description = (cells[descriptionIndex] ?? "").trim();
    const nextRun =
      nextRunIndex >= 0 ? parseDayFirstNextRun(cells[nextRunIndex] ?? "") : null;
    // Nothing to apply: no description and no next run.
    if (!description && !nextRun) continue;

    rows.push({
      rowNumber,
      title,
      buildings:
        buildingsIndex >= 0
          ? (cells[buildingsIndex] ?? "")
              .split(/[;,]/)
              .map((name) => name.trim())
              .filter(Boolean)
          : [],
      description,
      nextRun,
    });
  }

  if (rows.length === 0) return { error: "empty" };
  return { rows };
}

export type DescriptionTarget = {
  id: string;
  title: string;
  buildingName: string;
};

/**
 * Picks the existing mission a file row describes: same title, preferring the
 * one in a building the row names. Each mission is claimed at most once, so
 * two same-titled rows land on two different missions (in creation order).
 */
export function matchMissionForDescription(
  row: Pick<MissionDescriptionImportRow, "title" | "buildings">,
  targets: DescriptionTarget[],
  claimed: Set<string>,
): DescriptionTarget | null {
  const title = normalizeLookup(row.title);
  const sameTitle = targets.filter(
    (target) => !claimed.has(target.id) && normalizeLookup(target.title) === title,
  );
  if (sameTitle.length === 0) return null;
  const buildings = new Set(row.buildings.map((name) => normalizeLookup(name)));
  const inBuilding = sameTitle.filter((target) =>
    buildings.has(normalizeLookup(target.buildingName)),
  );
  if (inBuilding.length > 0) return inBuilding[0]!;
  // The row names no known building: only accept an unambiguous title match.
  return row.buildings.length === 0 || sameTitle.length === 1
    ? sameTitle[0]!
    : null;
}
