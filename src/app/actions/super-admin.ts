"use server";

import { revalidatePath } from "next/cache";
import { randomUUID } from "crypto";
import { z } from "zod";
import { hashPassword, requireUser } from "@/lib/auth";
import { sql } from "@/lib/db";
import { usersSql } from "@/lib/users-db";
import { getDictionary } from "@/i18n/get-dictionary";
import type { Dictionary } from "@/i18n/dictionaries/en";
import { t } from "@/i18n/t";
import { fileNameForMime, type UploadedFile } from "@/lib/file-meta";
import {
  S3ConfigError,
  S3UploadError,
  uploadDocumentsFromUrlsToS3,
  uploadUrlsToS3Settled,
  type S3UploadedDocument,
  type SettledS3Upload,
} from "@/lib/s3-documents";
import {
  normalizeLookup,
  findUnknownBuildingNames,
  resolveTaskImportRows,
  type ResolvedTaskImportMessage,
  type ResolvedTaskImportRow,
  type TaskImportBuilding,
  type TaskImportRow,
} from "@/lib/task-import";
import {
  planAreasImport,
  type AreaImportFloor,
  type EquipmentLocationArea,
} from "@/lib/area-import";
import {
  planCategoriesImport,
  type CategoryImportPlanItem,
  type CategoryImportRow,
} from "@/lib/category-import";
import { planTaskCategories } from "@/lib/task-category-tree";
import {
  applyNextRunToSchedule,
  expandMissionRowsFromTransport,
  resolveMissionImportRows,
  type MissionImportRow,
  type ParsedMissionSchedule,
} from "@/lib/mission-import";
import {
  matchMissionForDescription,
  type DescriptionTarget,
  type MissionDescriptionImportRow,
} from "@/lib/mission-description-import";
import {
  classifyMissionHistoryImportRows,
  type MissionHistoryImportRow,
  type MissionHistoryTemplateMatch,
  type ResolvedMissionHistoryImportRow,
} from "@/lib/mission-history-import";
import {
  cloudinaryPublicIdFromSource,
  isCloudinaryStorageUrl,
  planFileTagsImport,
  planMissingFileTags,
  resolveFileAttachmentImportRows,
  resolveFileImportRows,
  type FileAttachmentImportDocument,
  type FileImportRow,
  type FileTagImportPlanItem,
  type FileTagImportRow,
} from "@/lib/file-import";
import { listResidentsForImport, residentSql } from "@/lib/resident-db";
import type { ResidentImportRow } from "@/lib/resident-import";
import {
  RESIDENT_ADMIN_ROLE,
  type ResidentUserImportRow,
} from "@/lib/resident-user-import";
import { isAdminSourceRole, isVisittUser, type UserImportRow } from "@/lib/user-import";
import type { FloorImportRow } from "@/lib/data-import";
import { importAreasAction } from "@/app/actions/admin-shared";
import { syncTemplateChecklistsViaApi } from "@/lib/missions-cron";
import type { AreaImportRow } from "@/lib/area-import";
import {
  resolveAutomationImportRows,
  type AutomationImportLookup,
  type AutomationImportRow,
} from "@/lib/automation-import";

const ATTACHMENT_SOURCE_SYSTEM = "visitt";
const MISSION_HISTORY_ATTACHMENT_SOURCE_SYSTEM = "visitt-mission-history";

type ImportBuilding = { id: string; name: string };

function normalizeBuildingMatch(value: string) {
  return value
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase();
}

function buildingsForAreaRow(
  row: AreaImportRow,
  inferredName: string | null,
  byName: Map<string, ImportBuilding[]>,
  buildings: ImportBuilding[],
) {
  const explicitName = row.building?.trim() || inferredName;
  if (explicitName) {
    return byName.get(normalizeBuildingMatch(explicitName)) ?? [];
  }

  const location = normalizeBuildingMatch(row.location);
  const locationMatches = buildings.filter((building) => {
    const name = normalizeBuildingMatch(building.name);
    return location === name || location.startsWith(`${name} /`);
  });
  if (locationMatches.length < 2) return locationMatches;

  const longestNameLength = Math.max(
    ...locationMatches.map((building) => normalizeBuildingMatch(building.name).length),
  );
  return locationMatches.filter(
    (building) => normalizeBuildingMatch(building.name).length === longestNameLength,
  );
}

/**
 * Validates the complex selected in the app header and confirms it exists.
 * Every import action scopes its name/ID lookups to this complex so a row
 * can never resolve to (or overwrite) data belonging to another complex.
 */
async function resolveImportComplexId(complexId: unknown): Promise<string | null> {
  const parsed = z.string().uuid().safeParse(complexId);
  if (!parsed.success) return null;
  const rows = await sql`SELECT id FROM complexes WHERE id = ${parsed.data} LIMIT 1`;
  return rows.length > 0 ? parsed.data : null;
}

export type DeletableTicket = {
  id: string;
  name: string;
};

async function loadAutomationImportLookup(complexId: string): Promise<AutomationImportLookup | null> {
  const [complex, buildings, categories, users] = await Promise.all([
    sql`SELECT id FROM complexes WHERE id = ${complexId} LIMIT 1`,
    sql`SELECT id, name FROM buildings WHERE complex_id = ${complexId} ORDER BY name`,
    sql`SELECT id, name, parent_category_id FROM task_categories WHERE complex_id = ${complexId} ORDER BY name`,
    usersSql`
      SELECT DISTINCT u.id, u.full_name
      FROM users u
      JOIN user_complex_permissions ucp ON ucp.user_id = u.id
      WHERE ucp.complex_id = ${complexId}
      ORDER BY u.full_name
    `,
  ]);
  if (!complex.length) return null;
  return {
    buildings: buildings.map((row) => ({ id: row.id as string, name: row.name as string })),
    categories: categories.map((row) => ({
      id: row.id as string,
      name: row.name as string,
      parentId: (row.parent_category_id as string | null) ?? null,
    })),
    users: users.map((row) => ({ id: row.id as string, name: row.full_name as string })),
  };
}

/** Review step: per-row warnings (unknown users) and rows that won't be imported. */
export async function previewAutomationImportAction(
  complexId: string,
  rows: AutomationImportRow[],
): Promise<{
  error?: string;
  rows?: Array<{ rowNumber: number; warnings: string[]; skipped: string | null }>;
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") return { error: dict.errors.unauthorized };
  const parsedComplexId = z.string().uuid().safeParse(complexId);
  if (!parsedComplexId.success || !Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.automationsUploadInvalid };
  }
  const lookup = await loadAutomationImportLookup(parsedComplexId.data);
  if (!lookup) return { error: dict.admin.complexNotFound };
  const resolved = resolveAutomationImportRows(rows, lookup);
  if (!resolved.ok) {
    return { error: t(dict.superAdmin.uploadRowError, { row: resolved.rowNumber, message: resolved.message }) };
  }
  return {
    rows: [
      ...resolved.rows.map((row) => ({ rowNumber: row.rowNumber, warnings: row.warnings, skipped: null })),
      ...resolved.skipped.map((row) => ({ rowNumber: row.rowNumber, warnings: [], skipped: row.message })),
    ],
  };
}

export async function importAutomationsAction(
  complexId: string,
  rows: AutomationImportRow[],
): Promise<{ error?: string; created?: number; updated?: number }> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") return { error: dict.errors.unauthorized };
  const parsedComplexId = z.string().uuid().safeParse(complexId);
  if (!parsedComplexId.success || !Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.automationsUploadInvalid };
  }

  const lookup = await loadAutomationImportLookup(parsedComplexId.data);
  if (!lookup) return { error: dict.admin.complexNotFound };

  // Rows whose users all failed to resolve are in `resolved.skipped` and aren't written.
  const resolved = resolveAutomationImportRows(rows, lookup);
  if (!resolved.ok) {
    return { error: t(dict.superAdmin.uploadRowError, { row: resolved.rowNumber, message: resolved.message }) };
  }

  let created = 0;
  let updated = 0;
  const queries: ReturnType<typeof sql>[] = [];
  for (const row of resolved.rows) {
    const existing = await sql`
      SELECT id FROM automation_rules
      WHERE complex_id = ${parsedComplexId.data}
        AND name = ${row.name}
        AND archived_at IS NULL
      ORDER BY created_at DESC
      LIMIT 1
    `;
    const id = (existing[0]?.id as string | undefined) ?? randomUUID();
    if (existing.length) {
      updated += 1;
      queries.push(sql`
        UPDATE automation_rules SET
          trigger_type = ${row.triggerType}, delay_value = ${row.delayValue}, delay_unit = ${row.delayUnit},
          filter_urgencies = ${row.priorities}, building_ids = ${row.buildingIds},
          category_ids = ${row.categoryIds}, subcategory_ids = ${row.subcategoryIds},
          floor_ids = ARRAY[]::uuid[], area_ids = ARRAY[]::uuid[], equipment_ids = ARRAY[]::uuid[],
          action_type = ${row.actionType}, action_urgency = ${row.actionUrgency}, is_active = true
        WHERE id = ${id}
      `);
      queries.push(sql`DELETE FROM automation_rule_users WHERE automation_rule_id = ${id}`);
    } else {
      created += 1;
      queries.push(sql`
        INSERT INTO automation_rules (
          id, complex_id, name, trigger_type, delay_value, delay_unit,
          filter_urgencies, building_ids, category_ids, subcategory_ids,
          floor_ids, area_ids, equipment_ids, action_type, action_urgency,
          created_by_user_id, is_active
        ) VALUES (
          ${id}, ${parsedComplexId.data}, ${row.name}, ${row.triggerType}, ${row.delayValue}, ${row.delayUnit},
          ${row.priorities}, ${row.buildingIds}, ${row.categoryIds}, ${row.subcategoryIds},
          ARRAY[]::uuid[], ARRAY[]::uuid[], ARRAY[]::uuid[], ${row.actionType},
          ${row.actionUrgency}, ${user.id}, true
        )
      `);
    }
    if (row.userIds.length) {
      queries.push(sql`
        INSERT INTO automation_rule_users (automation_rule_id, user_id)
        SELECT ${id}, unnest(${row.userIds}::uuid[])
      `);
    }
  }

  try {
    await sql.transaction(queries);
  } catch (error) {
    console.error("importAutomationsAction failed:", error);
    return { error: dict.superAdmin.automationsUploadFailed };
  }
  revalidatePath("/all-tasks");
  revalidatePath("/profile");
  return { created, updated };
}

export async function importAreasForSuperAdminAction(
  complexId: string,
  rows: AreaImportRow[],
  /** When set, every row goes to this building and the CSV's building column is ignored. */
  buildingId?: string | null,
): Promise<{
  error?: string;
  created?: number;
  updated?: number;
  skipped?: number;
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") return { error: dict.errors.unauthorized };
  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.areasUploadEmpty };
  }
  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) return { error: dict.admin.complexNotFound };

  const buildingRows = await sql`
    SELECT id, name FROM buildings WHERE complex_id = ${scopedComplexId} ORDER BY name ASC
  `;
  const buildings = buildingRows.map((row) => ({
    id: row.id as string,
    name: row.name as string,
  }));
  const byName = new Map<string, Array<{ id: string; name: string }>>();
  for (const building of buildings) {
    const key = normalizeBuildingMatch(building.name);
    byName.set(key, [...(byName.get(key) ?? []), building]);
  }

  const forcedBuilding = buildingId
    ? buildings.find((building) => building.id === buildingId)
    : undefined;
  if (buildingId && !forcedBuilding) return { error: dict.admin.buildingNotFound };

  const explicitNames = new Set(
    rows.map((row) => row.building?.trim()).filter((name): name is string => Boolean(name)),
  );
  const inferredName = explicitNames.size === 1 ? [...explicitNames][0]! : null;
  const grouped = new Map<string, AreaImportRow[]>();
  let skipped = 0;

  for (const row of rows) {
    const matches = forcedBuilding
      ? [forcedBuilding]
      : buildingsForAreaRow(row, inferredName, byName, buildings);
    if (matches.length !== 1) {
      // Already surfaced (and confirmed by the user) as a red row in the
      // preview step — skip it here rather than aborting the whole import.
      skipped += 1;
      continue;
    }
    const buildingId = matches[0]!.id;
    grouped.set(buildingId, [...(grouped.get(buildingId) ?? []), row]);
  }

  let created = 0;
  let updated = 0;
  for (const [buildingId, buildingRows] of grouped) {
    const result = await importAreasAction(buildingId, buildingRows, {
      skipExisting: true,
    });
    if (result.error) return { error: result.error };
    created += result.created ?? 0;
    updated += result.updated ?? 0;
    skipped += result.skipped ?? 0;
  }

  revalidatePath("/super-admin");
  return { created, updated, skipped };
}

export async function previewAreasForSuperAdminAction(
  complexId: string,
  rows: AreaImportRow[],
  /** When set, every row goes to this building and the CSV's building column is ignored. */
  buildingId?: string | null,
): Promise<{
  error?: string;
  rows?: Array<{
    key: string;
    label: string;
    detail: string;
    action: "create" | "update" | "skip" | "error";
  }>;
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") return { error: dict.errors.unauthorized };
  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.areasUploadEmpty };
  }
  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) return { error: dict.admin.complexNotFound };

  const [buildingRows, floors, areas] = await Promise.all([
    sql`SELECT id, name FROM buildings WHERE complex_id = ${scopedComplexId} ORDER BY name ASC`,
    sql`
      SELECT id, name, number, building_id FROM floors
      WHERE building_id IN (SELECT id FROM buildings WHERE complex_id = ${scopedComplexId})
    `,
    sql`
      SELECT id, name, floor_id, parent_area_id, external_id, area_type, qr_code, building_id
      FROM areas
      WHERE building_id IN (SELECT id FROM buildings WHERE complex_id = ${scopedComplexId})
    `,
  ]);
  const buildings = buildingRows.map((row) => ({
    id: row.id as string,
    name: row.name as string,
  }));
  const byName = new Map<string, Array<{ id: string; name: string }>>();
  for (const building of buildings) {
    const key = normalizeBuildingMatch(building.name);
    byName.set(key, [...(byName.get(key) ?? []), building]);
  }

  const forcedBuilding = buildingId
    ? buildings.find((building) => building.id === buildingId)
    : undefined;
  if (buildingId && !forcedBuilding) return { error: dict.admin.buildingNotFound };

  const explicitNames = new Set(
    rows.map((row) => row.building?.trim()).filter((name): name is string => Boolean(name)),
  );
  const inferredName = explicitNames.size === 1 ? [...explicitNames][0]! : null;
  const grouped = new Map<string, { building: { id: string; name: string }; rows: AreaImportRow[] }>();
  const previewRows: Array<{
    key: string;
    label: string;
    detail: string;
    action: "create" | "update" | "skip" | "error";
  }> = [];

  for (const row of rows) {
    const buildingName = row.building?.trim() || inferredName;
    const matches = forcedBuilding
      ? [forcedBuilding]
      : buildingsForAreaRow(row, inferredName, byName, buildings);
    if (matches.length !== 1) {
      previewRows.push({
        key: `area-building-error-${row.rowNumber}`,
        label: row.name || `#${row.rowNumber}`,
        detail: t(dict.superAdmin.areaBuildingNotFound, {
          name: buildingName || row.name,
        }),
        action: "error",
      });
      continue;
    }
    const building = matches[0]!;
    const group = grouped.get(building.id) ?? { building, rows: [] };
    group.rows.push(row);
    grouped.set(building.id, group);
  }

  for (const { building, rows: buildingRows } of grouped.values()) {
    const buildingAreas = areas.filter((row) => row.building_id === building.id);
    const existingByExternalId = new Map(
      buildingAreas
        .filter((row) => String(row.external_id ?? "").trim())
        .map((row) => [
          String(row.external_id).trim().toLocaleLowerCase(),
          row,
        ]),
    );
    const skippedRows = buildingRows.filter(
      (row) => {
        const existing = existingByExternalId.get(
          row.externalId.trim().toLocaleLowerCase(),
        );
        return Boolean(existing) && String(existing!.name).trim() === row.name.trim();
      },
    );
    const updatedRows = buildingRows.flatMap((row) => {
      const existing = existingByExternalId.get(
        row.externalId.trim().toLocaleLowerCase(),
      );
      if (!existing || String(existing.name).trim() === row.name.trim()) return [];
      return [{ row, previousName: String(existing.name) }];
    });
    const rowsToCreate = buildingRows.filter(
      (row) =>
        !existingByExternalId.has(row.externalId.trim().toLocaleLowerCase()),
    );
    const plan = planAreasImport({
      rows: rowsToCreate,
      floors: floors
        .filter((row) => row.building_id === building.id)
        .map((row) => ({
          id: row.id as string,
          name: row.name as string,
          number: Number(row.number),
        })),
      areas: buildingAreas
        .map((row) => ({
          id: row.id as string,
          name: row.name as string,
          floor_id: (row.floor_id as string | null) ?? null,
          parent_area_id: (row.parent_area_id as string | null) ?? null,
          external_id: (row.external_id as string | null) ?? null,
          area_type: (row.area_type as string | null) ?? null,
          qr_code: (row.qr_code as string | null) ?? null,
        })),
      buildingName: building.name,
      matchExistingByExternalIdOnly: true,
    });
    const rowsToCreateByNumber = new Map(rowsToCreate.map((row) => [row.rowNumber, row]));

    previewRows.push(
      ...skippedRows.map((row) => ({
        key: `area-skip-${row.rowNumber}-${row.externalId}`,
        label: row.name,
        detail: [building.name, row.location].filter(Boolean).join(" · "),
        action: "skip" as const,
      })),
      ...updatedRows.map(({ row, previousName }) => ({
        key: `area-update-${row.rowNumber}-${row.externalId}`,
        label: row.name,
        detail: t(dict.admin.areasUploadPreviewChangeName, {
          from: previousName,
          to: row.name,
        }),
        action: "update" as const,
      })),
      ...plan.createdParents.map((item) => ({
        key: `area-parent-${item.rowNumber}-${item.areaId}`,
        label: item.name,
        detail: [building.name, item.locationLabel || item.name].filter(Boolean).join(" · "),
        action: "create" as const,
      })),
      ...plan.items.map((item) => ({
        key: `area-${item.rowNumber}-${item.areaId}`,
        label: item.name,
        detail: [building.name, item.locationLabel].filter(Boolean).join(" · "),
        action: item.action === "update" ? ("skip" as const) : ("create" as const),
      })),
      // Rows that failed to resolve (e.g. an unknown floor) — will NOT be
      // uploaded. Always shown to the user, never silently dropped.
      ...plan.issues.map((issue) => ({
        key: `area-error-${issue.rowNumber}-${issue.code}`,
        label: rowsToCreateByNumber.get(issue.rowNumber)?.name || `#${issue.rowNumber}`,
        detail: issue.message,
        action: "error" as const,
      })),
    );
  }

  return { rows: previewRows };
}

export async function importFloorsAction(
  complexId: string,
  rows: FloorImportRow[],
  buildingId: string,
): Promise<{
  error?: string;
  created?: number;
  updated?: number;
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }

  const parsedBuildingId = z.string().uuid().safeParse(buildingId);
  if (!parsedBuildingId.success) {
    return { error: dict.superAdmin.floorsUploadBuildingRequired };
  }

  const parsed = z.array(z.object({
    rowNumber: z.number().int().positive(),
    externalId: z.string().trim().max(500),
    name: z.string().trim().min(1).max(500),
    number: z.number().int(),
  })).min(1).max(10_000).safeParse(rows);
  if (!parsed.success) {
    return { error: dict.superAdmin.floorsUploadInvalidRow };
  }

  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) return { error: dict.admin.complexNotFound };

  // Existing floors are matched (by external_id) only within the selected
  // complex — a match elsewhere would otherwise get moved into this building.
  const [buildingRows, floorRows] = await Promise.all([
    sql`
      SELECT id FROM buildings
      WHERE id = ${parsedBuildingId.data} AND complex_id = ${scopedComplexId}
    `,
    sql`
      SELECT id, building_id, name, number, external_id FROM floors
      WHERE building_id IN (SELECT id FROM buildings WHERE complex_id = ${scopedComplexId})
    `,
  ]);
  if (buildingRows.length === 0) {
    return { error: dict.superAdmin.floorBuildingNotFound };
  }
  const targetBuildingId = parsedBuildingId.data;
  const normalized = (value: string) => value.trim().toLocaleLowerCase();

  const incomingExternalIds = new Set<string>();
  const claimedFloorIds = new Set<string>();
  const existingByExternalId = new Map<string, typeof floorRows>();
  for (const floor of floorRows) {
    const externalId = String(floor.external_id ?? "").trim();
    if (!externalId) continue;
    const key = normalized(externalId);
    existingByExternalId.set(key, [...(existingByExternalId.get(key) ?? []), floor]);
  }

  const planned: Array<{
    id: string;
    buildingId: string;
    externalId: string | null;
    name: string;
    number: number;
    isNew: boolean;
    rowNumber: number;
  }> = [];

  function rowError(rowNumber: number, message: string) {
    return { error: t(dict.superAdmin.uploadRowError, { row: rowNumber, message }) };
  }

  for (const row of parsed.data) {
    const externalId = row.externalId.trim();
    if (externalId) {
      const externalKey = normalized(externalId);
      if (incomingExternalIds.has(externalKey)) {
        return rowError(row.rowNumber, dict.superAdmin.floorsUploadDuplicateExternalId);
      }
      incomingExternalIds.add(externalKey);
    }

    const byExternal = externalId
      ? existingByExternalId.get(normalized(externalId)) ?? []
      : [];
    if (byExternal.length > 1) {
      return rowError(row.rowNumber, dict.superAdmin.floorsUploadInvalidRow);
    }
    // Level 0 has no per-building uniqueness (any number of floors can share it),
    // so it never resolves to a single "the floor at this level" match.
    const byBuildingAndNumber = row.number === 0 ? [] : floorRows.filter((floor) =>
      floor.building_id === targetBuildingId && Number(floor.number) === row.number,
    );
    if (
      byExternal[0] &&
      byBuildingAndNumber[0] &&
      byExternal[0].id !== byBuildingAndNumber[0].id
    ) {
      return rowError(row.rowNumber, dict.superAdmin.floorsUploadInvalidRow);
    }
    const existing = byExternal[0] ?? (byBuildingAndNumber.length === 1
      ? byBuildingAndNumber[0]
      : undefined);
    if (existing && claimedFloorIds.has(existing.id as string)) {
      return rowError(row.rowNumber, dict.superAdmin.floorsUploadInvalidRow);
    }
    if (existing) claimedFloorIds.add(existing.id as string);

    planned.push({
      id: existing ? existing.id as string : randomUUID(),
      buildingId: targetBuildingId,
      externalId: externalId || (existing?.external_id as string | null) || null,
      name: row.name,
      number: row.number,
      isNew: !existing,
      rowNumber: row.rowNumber,
    });
  }

  const duplicateLevels = new Map<string, number>();
  for (const floor of planned) {
    if (floor.number === 0) continue;
    const key = `${floor.buildingId}:${floor.number}`;
    const firstRowNumber = duplicateLevels.get(key);
    if (firstRowNumber !== undefined) {
      return rowError(
        floor.rowNumber,
        t(dict.superAdmin.floorsUploadDuplicateLevel, { row: firstRowNumber }),
      );
    }
    duplicateLevels.set(key, floor.rowNumber);
  }

  const temporaryBase = -2_000_000;
  const parkQueries = planned.filter((floor) => !floor.isNew).map((floor, index) => sql`
    UPDATE floors SET number = ${temporaryBase - index} WHERE id = ${floor.id}
  `);
  const writeQueries = planned.map((floor) => floor.isNew ? sql`
    INSERT INTO floors (id, building_id, name, number, external_id)
    VALUES (${floor.id}, ${floor.buildingId}, ${floor.name}, ${floor.number}, ${floor.externalId})
  ` : sql`
    UPDATE floors
    SET building_id = ${floor.buildingId}, name = ${floor.name},
        number = ${floor.number}, external_id = ${floor.externalId}
    WHERE id = ${floor.id}
  `);

  try {
    await sql.transaction([...parkQueries, ...writeQueries]);
  } catch (error) {
    console.error("importFloorsAction failed:", error);
    const dbError = error as { message?: string; detail?: string };
    const detail = dbError.detail || dbError.message;
    return {
      error: detail
        ? `${dict.superAdmin.floorsUploadFailed} (${detail})`
        : dict.superAdmin.floorsUploadFailed,
    };
  }

  revalidatePath("/buildings");
  revalidatePath("/super-admin");
  return {
    created: planned.filter((floor) => floor.isNew).length,
    updated: planned.filter((floor) => !floor.isNew).length,
  };
}

export async function getDeletableTicketsAction(complexId: string): Promise<{
  error?: string;
  tickets?: DeletableTicket[];
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }

  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) {
    return { error: dict.admin.complexNotFound };
  }

  // tasks has no complex_id; the complex comes from building_id -> buildings.
  const rows = await sql`
    SELECT t.id, t.title, t.description
    FROM tasks t
    JOIN buildings b ON b.id = t.building_id
    WHERE t.type = 'task'
      AND b.complex_id = ${scopedComplexId}
    ORDER BY t.created_at DESC, t.id DESC
  `;

  return {
    tickets: rows.map((row) => ({
      id: row.id as string,
      name:
        ((row.title as string | null) ?? "").trim() ||
        ((row.description as string | null) ?? "").trim() ||
        (row.id as string),
    })),
  };
}

export async function deleteTicketsAction(
  complexId: string,
  ticketIds: string[],
): Promise<{
  error?: string;
  success?: string;
  deleted?: number;
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }

  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) {
    return { error: dict.admin.complexNotFound };
  }

  const parsed = z.array(z.string().uuid()).min(1).max(10_000).safeParse(ticketIds);
  if (!parsed.success) {
    return { error: dict.errors.invalidInput };
  }
  const ids = [...new Set(parsed.data)];

  const tickets = await sql`
    SELECT t.id
    FROM tasks t
    JOIN buildings b ON b.id = t.building_id
    WHERE t.id = ANY(${ids}::uuid[])
      AND t.type = 'task'
      AND b.complex_id = ${scopedComplexId}
  `;
  const validIds = tickets.map((row) => row.id as string);
  if (validIds.length === 0) {
    return { error: dict.superAdmin.deleteTicketsNoneSelected };
  }

  try {
    await sql.transaction([
      sql`
        DELETE FROM task_attachment_sources
        WHERE task_attachment_id IN (
          SELECT id FROM task_attachments
          WHERE task_id = ANY(${validIds}::uuid[])
        )
      `,
      sql`DELETE FROM task_attachments WHERE task_id = ANY(${validIds}::uuid[])`,
      sql`DELETE FROM notifications WHERE ticket_id = ANY(${validIds}::uuid[])`,
      sql`DELETE FROM tasks WHERE id = ANY(${validIds}::uuid[]) AND type = 'task'`,
    ]);
  } catch (error) {
    console.error("deleteTicketsAction failed:", error);
    const dbError = error as { message?: string; detail?: string };
    const detail = dbError.detail || dbError.message;
    return {
      error: detail
        ? `${dict.superAdmin.deleteTicketsFailed} (${detail})`
        : dict.superAdmin.deleteTicketsFailed,
    };
  }

  revalidatePath("/");
  revalidatePath("/my-tasks");
  revalidatePath("/all-tasks");
  revalidatePath("/profile");

  return {
    success: t(dict.superAdmin.deleteTicketsSuccess, { count: validIds.length }),
    deleted: validIds.length,
  };
}

export type DeletableMission = {
  id: string;
  name: string;
};

export async function getDeletableMissionsAction(complexId: string): Promise<{
  error?: string;
  missions?: DeletableMission[];
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }

  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) {
    return { error: dict.admin.complexNotFound };
  }

  const rows = await sql`
    SELECT
      t.id,
      t.title,
      t.description
    FROM tasks t
    JOIN buildings b ON b.id = t.building_id
    WHERE t.type = 'template-mission'
      AND t.is_hidden IS NOT TRUE
      AND b.complex_id = ${scopedComplexId}
    ORDER BY t.title ASC NULLS LAST, t.created_at DESC, t.id DESC
  `;

  return {
    missions: rows.map((row) => ({
      id: row.id as string,
      name:
        ((row.title as string | null) ?? "").trim() ||
        ((row.description as string | null) ?? "").trim() ||
        (row.id as string),
    })),
  };
}

export async function deleteMissionsAction(
  complexId: string,
  missionIds: string[],
): Promise<{
  error?: string;
  success?: string;
  deleted?: number;
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }

  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) {
    return { error: dict.admin.complexNotFound };
  }

  const parsed = z.array(z.string().uuid()).min(1).max(10_000).safeParse(missionIds);
  if (!parsed.success) {
    return { error: dict.errors.invalidInput };
  }
  const ids = [...new Set(parsed.data)];

  const templates = await sql`
    SELECT t.id
    FROM tasks t
    JOIN buildings b ON b.id = t.building_id
    WHERE t.id = ANY(${ids}::uuid[])
      AND t.type = 'template-mission'
      AND t.is_hidden IS NOT TRUE
      AND b.complex_id = ${scopedComplexId}
  `;
  const templateIds = templates.map((row) => row.id as string);
  if (templateIds.length === 0) {
    return { error: dict.superAdmin.deleteMissionsNoneSelected };
  }

  // tasks can't be deleted by app_user (no DELETE privilege), so missions are
  // hidden — the same way the app itself removes a mission — and their
  // schedules paused so no new occurrences are generated. Occurrences
  // (history and open missions) are left as they are.
  try {
    await sql.transaction([
      sql`
        UPDATE mission_schedules
        SET paused_at = COALESCE(paused_at, now()), updated_at = now()
        WHERE template_mission_id = ANY(${templateIds}::uuid[])
      `,
      sql`
        UPDATE tasks
        SET is_hidden = true, updated_at = now()
        WHERE id = ANY(${templateIds}::uuid[])
          AND type = 'template-mission'
      `,
    ]);
  } catch (error) {
    console.error("deleteMissionsAction failed:", error);
    const dbError = error as { message?: string; detail?: string };
    const detail = dbError.detail || dbError.message;
    return {
      error: detail
        ? `${dict.superAdmin.deleteMissionsFailed} (${detail})`
        : dict.superAdmin.deleteMissionsFailed,
    };
  }

  revalidatePath("/");
  revalidatePath("/missions");
  revalidatePath("/scheduled-missions");
  revalidatePath("/profile");

  return {
    success: t(dict.superAdmin.deleteMissionsSuccess, { count: templateIds.length }),
    deleted: templateIds.length,
  };
}

export async function importResidentsAction(
  complexId: string,
  rows: ResidentImportRow[],
): Promise<{
  error?: string;
  success?: string;
  created?: number;
  updated?: number;
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.residentsUploadEmpty };
  }

  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) {
    return { error: dict.superAdmin.complexNotFound };
  }
  complexId = scopedComplexId;

  const buildings = await sql`
    SELECT id, name
    FROM buildings
    WHERE complex_id = ${complexId}
    ORDER BY sort_order ASC, name ASC
  `;
  const byName = new Map<string, string[]>();
  for (const building of buildings) {
    const key = (building.name as string).trim().toLocaleLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), building.id as string]);
  }

  const incomingExternalIds = new Set<string>();
  for (const row of rows) {
    if (
      !row ||
      typeof row.externalId !== "string" ||
      typeof row.name !== "string" ||
      typeof row.building !== "string" ||
      !row.externalId.trim() ||
      !row.name.trim()
    ) {
      return { error: dict.superAdmin.residentsUploadInvalidRow };
    }
    const normalizedExternalId = row.externalId.trim().toLocaleLowerCase();
    if (incomingExternalIds.has(normalizedExternalId)) {
      return { error: dict.superAdmin.residentsUploadInvalidRow };
    }
    incomingExternalIds.add(normalizedExternalId);
  }

  let created = 0;
  let updated = 0;
  // A building that doesn't match exactly one in the complex doesn't block the
  // tenant: it is imported without it, and reported in the success message.
  const unmatchedBuildings = new Set<string>();
  let withoutBuilding = 0;
  const queries = [];
  for (const row of rows) {
    const building = row.building.trim();
    const matches = byName.get(building.toLocaleLowerCase()) ?? [];
    const buildingId = matches.length === 1 ? matches[0]! : null;
    if (building && !buildingId) {
      unmatchedBuildings.add(building);
      withoutBuilding += 1;
    }
    const externalId = row.externalId.trim();
    const displayName = row.name.trim();
    const billingAddress = row.billingAddress?.trim() || null;
    const contacts = Array.isArray(row.contacts) ? row.contacts : [];
    queries.push(residentSql`
      WITH resident_upsert AS (
        INSERT INTO residents (complex_id, external_id, name, billing_address)
        VALUES (${complexId}, ${externalId}, ${displayName}, ${billingAddress})
        ON CONFLICT (complex_id, external_id)
        WHERE external_id IS NOT NULL AND deleted_at IS NULL
        DO UPDATE SET name = EXCLUDED.name, billing_address = EXCLUDED.billing_address
        RETURNING id, (xmax = 0) AS inserted
      ), target_building AS (
        SELECT ${buildingId}::uuid AS id
      ), location_upsert AS (
        INSERT INTO resident_locations (resident_id, purpose, location_type, location_id)
        SELECT resident_upsert.id, 'occupancy', 'building', target_building.id
        FROM resident_upsert, target_building
        WHERE target_building.id IS NOT NULL
        ON CONFLICT (resident_id, purpose, location_type, location_id)
        DO UPDATE SET updated_at = now()
      ), contacts_data AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(contacts)}::jsonb)
          AS c(name text, role text)
      ), contacts_update AS (
        UPDATE resident_users ru
        SET role = contacts_data.role
        FROM contacts_data, resident_upsert
        WHERE ru.resident_id = resident_upsert.id
          AND lower(ru.name) = lower(contacts_data.name)
          AND ru.deleted_at IS NULL
        RETURNING lower(ru.name) AS matched_name
      ), contacts_insert AS (
        INSERT INTO resident_users (resident_id, name, role)
        SELECT resident_upsert.id, contacts_data.name, contacts_data.role
        FROM contacts_data, resident_upsert
        WHERE NOT EXISTS (
          SELECT 1 FROM contacts_update
          WHERE contacts_update.matched_name = lower(contacts_data.name)
        )
      )
      SELECT id, inserted FROM resident_upsert
    `);
  }

  try {
    const chunkSize = 25;
    for (let index = 0; index < queries.length; index += chunkSize) {
      const results = await residentSql.transaction(
        queries.slice(index, index + chunkSize),
      );
      for (const rowResult of results as { inserted: boolean }[][]) {
        if (rowResult[0]?.inserted) created += 1;
        else updated += 1;
      }
    }
  } catch (error) {
    console.error("importResidentsAction failed:", error);
    return { error: dict.superAdmin.residentsUploadFailed };
  }

  revalidatePath("/profile");
  revalidatePath("/residents");
  const success = t(dict.superAdmin.residentsUploadSuccess, {
    create: created,
    update: updated,
  });
  return {
    success: withoutBuilding
      ? `${success} ${t(dict.superAdmin.residentsUploadWithoutBuilding, {
          count: withoutBuilding,
          names: [...unmatchedBuildings].join(" | "),
        })}`
      : success,
    created,
    updated,
  };
}

/**
 * Imports tenant contacts (resident_users) into existing residents.
 *
 * Silent by design: this writes straight to the residents database and never
 * sets a password, sends an email/SMS/push, or writes the audit log that the
 * notifications service reads — the contacts must not hear from the system
 * just because onboarding created them.
 */
export async function importResidentUsersAction(
  complexId: string,
  rows: ResidentUserImportRow[],
): Promise<{
  error?: string;
  success?: string;
  created?: number;
  updated?: number;
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") return { error: dict.errors.unauthorized };

  const rowSchema = z.object({
    rowNumber: z.number().int().positive(),
    resident: z.string().trim().min(1),
    name: z.string().trim().min(1),
    role: z.string().trim(),
    email: z.union([z.literal(""), z.email()]),
    phone: z.string().trim(),
  });
  const parsedRows = z.array(rowSchema).max(10_000).safeParse(rows);
  if (!parsedRows.success) return { error: dict.superAdmin.residentUsersUploadInvalidRow };
  if (parsedRows.data.length === 0) return { error: dict.superAdmin.residentUsersUploadEmpty };

  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) return { error: dict.superAdmin.complexNotFound };

  const residents = await residentSql`
    SELECT id, name
    FROM residents
    WHERE complex_id = ${scopedComplexId}
      AND deleted_at IS NULL
  `;
  const residentsByName = new Map<string, string[]>();
  for (const resident of residents) {
    const key = (resident.name as string).trim().toLocaleLowerCase();
    residentsByName.set(key, [...(residentsByName.get(key) ?? []), resident.id as string]);
  }

  const missing = new Set<string>();
  const matched: (ResidentUserImportRow & { residentId: string })[] = [];
  for (const row of parsedRows.data) {
    const ids = residentsByName.get(row.resident.toLocaleLowerCase()) ?? [];
    if (ids.length !== 1) {
      missing.add(row.resident);
      continue;
    }
    matched.push({ ...row, residentId: ids[0]! });
  }
  if (matched.length === 0) {
    return {
      error: t(dict.superAdmin.residentUsersUploadNoResidents, {
        names: [...missing].join(", "),
      }),
    };
  }

  // Re-running the import updates contacts instead of duplicating them: match
  // by email when the row has one, otherwise by name within the same resident.
  const residentIds = [...new Set(matched.map((row) => row.residentId))];
  const existing = await residentSql`
    SELECT id, resident_id, lower(name) AS name, lower(email) AS email
    FROM resident_users
    WHERE resident_id = ANY(${residentIds}::uuid[])
      AND deleted_at IS NULL
  `;
  const byEmail = new Map<string, string>();
  const byName = new Map<string, string>();
  for (const row of existing) {
    const residentId = row.resident_id as string;
    if (row.email) byEmail.set(`${residentId}|${row.email}`, row.id as string);
    byName.set(`${residentId}|${row.name}`, row.id as string);
  }

  let created = 0;
  let updated = 0;
  const seen = new Set<string>();
  const queries: ReturnType<typeof residentSql>[] = [];
  for (const row of matched) {
    const email = row.email.toLocaleLowerCase() || null;
    const nameKey = `${row.residentId}|${row.name.toLocaleLowerCase()}`;
    const existingId =
      (email ? byEmail.get(`${row.residentId}|${email}`) : undefined) ??
      byName.get(nameKey);
    const dedupeKey = existingId ?? (email ? `${row.residentId}|${email}` : nameKey);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const role = row.role || null;
    const phone = row.phone || null;
    const accessRole = row.role === RESIDENT_ADMIN_ROLE ? "admin" : "member";
    if (existingId) {
      updated += 1;
      queries.push(residentSql`
        UPDATE resident_users
        SET name = ${row.name}, email = ${email}, phone = ${phone},
            role = ${role}, access_role = ${accessRole}
        WHERE id = ${existingId}
      `);
    } else {
      created += 1;
      queries.push(residentSql`
        INSERT INTO resident_users (resident_id, name, email, phone, role, access_role)
        VALUES (${row.residentId}, ${row.name}, ${email}, ${phone}, ${role}, ${accessRole})
      `);
    }
  }

  try {
    const chunkSize = 50;
    for (let index = 0; index < queries.length; index += chunkSize) {
      await residentSql.transaction(queries.slice(index, index + chunkSize));
    }
  } catch (error) {
    console.error("importResidentUsersAction failed:", error);
    return { error: dict.superAdmin.residentUsersUploadFailed };
  }

  revalidatePath("/residents");
  const success = t(dict.superAdmin.residentUsersUploadSuccess, {
    create: created,
    update: updated,
  });
  return {
    success:
      missing.size > 0
        ? `${success} · ${t(dict.superAdmin.residentUsersUploadSkipped, {
            names: [...missing].join(", "),
          })}`
        : success,
    created,
    updated,
  };
}

export async function importUsersAction(
  complexId: string,
  rows: UserImportRow[],
): Promise<{ error?: string; success?: string; created?: number; updated?: number }> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") return { error: dict.errors.unauthorized };
  const parsedComplexId = z.string().uuid().safeParse(complexId);
  if (!parsedComplexId.success || !Array.isArray(rows)) {
    return { error: dict.errors.invalidInput };
  }
  if (rows.length === 0) {
    return { error: dict.superAdmin.usersUploadEmpty };
  }
  const complexRows = await sql`SELECT id FROM complexes WHERE id = ${parsedComplexId.data} LIMIT 1`;
  if (complexRows.length === 0) return { error: dict.superAdmin.complexNotFound };

  const rowSchema = z.object({
    rowNumber: z.number().int().positive(),
    externalId: z.string().trim().min(1).max(1_000),
    fullName: z.string().trim().min(2),
    email: z.email(),
    phoneNumber: z.number().int().safe().nullable(),
    sourceRole: z.string().trim().min(1),
    roleDescription: z.number().int().safe().nullable(),
  });
  const parsedRows = z.array(rowSchema).max(10_000).safeParse(rows);
  if (!parsedRows.success) return { error: dict.superAdmin.usersUploadInvalidRow };
  parsedRows.data = parsedRows.data.filter((row) => !isVisittUser(row));
  if (parsedRows.data.length === 0) return { error: dict.superAdmin.usersUploadEmpty };

  const externalIds = parsedRows.data.map((row) => row.externalId);
  const emails = parsedRows.data.map((row) => row.email.toLocaleLowerCase());
  if (new Set(externalIds).size !== externalIds.length || new Set(emails).size !== emails.length) {
    return { error: dict.superAdmin.usersUploadInvalidRow };
  }
  const existing = await usersSql`
    SELECT id, external_id, lower(email) AS email
    FROM users
    WHERE external_id = ANY(${externalIds}::text[])
       OR lower(email) = ANY(${emails}::text[])
  `;
  const byExternalId = new Map(existing.map((row) => [String(row.external_id), String(row.id)]));
  const byEmail = new Map(existing.map((row) => [String(row.email), String(row.id)]));

  let created = 0;
  let updated = 0;
  const queries: ReturnType<typeof usersSql>[] = [];
  for (const row of parsedRows.data) {
    const email = row.email.toLocaleLowerCase();
    const externalMatch = byExternalId.get(row.externalId);
    const emailMatch = byEmail.get(email);
    if (externalMatch && emailMatch && externalMatch !== emailMatch) {
      return { error: dict.superAdmin.usersUploadConflict };
    }
    const userId = externalMatch ?? emailMatch ?? randomUUID();
    const permissionRole = isAdminSourceRole(row.sourceRole) ? "admin" : "user";
    if (externalMatch || emailMatch) {
      queries.push(usersSql`
        UPDATE users
        SET external_id = ${row.externalId}, full_name = ${row.fullName}, email = ${email},
            phone_number = ${row.phoneNumber}, role_description = ${row.roleDescription}
        WHERE id = ${userId}
      `);
      updated += 1;
    } else {
      // No password: imported users sign in with a magic link or set one via forgot password.
      queries.push(usersSql`
        INSERT INTO users (
          id, external_id, email, full_name, role, phone_number, role_description
        ) VALUES (
          ${userId}, ${row.externalId}, ${email}, ${row.fullName}, 'user',
          ${row.phoneNumber}, ${row.roleDescription}
        )
      `);
      created += 1;
    }
    queries.push(usersSql`
      DELETE FROM user_complex_permissions
      WHERE user_id = ${userId} AND complex_id = ${parsedComplexId.data}
    `);
    queries.push(usersSql`
      INSERT INTO user_complex_permissions (user_id, complex_id, role)
      VALUES (${userId}, ${parsedComplexId.data}, ${permissionRole})
    `);
  }

  try {
    await usersSql.transaction(queries);
  } catch (error) {
    console.error("importUsersAction failed:", error);
    return { error: dict.superAdmin.usersUploadFailed };
  }
  revalidatePath("/profile");
  revalidatePath("/admin");
  return {
    success: t(dict.superAdmin.usersUploadSuccess, { create: created, update: updated }),
    created,
    updated,
  };
}

export type CreateUserState = {
  error?: string;
  user?: { id: string; fullName: string; email: string };
};

const createUserSchema = z.object({
  complexId: z.string().trim().uuid(),
  fullName: z.string().trim().min(2),
  email: z.email(),
  phoneNumber: z.string().trim(),
  role: z.enum(["user", "admin"]),
  password: z.union([z.literal(""), z.string().min(8)]),
});

export async function createUserAction(
  _prev: CreateUserState,
  formData: FormData,
): Promise<CreateUserState> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") return { error: dict.errors.unauthorized };

  const parsed = createUserSchema.safeParse({
    complexId: formData.get("complex_id"),
    fullName: formData.get("full_name"),
    email: formData.get("email"),
    phoneNumber: formData.get("phone_number"),
    role: formData.get("role"),
    password: formData.get("password") ?? "",
  });
  if (!parsed.success) {
    const fieldErrors = parsed.error.flatten().fieldErrors;
    if (fieldErrors.complexId) return { error: dict.admin.complexNotFound };
    if (fieldErrors.email) return { error: dict.errors.invalidEmail };
    if (fieldErrors.password) return { error: dict.errors.passwordMin };
    return { error: dict.errors.nameRequired };
  }

  let phoneNumber: number | null = null;
  const rawPhone = parsed.data.phoneNumber.replace(/[\s()-]/g, "");
  if (rawPhone) {
    if (!/^\d+$/.test(rawPhone) || !Number.isSafeInteger(Number(rawPhone))) {
      return { error: dict.errors.invalidInput };
    }
    phoneNumber = Number(rawPhone);
  }

  const complexRows = await sql`SELECT id FROM complexes WHERE id = ${parsed.data.complexId} LIMIT 1`;
  if (complexRows.length === 0) return { error: dict.admin.complexNotFound };

  const email = parsed.data.email.toLocaleLowerCase();
  const existing = await usersSql`SELECT id FROM users WHERE lower(email) = ${email} LIMIT 1`;
  if (existing.length > 0) return { error: dict.superAdmin.usersEmailTaken };

  const userId = randomUUID();
  // Optional: without a password the user signs in with a magic link or sets one via forgot password.
  const passwordHash = parsed.data.password ? await hashPassword(parsed.data.password) : null;
  try {
    await usersSql.transaction([
      usersSql`
        INSERT INTO users (id, email, full_name, role, phone_number, password_hash)
        VALUES (${userId}, ${email}, ${parsed.data.fullName}, 'user', ${phoneNumber}, ${passwordHash})
      `,
      usersSql`
        INSERT INTO user_complex_permissions (user_id, complex_id, role)
        VALUES (${userId}, ${parsed.data.complexId}, ${parsed.data.role})
      `,
    ]);
  } catch (error) {
    console.error("createUserAction failed:", error);
    return { error: dict.superAdmin.usersUploadFailed };
  }

  revalidatePath("/profile");
  revalidatePath("/admin");
  return { user: { id: userId, fullName: parsed.data.fullName, email } };
}

/** Visitt's own Cloudinary account: a link there is never kept, only copied. */
function isVisittStorageUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      /(^|\.)cloudinary\.com$/i.test(parsed.hostname) &&
      parsed.pathname.toLowerCase().includes("/gantzi/")
    );
  } catch {
    return false;
  }
}

type UploadedWithSource = UploadedFile & { source_storage_url: string };

type SourceAttachmentMeta = {
  file_name: string;
  mime_type: string;
  storage_url: string;
};

/**
 * Task / mission images go to S3: stored as
 * "s3://<key>" in storage_url and served by the main app through
 * /api/files/ta/<id>. Any failing URL rejects the whole batch.
 */
async function uploadUrlsWithSources(
  urls: string[],
  complexId: string,
): Promise<UploadedWithSource[]> {
  if (urls.length === 0) return [];
  const settled = await uploadUrlsToS3Settled(
    urls,
    { complexId, ownerId: "imported", area: "tasks" },
    { concurrency: 8 },
  );
  return settled.map((result, index) => {
    if (!result.ok) throw result.error;
    return { ...result.file, source_storage_url: urls[index]! };
  });
}

async function resolveUrlList(
  urls: string[],
  sourceAttachmentByUrl: Map<string, SourceAttachmentMeta>,
  complexId: string,
): Promise<UploadedWithSource[]> {
  const result: UploadedWithSource[] = [];
  const toUpload: string[] = [];

  for (const url of urls) {
    if (result.some((file) => file.source_storage_url === url)) continue;
    const existing = sourceAttachmentByUrl.get(url);
    if (existing) {
      result.push({ ...existing, source_storage_url: url });
    } else {
      toUpload.push(url);
    }
  }

  if (toUpload.length > 0) {
    const uploaded = await uploadUrlsWithSources(toUpload, complexId);
    for (const file of uploaded) {
      result.push(file);
      sourceAttachmentByUrl.set(file.source_storage_url, {
        file_name: file.file_name,
        mime_type: file.mime_type,
        storage_url: file.storage_url,
      });
    }
  }

  return result;
}

async function importRowAttachments(
  row: Pick<ResolvedTaskImportRow, "imageUrls" | "resolutionImageUrls">,
  sourceAttachmentByUrl: Map<string, SourceAttachmentMeta>,
  complexId: string,
): Promise<
  | { ok: true; opening: UploadedWithSource[]; resolution: UploadedWithSource[] }
  | { ok: false; url: string; detail: string }
> {
  try {
    const opening = await resolveUrlList(row.imageUrls, sourceAttachmentByUrl, complexId);
    const openingSources = new Set(opening.map((file) => file.source_storage_url));
    const resolution = await resolveUrlList(
      row.resolutionImageUrls.filter((url) => !openingSources.has(url)),
      sourceAttachmentByUrl,
      complexId,
    );
    return { ok: true, opening, resolution };
  } catch (error) {
    if (error instanceof S3ConfigError) throw error;
    const detail =
      error instanceof S3UploadError
        ? error.message
        : error instanceof Error
          ? error.message
          : "S3 upload failed";
    const match = detail.match(/https?:\/\/\S+/i);
    return { ok: false, url: match?.[0] ?? "", detail };
  }
}

function queueAttachmentInserts(
  queries: ReturnType<typeof sql>[],
  taskId: string,
  attachmentType: "opening" | "resolution",
  files: UploadedWithSource[],
) {
  if (files.length === 0) return;

  const ids = files.map(() => crypto.randomUUID());
  const fileNames = files.map((file) => file.file_name);
  const mimeTypes = files.map((file) => file.mime_type);
  const storageUrls = files.map((file) => file.storage_url);
  const sourceUrls = files.map((file) => file.source_storage_url);

  // Always attach files to this task; skip only when this task already has the source URL.
  queries.push(sql`
    WITH candidates AS (
      SELECT *
      FROM unnest(
        ${ids}::uuid[],
        ${fileNames}::text[],
        ${mimeTypes}::text[],
        ${storageUrls}::text[],
        ${sourceUrls}::text[]
      ) AS x(id, file_name, mime_type, storage_url, source_storage_url)
    ),
    new_for_task AS (
      SELECT c.*
      FROM candidates c
      WHERE NOT EXISTS (
        SELECT 1
        FROM task_attachment_sources tas
        INNER JOIN task_attachments ta ON ta.id = tas.task_attachment_id
        WHERE tas.source_system = ${ATTACHMENT_SOURCE_SYSTEM}
          AND tas.source_storage_url = c.source_storage_url
          AND ta.task_id = ${taskId}
      )
      -- The source row is unique per URL, so a file shared with another task
      -- has no source row here; match on the stored file too.
      AND NOT EXISTS (
        SELECT 1
        FROM task_attachments ta
        WHERE ta.task_id = ${taskId}
          AND ta.storage_url = c.storage_url
      )
    ),
    inserted_attachments AS (
      INSERT INTO task_attachments (
        id,
        task_id,
        file_name,
        mime_type,
        storage_url,
        storage_key,
        attachment_type
      )
      SELECT
        id,
        ${taskId},
        file_name,
        mime_type,
        storage_url,
        -- Files copied into S3 carry "s3://<key>" in storage_url; the key
        -- column is what the main app serves them by.
        CASE WHEN storage_url LIKE 's3://%' THEN substr(storage_url, 6) END,
        ${attachmentType}
      FROM new_for_task
      RETURNING id
    )
    INSERT INTO task_attachment_sources (
      task_attachment_id,
      source_system,
      source_storage_url,
      imported_at,
      last_checked_at
    )
    SELECT
      nf.id,
      ${ATTACHMENT_SOURCE_SYSTEM},
      nf.source_storage_url,
      now(),
      now()
    FROM new_for_task nf
    INNER JOIN inserted_attachments ia ON ia.id = nf.id
    WHERE NOT EXISTS (
      SELECT 1
      FROM task_attachment_sources tas
      WHERE tas.source_system = ${ATTACHMENT_SOURCE_SYSTEM}
        AND tas.source_storage_url = nf.source_storage_url
    )
    ON CONFLICT (source_system, source_storage_url) DO NOTHING
  `);
}

// Postgres errors (via @neondatabase/serverless's NeonDbError) carry a
// human-readable `detail` alongside the raw `message` — surface both so a
// failed import row is actionable without digging through server logs.
function describeDbError(error: unknown): string {
  if (error && typeof error === "object") {
    const detail = "detail" in error ? (error as { detail?: unknown }).detail : undefined;
    const message = "message" in error ? (error as { message?: unknown }).message : undefined;
    const parts = [message, detail].filter(
      (part): part is string => typeof part === "string" && part.length > 0,
    );
    if (parts.length > 0) return parts.join(" — ");
  }
  return String(error);
}

/** Identifies a comment by its text and minute, the precision Visitt exports. */
function commentKey(body: string, createdAt: string | Date | null): string {
  const time = createdAt ? new Date(createdAt).getTime() : NaN;
  const minute = Number.isNaN(time) ? "" : String(Math.floor(time / 60_000));
  return `${body.trim()}\u0000${minute}`;
}

export type TaskImportFailure = {
  rowNumber: number;
  callNumber: string | null;
  error: string;
};

/**
 * Which of these call numbers already belong to a ticket in this complex, so
 * the upload preview shows "update" for them instead of "create".
 */
export async function previewTaskImportAction(
  complexId: string,
  callNumbers: string[],
): Promise<{ error?: string; existing?: string[] }> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }
  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) return { error: dict.admin.complexNotFound };

  const numeric = [
    ...new Set(
      callNumbers.map((value) => value.trim()).filter((value) => /^\d+$/.test(value)),
    ),
  ];
  if (numeric.length === 0) return { existing: [] };

  const rows = await sql`
    SELECT DISTINCT call_number
    FROM tasks
    WHERE type = 'task'
      AND call_number = ANY(${numeric}::bigint[])
      AND building_id IN (SELECT id FROM buildings WHERE complex_id = ${scopedComplexId})
  `;
  return { existing: rows.map((row) => String(row.call_number)) };
}

/** Creates the categories the rows name that the complex doesn't have yet. */
async function saveTaskCategories(
  complexId: string,
  rows: Pick<TaskImportRow, "rowNumber" | "category" | "subcategory">[],
  existingRows: Record<string, unknown>[],
) {
  const plan = planTaskCategories({
    rows,
    existing: existingRows.map((row) => ({
      id: row.id as string,
      name: row.name as string,
      parentId: (row.parent_category_id as string | null) ?? null,
    })),
    newId: () => crypto.randomUUID(),
  });
  // A planned id that lost a race / hit a unique constraint -> the stored one.
  const storedCategoryIds = new Map<string, string>();
  const storedCategoryId = (id: string) => storedCategoryIds.get(id) ?? id;

  for (const category of plan.create) {
    const parentId = category.parentId ? storedCategoryId(category.parentId) : null;
    try {
      await sql`
        INSERT INTO task_categories (id, name, complex_id, parent_category_id)
        VALUES (${category.id}, ${category.name}, ${complexId}, ${parentId})
      `;
    } catch (error) {
      const existing = await sql`
        SELECT id FROM task_categories
        WHERE name = ${category.name} AND complex_id = ${complexId}
        LIMIT 1
      `;
      if (!existing[0]?.id) throw error;
      storedCategoryIds.set(category.id, existing[0].id as string);
    }
  }
  for (const move of plan.reparent) {
    await sql`
      UPDATE task_categories
      SET parent_category_id = ${storedCategoryId(move.parentId)}
      WHERE id = ${move.id} AND complex_id = ${complexId}
    `;
  }

  return { categoryIdByRow: plan.categoryIdByRow, storedCategoryId };
}

/**
 * Runs once before a ticket upload's batches: the category tree is planned from
 * the whole file, so parallel batches only find categories, never create them.
 */
export async function prepareTaskCategoriesAction(
  complexId: string,
  rows: Pick<
    TaskImportRow,
    "rowNumber" | "building" | "callNumber" | "category" | "subcategory"
  >[],
): Promise<{ error?: string }> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }
  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) return { error: dict.admin.complexNotFound };

  const [buildings, categories] = await Promise.all([
    sql`SELECT id, name FROM buildings WHERE complex_id = ${scopedComplexId}`,
    sql`SELECT id, name, parent_category_id FROM task_categories WHERE complex_id = ${scopedComplexId}`,
  ]);
  // Rows the import will reject must not leave categories behind.
  const unknownBuildings = findUnknownBuildingNames(
    rows.map((row) => row.building),
    buildings.map((row) => ({ id: row.id as string, name: row.name as string })),
  );
  await saveTaskCategories(
    scopedComplexId,
    rows.filter(
      (row) =>
        !unknownBuildings.has(row.building) && /^\d*$/.test(row.callNumber.trim()),
    ),
    categories,
  );
  return {};
}

/**
 * Imports one batch of ticket rows. A row that fails (an image that can't be
 * copied, a DB error) is reported in `failures` and the rest still import;
 * `error` is only set when nothing in the batch could be imported.
 */
export async function importTasksAction(
  complexId: string,
  rows: TaskImportRow[],
): Promise<{
  error?: string;
  success?: string;
  created?: number;
  updated?: number;
  /** Existing tickets whose row matched what's already stored — nothing written. */
  unchanged?: number;
  failures?: TaskImportFailure[];
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.uploadEmpty };
  }
  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) return { error: dict.admin.complexNotFound };

  const failures: TaskImportFailure[] = [];

  // call_number is a bigint column: a non-numeric value would make the
  // lookups below throw, so fail just that row.
  const validRows = rows.filter((row) => {
    const callNumber = row.callNumber.trim();
    if (!callNumber || /^\d+$/.test(callNumber)) return true;
    failures.push({
      rowNumber: row.rowNumber,
      callNumber,
      error: t(dict.superAdmin.invalidCallNumber, { callNumber }),
    });
    return false;
  });

  const callNumbers = [
    ...new Set(
      validRows
        .map((row) => row.callNumber.trim())
        .filter((callNumber) => Boolean(callNumber)),
    ),
  ];
  const batchSourceUrls = [
    ...new Set(
      validRows.flatMap((row) => [...row.imageUrls, ...row.resolutionImageUrls]),
    ),
  ];

  // All lookups in one round: each query is a network round trip, and this
  // runs once per batch.
  const [
    buildings,
    floors,
    areas,
    complexUsers,
    categories,
    existingTasks,
    existingSourceRows,
    existingStorageRows,
  ] = await Promise.all([
    sql`SELECT id, name, complex_id FROM buildings WHERE complex_id = ${scopedComplexId} ORDER BY name ASC`,
    sql`
      SELECT id, name, number, building_id FROM floors
      WHERE building_id IN (SELECT id FROM buildings WHERE complex_id = ${scopedComplexId})
    `,
    sql`
      SELECT id, name, floor_id, parent_area_id, building_id
      FROM areas
      WHERE building_id IN (SELECT id FROM buildings WHERE complex_id = ${scopedComplexId})
    `,
    usersSql`
      SELECT u.id, u.full_name, ucp.complex_id
      FROM users u
      INNER JOIN user_complex_permissions ucp ON ucp.user_id = u.id
      WHERE ucp.complex_id = ${scopedComplexId}
    `,
    sql`SELECT id, name, parent_category_id FROM task_categories WHERE complex_id = ${scopedComplexId}`,
    callNumbers.length > 0
      ? sql`
          SELECT id, call_number
          FROM tasks
          WHERE type = 'task'
            AND call_number = ANY(${callNumbers}::bigint[])
            AND building_id IN (SELECT id FROM buildings WHERE complex_id = ${scopedComplexId})
        `
      : Promise.resolve([] as Record<string, unknown>[]),
    // Only this batch's images — not every image ever imported.
    batchSourceUrls.length > 0
      ? sql`
          SELECT
            tas.source_storage_url,
            ta.file_name,
            ta.mime_type,
            ta.storage_url
          FROM task_attachment_sources tas
          INNER JOIN task_attachments ta ON ta.id = tas.task_attachment_id
          WHERE tas.source_system = ${ATTACHMENT_SOURCE_SYSTEM}
            AND tas.source_storage_url = ANY(${batchSourceUrls}::text[])
        `
      : Promise.resolve([] as Record<string, unknown>[]),
    // A "source" URL that is already a stored attachment (e.g. a re-export
    // of tickets imported earlier) is reused as-is, not copied again.
    batchSourceUrls.length > 0
      ? sql`
          SELECT DISTINCT ON (storage_url) storage_url, file_name, mime_type
          FROM task_attachments
          WHERE storage_url = ANY(${batchSourceUrls}::text[])
        `
      : Promise.resolve([] as Record<string, unknown>[]),
  ]);

  const usersByComplex = new Map<string, { id: string; full_name: string }[]>();
  for (const row of complexUsers) {
    const complexId = row.complex_id as string;
    const list = usersByComplex.get(complexId) ?? [];
    list.push({ id: row.id as string, full_name: row.full_name as string });
    usersByComplex.set(complexId, list);
  }
  const users = buildings.flatMap((building) => {
    const complexId = building.complex_id as string | null;
    if (!complexId) return [];
    return (usersByComplex.get(complexId) ?? []).map((u) => ({
      id: u.id,
      full_name: u.full_name,
      building_id: building.id as string,
    }));
  });

  const floorsByBuilding = new Map<string, AreaImportFloor[]>();
  for (const row of floors) {
    const buildingId = row.building_id as string;
    const list = floorsByBuilding.get(buildingId) ?? [];
    list.push({
      id: row.id as string,
      name: row.name as string,
      number: Number(row.number),
    });
    floorsByBuilding.set(buildingId, list);
  }

  const areasByBuilding = new Map<string, EquipmentLocationArea[]>();
  for (const row of areas) {
    const buildingId = row.building_id as string;
    const list = areasByBuilding.get(buildingId) ?? [];
    list.push({
      id: row.id as string,
      name: row.name as string,
      floor_id: (row.floor_id as string | null) ?? null,
      parent_area_id: (row.parent_area_id as string | null) ?? null,
    });
    areasByBuilding.set(buildingId, list);
  }

  // A row naming a building the complex doesn't have is not uploaded at all.
  const unknownBuildings = findUnknownBuildingNames(
    validRows.map((row) => row.building),
    buildings.map((row) => ({ id: row.id as string, name: row.name as string })),
  );
  const uploadableRows = validRows.filter((row) => {
    if (!unknownBuildings.has(row.building)) return true;
    failures.push({
      rowNumber: row.rowNumber,
      callNumber: row.callNumber.trim(),
      error: t(dict.superAdmin.uploadUnknownBuilding, { name: row.building }),
    });
    return false;
  });

  const resolved = resolveTaskImportRows({
    rows: uploadableRows,
    buildings: buildings.map((row) => ({
      id: row.id as string,
      name: row.name as string,
    })),
    floorsByBuilding,
    areasByBuilding,
    users: users.map((row) => ({
      id: row.id as string,
      full_name: row.full_name as string,
      building_id: (row.building_id as string | null) ?? null,
    })),
    categories: categories.map((row) => ({
      id: row.id as string,
      name: row.name as string,
    })),
    fallbackOpenedByUserId: user.id,
  });

  if (!resolved.ok) {
    const message =
      resolved.code === "building"
        ? t(dict.superAdmin.buildingNotFound, { name: resolved.value })
        : resolved.code === "location"
          ? t(dict.superAdmin.locationNotFound, {
              location: resolved.value,
            })
          : t(dict.superAdmin.userNotFound, { name: resolved.value });
    return {
      error: t(dict.superAdmin.uploadRowError, {
        row: resolved.rowNumber,
        message,
      }),
    };
  }

  const { categoryIdByRow, storedCategoryId } = await saveTaskCategories(
    scopedComplexId,
    uploadableRows,
    categories,
  );

  const existingByCallNumber = new Map<string, string>();
  const sourceAttachmentByUrl = new Map<string, SourceAttachmentMeta>();

  for (const row of existingTasks) {
    const callNumber = row.call_number == null ? "" : String(row.call_number);
    if (callNumber) existingByCallNumber.set(callNumber, row.id as string);
  }
  for (const row of existingStorageRows) {
    sourceAttachmentByUrl.set(row.storage_url as string, {
      file_name: row.file_name as string,
      mime_type: row.mime_type as string,
      storage_url: row.storage_url as string,
    });
  }
  for (const row of existingSourceRows) {
    sourceAttachmentByUrl.set(row.source_storage_url as string, {
      file_name: row.file_name as string,
      mime_type: row.mime_type as string,
      storage_url: row.storage_url as string,
    });
  }

  // What existing tickets already have, so an unchanged row writes nothing.
  const existingTaskIds = [...existingByCallNumber.values()];
  const assigneesByTask = new Map<string, Set<string>>();
  const checklistByTask = new Map<
    string,
    { checklistIds: Set<string>; items: { label: string; isCompleted: boolean }[] }
  >();
  const attachmentKeysByTask = new Map<string, Set<string>>();
  const commentKeysByTask = new Map<string, Set<string>>();
  const anyMessagesColumn = resolved.rows.some((row) => row.messages !== null);
  if (existingTaskIds.length > 0) {
    const [assigneeRows, checklistRows, attachmentRows, commentRows] = await Promise.all([
      sql`
        SELECT task_id, user_id FROM task_assignees
        WHERE task_id = ANY(${existingTaskIds}::uuid[])
      `,
      sql`
        SELECT tc.task_id, tc.id AS checklist_id, tci.label, tci.is_completed
        FROM task_checklists tc
        LEFT JOIN task_checklist_items tci ON tci.task_checklist_id = tc.id
        WHERE tc.task_id = ANY(${existingTaskIds}::uuid[])
        ORDER BY tc.task_id, tc.sort_order, tc.id, tci.sort_order
      `,
      sql`
        SELECT ta.task_id, ta.storage_url, tas.source_storage_url
        FROM task_attachments ta
        LEFT JOIN task_attachment_sources tas
          ON tas.task_attachment_id = ta.id
          AND tas.source_system = ${ATTACHMENT_SOURCE_SYSTEM}
        WHERE ta.task_id = ANY(${existingTaskIds}::uuid[])
      `,
      anyMessagesColumn
        ? sql`
            SELECT task_id, body, created_at
            FROM task_comments
            WHERE task_id = ANY(${existingTaskIds}::uuid[])
          `
        : Promise.resolve([] as Record<string, unknown>[]),
    ]);
    for (const row of commentRows) {
      const taskId = row.task_id as string;
      const set = commentKeysByTask.get(taskId) ?? new Set<string>();
      set.add(commentKey(row.body as string, row.created_at as string | Date | null));
      // A message without a date matches any comment with the same text.
      set.add(commentKey(row.body as string, null));
      commentKeysByTask.set(taskId, set);
    }
    for (const row of assigneeRows) {
      const taskId = row.task_id as string;
      const set = assigneesByTask.get(taskId) ?? new Set<string>();
      set.add(row.user_id as string);
      assigneesByTask.set(taskId, set);
    }
    for (const row of checklistRows) {
      const taskId = row.task_id as string;
      const entry = checklistByTask.get(taskId) ?? {
        checklistIds: new Set<string>(),
        items: [],
      };
      entry.checklistIds.add(row.checklist_id as string);
      if (row.label != null) {
        entry.items.push({
          label: row.label as string,
          isCompleted: Boolean(row.is_completed),
        });
      }
      checklistByTask.set(taskId, entry);
    }
    for (const row of attachmentRows) {
      const taskId = row.task_id as string;
      const set = attachmentKeysByTask.get(taskId) ?? new Set<string>();
      set.add(row.storage_url as string);
      if (row.source_storage_url) set.add(row.source_storage_url as string);
      attachmentKeysByTask.set(taskId, set);
    }
  }

  function assigneesChanged(taskId: string, assigneeIds: string[]) {
    const current = assigneesByTask.get(taskId) ?? new Set<string>();
    const next = new Set(assigneeIds);
    return current.size !== next.size || [...next].some((id) => !current.has(id));
  }

  function checklistChanged(
    taskId: string,
    items: { label: string; isCompleted: boolean }[],
  ) {
    const current = checklistByTask.get(taskId);
    if (!current) return items.length > 0;
    if (items.length === 0) return true;
    if (current.checklistIds.size !== 1) return true;
    return (
      current.items.length !== items.length ||
      items.some(
        (item, index) =>
          current.items[index]!.label !== item.label ||
          current.items[index]!.isCompleted !== item.isCompleted,
      )
    );
  }

  /** Imported messages the ticket doesn't already have (re-uploads add nothing twice). */
  function newMessagesFor(taskId: string, messages: ResolvedTaskImportMessage[]) {
    const keys = commentKeysByTask.get(taskId);
    const seen = new Set<string>();
    return messages.filter((message) => {
      const key = commentKey(message.body, message.createdAt);
      if (keys?.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function newAttachmentsFor(taskId: string, files: UploadedWithSource[]) {
    const keys = attachmentKeysByTask.get(taskId);
    if (!keys) return files;
    return files.filter(
      (file) => !keys.has(file.source_storage_url) && !keys.has(file.storage_url),
    );
  }

  function fail(row: ResolvedTaskImportRow, error: string) {
    failures.push({
      rowNumber: row.rowNumber,
      callNumber: row.callNumber,
      error,
    });
  }

  // Upload every missing image for this batch with a bounded worker pool.
  // Once this finishes, each row below only maps already-uploaded assets.
  // A URL that can't be copied is skipped by the rows that use it.
  const allSourceUrls = [
    ...new Set(
      resolved.rows.flatMap((row) => [
        ...row.imageUrls,
        ...row.resolutionImageUrls,
      ]),
    ),
  ];
  const missingSourceUrls = allSourceUrls.filter(
    (url) => !sourceAttachmentByUrl.has(url),
  );
  const failedSourceUrls = new Map<string, string>();

  if (missingSourceUrls.length > 0) {
    let settled: SettledS3Upload[];
    try {
      settled = await uploadUrlsToS3Settled(
        missingSourceUrls,
        { complexId: scopedComplexId, ownerId: "imported", area: "tasks" },
        { concurrency: 4 },
      );
    } catch (error) {
      if (error instanceof S3ConfigError) {
        return { error: dict.errors.s3NotConfigured, created: 0, updated: 0 };
      }
      throw error;
    }

    for (const [index, result] of settled.entries()) {
      const url = missingSourceUrls[index]!;
      if (result.ok) {
        sourceAttachmentByUrl.set(url, {
          file_name: result.file.file_name,
          mime_type: result.file.mime_type,
          storage_url: result.file.storage_url,
        });
        continue;
      }
      const message =
        result.error instanceof Error ? result.error.message : String(result.error);
      failedSourceUrls.set(url, message);
    }
  }

  const queries: ReturnType<typeof sql>[] = [];
  const rowBoundaries: {
    row: ResolvedTaskImportRow;
    taskId: string;
    isNew: boolean;
    /** Something besides the tasks row itself (assignees, files…) is written. */
    otherChanges: boolean;
    /** Index within the row's queries of the conditional tasks UPDATE. */
    taskUpdateOffset: number | null;
    start: number;
    end: number;
  }[] = [];
  let created = 0;
  let updated = 0;
  let unchanged = 0;
  // Queries per transaction. Each transaction is one round trip; a failing
  // batch is replayed row by row, so a bigger batch only costs on failure.
  const CHUNK = 150;

  function recordSuccess(
    boundary: (typeof rowBoundaries)[number],
    results: unknown[],
  ) {
    if (boundary.isNew) {
      created += 1;
      return;
    }
    const taskRowChanged =
      boundary.taskUpdateOffset != null &&
      Array.isArray(results[boundary.taskUpdateOffset]) &&
      (results[boundary.taskUpdateOffset] as unknown[]).length > 0;
    if (boundary.otherChanges || taskRowChanged) updated += 1;
    else unchanged += 1;
  }

  function recordDbFailure(
    boundary: (typeof rowBoundaries)[number],
    error: unknown,
  ) {
    console.error(
      `importTasksAction failed at row ${boundary.row.rowNumber}:`,
      error,
    );
    fail(boundary.row, describeDbError(error));
    // A later row with the same call number must insert, not update a task
    // that was never created.
    const callNumber = boundary.row.callNumber?.trim();
    if (
      boundary.isNew &&
      callNumber &&
      existingByCallNumber.get(callNumber) === boundary.taskId
    ) {
      existingByCallNumber.delete(callNumber);
    }
  }

  // Called before each row once the batch reaches CHUNK queries, so a batch
  // always holds whole rows and stays close to CHUNK.
  async function flushQueries() {
    if (queries.length === 0) return;
    const batch = queries.splice(0, queries.length);
    const boundaries = rowBoundaries.splice(0, rowBoundaries.length);
    try {
      const results = await sql.transaction(batch);
      for (const boundary of boundaries) {
        recordSuccess(boundary, results.slice(boundary.start, boundary.end));
      }
    } catch {
      // The batch rolled back as a whole. Replay each row in its own
      // transaction so only the rows that really fail are left out.
      for (const boundary of boundaries) {
        try {
          const results = await sql.transaction(
            batch.slice(boundary.start, boundary.end),
          );
          recordSuccess(boundary, results);
        } catch (error) {
          recordDbFailure(boundary, error);
        }
      }
    }
  }

  for (const row of resolved.rows) {
    // A file that couldn't be copied (too large, unavailable…) is left out;
    // the ticket itself still imports. Re-uploading the file later adds it.
    const uploaded = await importRowAttachments(
      {
        imageUrls: row.imageUrls.filter((url) => !failedSourceUrls.has(url)),
        resolutionImageUrls: row.resolutionImageUrls.filter(
          (url) => !failedSourceUrls.has(url),
        ),
      },
      sourceAttachmentByUrl,
      scopedComplexId,
    );
    if (!uploaded.ok) {
      fail(
        row,
        t(dict.superAdmin.imageImportFailed, {
          url: uploaded.detail || uploaded.url,
        }),
      );
      continue;
    }

    if (queries.length >= CHUNK) {
      await flushQueries();
    }

    const rowQueryStart = queries.length;
    const existingTaskId = row.callNumber
      ? (existingByCallNumber.get(row.callNumber.trim()) ?? null)
      : null;

    const plannedCategoryId = categoryIdByRow.get(row.rowNumber);
    const categoryId = plannedCategoryId ? storedCategoryId(plannedCategoryId) : null;

    const taskId = existingTaskId ?? crypto.randomUUID();
    let otherChanges = false;
    let taskUpdateOffset: number | null = null;
    // An existing ticket only gets the parts that differ from what's stored.
    const writeAssignees =
      !existingTaskId || assigneesChanged(taskId, row.assigneeIds);
    const openingFiles = existingTaskId
      ? newAttachmentsFor(taskId, uploaded.opening)
      : uploaded.opening;
    const resolutionFiles = existingTaskId
      ? newAttachmentsFor(taskId, uploaded.resolution)
      : uploaded.resolution;
    const writeChecklist =
      row.checklistItems !== null &&
      (!existingTaskId || checklistChanged(taskId, row.checklistItems));
    const newMessages = row.messages ? newMessagesFor(taskId, row.messages) : [];

    if (existingTaskId) {
      otherChanges =
        writeAssignees ||
        writeChecklist ||
        newMessages.length > 0 ||
        openingFiles.length > 0 ||
        resolutionFiles.length > 0;
      const status = row.statusProvided ? row.status : null;
      taskUpdateOffset = queries.length - rowQueryStart;
      // RETURNING tells whether anything actually differed; a row equal to
      // what's stored is left untouched (updated_at included).
      queries.push(sql`
        UPDATE tasks
        SET
          opened_by_user_id = ${row.openedByUserId},
          opened_by_name = ${row.openedByName},
          building_id = ${row.buildingId},
          task_category_id = ${categoryId},
          floor_id = ${row.floorId},
          area_id = ${row.areaId},
          urgency = ${row.urgency},
          status = COALESCE(${status}, status),
          description = ${row.description},
          due_at = ${row.dueAt},
          updated_at = now(),
          resolution = ${row.resolution},
          resolved_at = ${row.resolvedAt}::timestamptz,
          resolved_by_user_id = ${row.resolvedByUserId}
        WHERE id = ${taskId}
          AND type = 'task'
          AND (
            opened_by_user_id IS DISTINCT FROM ${row.openedByUserId}
            OR opened_by_name IS DISTINCT FROM ${row.openedByName}
            OR building_id IS DISTINCT FROM ${row.buildingId}
            OR task_category_id IS DISTINCT FROM ${categoryId}
            OR floor_id IS DISTINCT FROM ${row.floorId}
            OR area_id IS DISTINCT FROM ${row.areaId}
            OR urgency IS DISTINCT FROM ${row.urgency}
            OR status IS DISTINCT FROM COALESCE(${status}, status)
            OR description IS DISTINCT FROM ${row.description}
            OR due_at IS DISTINCT FROM ${row.dueAt}
            OR resolution IS DISTINCT FROM ${row.resolution}
            OR resolved_at IS DISTINCT FROM ${row.resolvedAt}::timestamptz
            OR resolved_by_user_id IS DISTINCT FROM ${row.resolvedByUserId}
          )
        RETURNING id
      `);

      if (writeAssignees) {
        queries.push(sql`
          DELETE FROM task_assignees
          WHERE task_id = ${taskId}
        `);
      }
    } else {
      queries.push(sql`
        INSERT INTO tasks (
          id,
          opened_by_user_id,
          opened_by_name,
          building_id,
          task_category_id,
          floor_id,
          area_id,
          type,
          urgency,
          status,
          description,
          call_number,
          due_at,
          created_at,
          updated_at,
          resolution,
          resolved_at,
          resolved_by_user_id
        )
        VALUES (
          ${taskId},
          ${row.openedByUserId},
          ${row.openedByName},
          ${row.buildingId},
          ${categoryId},
          ${row.floorId},
          ${row.areaId},
          'task',
          ${row.urgency},
          ${row.status},
          ${row.description},
          ${row.callNumber}::bigint,
          ${row.dueAt},
          COALESCE(${row.createdAt}::timestamptz, now()),
          COALESCE(${row.createdAt}::timestamptz, now()),
          ${row.resolution},
          ${row.resolvedAt}::timestamptz,
          ${row.resolvedByUserId}
        )
      `);

      if (row.callNumber) {
        existingByCallNumber.set(row.callNumber.trim(), taskId);
      }
    }

    if (writeAssignees && row.assigneeIds.length > 0) {
      queries.push(sql`
        INSERT INTO task_assignees (task_id, user_id)
        SELECT ${taskId}, unnest(${row.assigneeIds}::uuid[])
      `);
    }

    queueAttachmentInserts(queries, taskId, "opening", openingFiles);
    queueAttachmentInserts(queries, taskId, "resolution", resolutionFiles);

    // A missing checklist column means "leave existing data alone". When
    // present (including an empty value), the CSV is authoritative.
    if (row.checklistItems !== null && writeChecklist) {
      queries.push(sql`
        DELETE FROM task_checklists
        WHERE task_id = ${taskId}
      `);

      if (row.checklistItems.length > 0) {
        const checklistId = crypto.randomUUID();
        const itemIds = row.checklistItems.map(() => crypto.randomUUID());
        queries.push(sql`
          INSERT INTO task_checklists (id, task_id, title, sort_order)
          VALUES (${checklistId}, ${taskId}, ${"צ'קליסט"}, 0)
        `);
        queries.push(sql`
          INSERT INTO task_checklist_items (
            id, task_checklist_id, label, sort_order, is_completed,
            completed_at, completed_by_user_id
          )
          SELECT
            x.id,
            ${checklistId},
            x.label,
            x.sort_order,
            x.is_completed,
            CASE WHEN x.is_completed THEN now() ELSE NULL END,
            CASE WHEN x.is_completed THEN ${user.id}::uuid ELSE NULL END
          FROM unnest(
            ${itemIds}::uuid[],
            ${row.checklistItems.map((item) => item.label)}::text[],
            ${row.checklistItems.map((_, index) => index)}::int[],
            ${row.checklistItems.map((item) => item.isCompleted)}::boolean[]
          ) AS x(id, label, sort_order, is_completed)
        `);
      }
    }

    if (newMessages.length > 0) {
      const fallbackCreatedAt = row.createdAt;
      queries.push(sql`
        INSERT INTO task_comments (
          task_id, user_id, body, visible_to_resident, created_at, updated_at
        )
        SELECT
          ${taskId},
          x.user_id,
          x.body,
          x.visible_to_resident,
          COALESCE(x.created_at, ${fallbackCreatedAt}::timestamptz, now()),
          COALESCE(x.created_at, ${fallbackCreatedAt}::timestamptz, now())
        FROM unnest(
          ${newMessages.map((message) => message.userId)}::uuid[],
          ${newMessages.map((message) => message.body)}::text[],
          ${newMessages.map((message) => message.visibleToResident)}::boolean[],
          ${newMessages.map((message) => message.createdAt)}::timestamptz[]
        ) AS x(user_id, body, visible_to_resident, created_at)
      `);
    }

    rowBoundaries.push({
      row,
      taskId,
      isNew: !existingTaskId,
      otherChanges,
      taskUpdateOffset,
      start: rowQueryStart,
      end: queries.length,
    });
  }

  await flushQueries();

  revalidatePath("/");
  revalidatePath("/all-tasks");
  revalidatePath("/my-tasks");

  const success =
    unchanged > 0
      ? t(dict.superAdmin.uploadSuccessUnchanged, { created, updated, unchanged })
      : updated > 0
        ? t(dict.superAdmin.uploadSuccessDetailed, { created, updated })
        : t(dict.superAdmin.uploadSuccess, { count: created });

  failures.sort((a, b) => a.rowNumber - b.rowNumber);
  return {
    success,
    created,
    updated,
    unchanged,
    failures,
  };
}

class CategoryImportRowError extends Error {
  constructor(
    public readonly rowNumber: number,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "CategoryImportRowError";
  }
}

export async function importCategoriesAction(
  complexId: string,
  rows: CategoryImportRow[],
): Promise<{
  error?: string;
  success?: string;
  created?: number;
  updated?: number;
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }
  const parsedComplexId = z.string().uuid().safeParse(complexId);
  if (!parsedComplexId.success) {
    return { error: dict.admin.complexNotFound };
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.categoriesUploadEmpty };
  }

  try {
    // Schema prerequisites (dropping the old name-uniqueness constraint and
    // scoping external_id uniqueness to complex_id) require table ownership
    // that the app's own DB role (app_user) doesn't have, so they can't run
    // here — see db/task_categories_scope_external_id_unique_per_complex.sql,
    // which must be applied once by a role that owns public.task_categories.

    const existing = await sql`
      SELECT id, name, external_id, parent_category_id
      FROM task_categories
      WHERE complex_id = ${parsedComplexId.data}
    `;

    const plan = planCategoriesImport({
      rows,
      existing: existing.map((row) => ({
        id: row.id as string,
        name: row.name as string,
        external_id: (row.external_id as string | null) ?? null,
        parent_category_id: (row.parent_category_id as string | null) ?? null,
      })),
    });

    if (plan.items.length === 0) {
      return {
        error: t(dict.superAdmin.categoriesUploadAllSkipped, {
          skipped: plan.skipped.length,
        }),
      };
    }

    // Pass 1: upsert name + external_id (parents resolved in pass 2).
    function buildUpsertQuery(item: CategoryImportPlanItem) {
      return item.action === "update"
        ? sql`
            UPDATE task_categories
            SET
              name = ${item.name},
              external_id = ${item.externalId}
            WHERE id = ${item.id} AND complex_id = ${parsedComplexId.data}
          `
        : sql`
            INSERT INTO task_categories (id, name, external_id, complex_id)
            VALUES (${item.id}, ${item.name}, ${item.externalId}, ${parsedComplexId.data})
          `;
    }

    const CHUNK = 40;
    for (let i = 0; i < plan.items.length; i += CHUNK) {
      const chunkItems = plan.items.slice(i, i + CHUNK);
      try {
        await sql.transaction(chunkItems.map(buildUpsertQuery));
      } catch (chunkError) {
        // Isolate which row in the failed chunk caused it.
        for (const item of chunkItems) {
          try {
            await buildUpsertQuery(item);
          } catch (rowError) {
            throw new CategoryImportRowError(item.rowNumber, rowError);
          }
        }
        throw chunkError;
      }
    }

    // Map external_id → uuid after upsert (includes pre-existing + this file).
    // Scoped to this complex: external_id is only unique within a complex.
    const allCategories = await sql`
      SELECT id, external_id
      FROM task_categories
      WHERE complex_id = ${parsedComplexId.data} AND external_id IS NOT NULL
    `;
    const idByExternal = new Map(
      allCategories.map((row) => [
        row.external_id as string,
        row.id as string,
      ]),
    );

    // Pass 2: set parent_category_id from CSV parent category id → our uuid.
    // Every imported row with a parent is guaranteed to resolve (plan filtered).
    function buildParentQuery(item: CategoryImportPlanItem, parentId: string | null) {
      return sql`
        UPDATE task_categories
        SET parent_category_id = ${parentId}
        WHERE id = ${item.id}
      `;
    }

    const parentSteps: { item: CategoryImportPlanItem; parentId: string | null }[] = [];
    for (const item of plan.items) {
      if (!item.parentExternalId) {
        parentSteps.push({ item, parentId: null });
        continue;
      }
      const parentId = idByExternal.get(item.parentExternalId) ?? null;
      if (!parentId || parentId === item.id) {
        // Should not happen after planning; skip rather than orphan.
        continue;
      }
      parentSteps.push({ item, parentId });
    }

    for (let i = 0; i < parentSteps.length; i += CHUNK) {
      const chunkSteps = parentSteps.slice(i, i + CHUNK);
      try {
        await sql.transaction(chunkSteps.map((step) => buildParentQuery(step.item, step.parentId)));
      } catch (chunkError) {
        for (const step of chunkSteps) {
          try {
            await buildParentQuery(step.item, step.parentId);
          } catch (rowError) {
            throw new CategoryImportRowError(step.item.rowNumber, rowError);
          }
        }
        throw chunkError;
      }
    }

    const created = plan.items.filter((item) => item.action === "create").length;
    const updated = plan.items.filter((item) => item.action === "update").length;
    const skipped = plan.skipped.length;

    revalidatePath("/profile");
    revalidatePath("/");

    return {
      success: t(dict.superAdmin.categoriesUploadSuccess, {
        create: created,
        update: updated,
        skipped,
      }),
      created,
      updated,
    };
  } catch (error) {
    console.error("importCategoriesAction failed:", error);
    if (error instanceof CategoryImportRowError) {
      return {
        error: t(dict.superAdmin.categoriesImportRowFailed, {
          row: error.rowNumber,
          message: error.message,
        }),
      };
    }
    const detail =
      error &&
      typeof error === "object" &&
      "detail" in error &&
      typeof (error as { detail?: unknown }).detail === "string"
        ? (error as { detail: string }).detail
        : null;
    const message = detail ?? (error instanceof Error ? error.message : String(error));
    return {
      error: `${dict.superAdmin.categoriesUploadFailed}: ${message}`,
    };
  }
}

export async function importScheduledMissionsAction(
  complexId: string,
  rows: MissionImportRow[],
  options: { pauseAll?: boolean } = {},
): Promise<{
  error?: string;
  success?: string;
  created?: number;
  updated?: number;
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.scheduledMissionsUploadEmpty };
  }
  rows = expandMissionRowsFromTransport(rows);
  // "Pause all" overrides whatever paused state the file carries.
  if (options.pauseAll) {
    rows = rows.map((row) => ({ ...row, isPaused: true }));
  }
  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) return { error: dict.admin.complexNotFound };

  console.info("importScheduledMissionsAction started", {
    rowCount: rows.length,
  });

  const [buildings, floors, areas, equipment, complexUsers, categories] = await Promise.all([
    sql`SELECT id, name, complex_id FROM buildings WHERE complex_id = ${scopedComplexId} ORDER BY name ASC`,
    sql`
      SELECT id, name, number, building_id FROM floors
      WHERE building_id IN (SELECT id FROM buildings WHERE complex_id = ${scopedComplexId})
    `,
    sql`
      SELECT id, name, floor_id, parent_area_id, building_id
      FROM areas
      WHERE building_id IN (SELECT id FROM buildings WHERE complex_id = ${scopedComplexId})
    `,
    sql`
      SELECT id, name, building_id, floor_id, area_id
      FROM equipment
      WHERE building_id IN (SELECT id FROM buildings WHERE complex_id = ${scopedComplexId})
    `,
    usersSql`
      SELECT u.id, u.full_name, ucp.complex_id
      FROM users u
      INNER JOIN user_complex_permissions ucp ON ucp.user_id = u.id
      WHERE ucp.complex_id = ${scopedComplexId}
    `,
    sql`SELECT id, name FROM task_categories WHERE complex_id = ${scopedComplexId}`,
  ]);

  const usersByComplex = new Map<string, { id: string; full_name: string }[]>();
  for (const row of complexUsers) {
    const complexId = row.complex_id as string;
    const list = usersByComplex.get(complexId) ?? [];
    list.push({ id: row.id as string, full_name: row.full_name as string });
    usersByComplex.set(complexId, list);
  }
  const users = buildings.flatMap((building) => {
    const complexId = building.complex_id as string | null;
    if (!complexId) return [];
    return (usersByComplex.get(complexId) ?? []).map((u) => ({
      id: u.id,
      full_name: u.full_name,
      building_id: building.id as string,
    }));
  });

  const floorsByBuilding = new Map<string, AreaImportFloor[]>();
  for (const row of floors) {
    const buildingId = row.building_id as string;
    const list = floorsByBuilding.get(buildingId) ?? [];
    list.push({
      id: row.id as string,
      name: row.name as string,
      number: Number(row.number),
    });
    floorsByBuilding.set(buildingId, list);
  }

  const areasByBuilding = new Map<string, EquipmentLocationArea[]>();
  for (const row of areas) {
    const buildingId = row.building_id as string;
    const list = areasByBuilding.get(buildingId) ?? [];
    list.push({
      id: row.id as string,
      name: row.name as string,
      floor_id: (row.floor_id as string | null) ?? null,
      parent_area_id: (row.parent_area_id as string | null) ?? null,
    });
    areasByBuilding.set(buildingId, list);
  }

  const equipmentByBuilding = new Map<string, Array<{
    id: string;
    name: string;
    building_id: string;
    floor_id: string | null;
    area_id: string | null;
  }>>();
  for (const row of equipment) {
    const buildingId = row.building_id as string;
    const list = equipmentByBuilding.get(buildingId) ?? [];
    list.push({
      id: row.id as string,
      name: row.name as string,
      building_id: buildingId,
      floor_id: (row.floor_id as string | null) ?? null,
      area_id: (row.area_id as string | null) ?? null,
    });
    equipmentByBuilding.set(buildingId, list);
  }

  const resolved = resolveMissionImportRows({
    rows,
    buildings: buildings.map((row) => ({
      id: row.id as string,
      name: row.name as string,
    })),
    floorsByBuilding,
    areasByBuilding,
    equipmentByBuilding,
    users: users.map((row) => ({
      id: row.id as string,
      full_name: row.full_name as string,
      building_id: (row.building_id as string | null) ?? null,
    })),
    categories: categories.map((row) => ({
      id: row.id as string,
      name: row.name as string,
    })),
    fallbackOpenedByUserId: user.id,
  });

  if (!resolved.ok) {
    return {
      error: t(dict.superAdmin.uploadRowError, {
        row: resolved.rowNumber,
        message: t(dict.superAdmin.userNotFound, { name: resolved.value }),
      }),
    };
  }

  const categoryIdByName = new Map(
    categories.map((row) => [
      (row.name as string).trim().toLowerCase(),
      row.id as string,
    ]),
  );

  for (const name of resolved.categoryNamesToCreate) {
    const id = crypto.randomUUID();
    try {
      await sql`
        INSERT INTO task_categories (id, name, complex_id)
        VALUES (${id}, ${name}, ${scopedComplexId})
      `;
      categoryIdByName.set(name.trim().toLowerCase(), id);
    } catch {
      const existing = await sql`
        SELECT id FROM task_categories
        WHERE name = ${name} AND complex_id = ${scopedComplexId}
        LIMIT 1
      `;
      if (existing[0]?.id) {
        categoryIdByName.set(name.trim().toLowerCase(), existing[0].id as string);
      }
    }
  }

  const externalIds = [
    ...new Set(
      resolved.rows.map((row) => row.externalId.trim()).filter(Boolean),
    ),
  ];

  // Rows without an external id (files keyed only by source_index) are
  // identified by title + their position in the Visitt table, stored as a
  // synthetic external_id. A re-upload updates the same mission, while two
  // same-named missions at different positions (e.g. in different files) stay
  // separate. Missions imported before this had no external_id: those are still
  // matched by title alone (each at most once) so a re-upload doesn't duplicate.
  const positionExternalId = (row: { sourceIndex?: string; externalId: string }) => {
    const position = Number.parseInt((row.sourceIndex ?? "").trim(), 10);
    return !row.externalId.trim() && Number.isInteger(position) && position > 0
      ? `visitt-position:${scopedComplexId}:${position}`
      : null;
  };
  const positionExternalIds = resolved.rows
    .map(positionExternalId)
    .filter((id): id is string => id !== null);
  const missionsWithoutExternalId = resolved.rows.some(
    (row) => !row.externalId.trim(),
  );
  const existingTemplatesByTitle = new Map<string, string[]>();
  const existingByPosition = new Map<string, { id: string; title: string }>();
  if (missionsWithoutExternalId) {
    const templateRows = await sql`
      SELECT id, title, external_id
      FROM tasks
      WHERE type = 'template-mission'
        AND building_id IN (SELECT id FROM buildings WHERE complex_id = ${scopedComplexId})
      ORDER BY created_at ASC
    `;
    for (const row of templateRows) {
      const externalId = (row.external_id as string | null) ?? null;
      if (externalId && positionExternalIds.includes(externalId)) {
        existingByPosition.set(externalId, {
          id: row.id as string,
          title: (row.title as string | null) ?? "",
        });
      }
      // Only missions without any external_id are title-matched.
      if (externalId) continue;
      const key = normalizeLookup((row.title as string | null) ?? "");
      if (!key) continue;
      const list = existingTemplatesByTitle.get(key) ?? [];
      list.push(row.id as string);
      existingTemplatesByTitle.set(key, list);
    }
  }

  const existingRows =
    externalIds.length > 0
      ? await sql`
          SELECT id, external_id
          FROM tasks
          WHERE type = 'template-mission'
            AND external_id = ANY(${externalIds}::text[])
            AND building_id IN (SELECT id FROM buildings WHERE complex_id = ${scopedComplexId})
        `
      : [];

  const existingByExternalId = new Map(
    existingRows.map((row) => [row.external_id as string, row.id as string]),
  );

  // tasks.external_id is unique across all complexes and task types
  // (tasks_external_id_uidx). An ID used by anything other than this complex's
  // scheduled mission can't be inserted, so stop with a readable error first.
  const foreignExternalIds = externalIds.filter(
    (externalId) => externalId && !existingByExternalId.has(externalId),
  );
  if (foreignExternalIds.length > 0) {
    const conflicts = await sql`
      SELECT t.external_id, t.type, t.title, t.description, c.name AS complex_name
      FROM tasks t
      LEFT JOIN buildings b ON b.id = t.building_id
      LEFT JOIN complexes c ON c.id = b.complex_id
      WHERE t.external_id = ANY(${foreignExternalIds}::text[])
      LIMIT 1
    `;
    const conflict = conflicts[0];
    if (conflict) {
      const externalId = conflict.external_id as string;
      const rowNumber =
        resolved.rows.find((row) => row.externalId.trim() === externalId)
          ?.rowNumber ?? 1;
      const type =
        conflict.type === "template-mission"
          ? dict.superAdmin.externalIdTypeTemplate
          : conflict.type === "mission"
            ? dict.superAdmin.externalIdTypeMission
            : dict.superAdmin.externalIdTypeTask;
      const title =
        ((conflict.title as string | null) ||
          (conflict.description as string | null) ||
          "").slice(0, 60);
      return {
        error: t(dict.superAdmin.uploadRowError, {
          row: rowNumber,
          message: t(dict.superAdmin.externalIdInUse, {
            externalId,
            type,
            title,
            complex: (conflict.complex_name as string | null) ?? "?",
          }),
        }),
        created: 0,
        updated: 0,
      };
    }
  }

  const queries: ReturnType<typeof sql>[] = [];
  let created = 0;
  let updated = 0;
  const CHUNK = 40;

  async function flushQueries() {
    if (queries.length === 0) return;
    const batch = queries.splice(0, queries.length);
    for (let i = 0; i < batch.length; i += CHUNK) {
      await sql.transaction(batch.slice(i, i + CHUNK));
    }
  }

  try {
    for (const row of resolved.rows) {
      let externalId = row.externalId.trim() || null;
      let existingMissionId: string | null = null;
      if (externalId) {
        existingMissionId = existingByExternalId.get(externalId) ?? null;
      } else {
        const positionId = positionExternalId(row);
        const atPosition = positionId ? existingByPosition.get(positionId) : null;
        if (
          positionId &&
          atPosition &&
          normalizeLookup(atPosition.title) === normalizeLookup(row.title)
        ) {
          // Same title at the same position: the same mission.
          existingMissionId = atPosition.id;
          externalId = positionId;
        } else if (positionId && !atPosition) {
          // Legacy mission (no external_id) with this title is claimed once and
          // gets the position id; otherwise a new mission is created with it.
          existingMissionId =
            existingTemplatesByTitle.get(normalizeLookup(row.title))?.shift() ??
            null;
          externalId = positionId;
        } else if (!positionId) {
          existingMissionId =
            existingTemplatesByTitle.get(normalizeLookup(row.title))?.shift() ??
            null;
        }
        // Position taken by a differently-titled mission (the table shifted):
        // create a new mission without a position id so nothing is overwritten.
      }
      const missionId = existingMissionId ?? crypto.randomUUID();
      const categoryId = row.categoryName
        ? (categoryIdByName.get(row.categoryName.trim().toLowerCase()) ?? null)
        : null;

      const {
        frequency,
        weekdays,
        weekday,
        intervalCount,
        intervalUnit,
      } = row.schedule;
      // From the file's next run (see applyNextRunToSchedule); null = keep.
      const startDayOfMonth = row.schedule.startDayOfMonth ?? null;
      const startMonth = row.schedule.startMonth ?? null;
      const endWeekday = row.schedule.endWeekday ?? null;
      // Daily open/close hours from the frequency ("יומית 6:00-17:00"); the
      // file is the source of truth, so no hours clears them.
      const toTime = (hour: number | null | undefined) =>
        hour == null ? null : `${String(hour).padStart(2, "0")}:00`;
      const startTime = frequency === "day" ? toTime(row.schedule.startHour) : null;
      const endTime = frequency === "day" ? toTime(row.schedule.endHour) : null;

      if (existingMissionId) {
        queries.push(sql`
          UPDATE tasks
          SET
            external_id = COALESCE(${externalId}, external_id),
            opened_by_user_id = ${row.openedByUserId},
            opened_by_name = ${row.openedByName},
            building_id = ${row.buildingId},
            task_category_id = ${categoryId},
            floor_id = ${row.floorId},
            area_id = ${row.areaId},
            title = ${row.title},
            description = ${row.description},
            recurrence_period_start = ${row.startDate}::timestamptz,
            -- missions_cron phases "every N" cadences from created_at.
            created_at = COALESCE(${row.scheduleAnchorAt}::timestamptz, created_at),
            -- A mission in the file is wanted: one hidden earlier ("delete
            -- missions" in onboarding, or deleted in the app) is shown again.
            is_hidden = false,
            updated_at = COALESCE(${row.createdAt}::timestamptz, now())
          WHERE id = ${missionId}
            AND type = 'template-mission'
        `);

        queries.push(sql`
          UPDATE mission_schedules
          SET
            frequency = ${frequency},
            weekdays = ${weekdays}::smallint[],
            weekday = ${weekday},
            interval_count = ${intervalCount},
            interval_unit = ${intervalUnit},
            start_day_of_month = COALESCE(${startDayOfMonth}::smallint, start_day_of_month),
            start_month = COALESCE(${startMonth}::smallint, start_month),
            end_weekday = COALESCE(${endWeekday}::smallint, end_weekday),
            start_time = ${startTime}::time,
            end_time = ${endTime}::time,
            skip_holidays = ${row.skipHolidays},
            paused_at = CASE
              WHEN ${row.isPaused}::boolean IS NULL THEN paused_at
              WHEN ${row.isPaused}::boolean THEN COALESCE(paused_at, now())
              ELSE NULL
            END,
            updated_at = now()
          WHERE template_mission_id = ${missionId}
        `);

        queries.push(sql`
          DELETE FROM task_assignees
          WHERE task_id = ${missionId}
        `);

        updated += 1;
      } else {
        queries.push(sql`
          INSERT INTO tasks (
            id,
            external_id,
            opened_by_user_id,
            opened_by_name,
            building_id,
            task_category_id,
            floor_id,
            area_id,
            type,
            title,
            description,
            recurrence_period_start,
            created_at,
            updated_at
          )
          VALUES (
            ${missionId},
            ${externalId},
            ${row.openedByUserId},
            ${row.openedByName},
            ${row.buildingId},
            ${categoryId},
            ${row.floorId},
            ${row.areaId},
            'template-mission',
            ${row.title},
            ${row.description},
            ${row.startDate}::timestamptz,
            COALESCE(${row.scheduleAnchorAt}::timestamptz, ${row.createdAt}::timestamptz, now()),
            COALESCE(${row.createdAt}::timestamptz, now())
          )
        `);

        queries.push(sql`
          INSERT INTO mission_schedules (
            template_mission_id,
            frequency,
            weekdays,
            weekday,
            interval_count,
            interval_unit,
            start_day_of_month,
            start_month,
            end_weekday,
            start_time,
            end_time,
            skip_holidays,
            paused_at
          )
          VALUES (
            ${missionId},
            ${frequency},
            ${weekdays}::smallint[],
            ${weekday},
            ${intervalCount},
            ${intervalUnit},
            ${startDayOfMonth}::smallint,
            ${startMonth}::smallint,
            ${endWeekday}::smallint,
            ${startTime}::time,
            ${endTime}::time,
            ${row.skipHolidays},
            CASE WHEN ${row.isPaused}::boolean THEN now() ELSE NULL END
          )
        `);

        if (externalId) existingByExternalId.set(externalId, missionId);
        created += 1;
      }

      if (row.assigneeIds.length > 0) {
        queries.push(sql`
          INSERT INTO task_assignees (task_id, user_id)
          SELECT ${missionId}, unnest(${row.assigneeIds}::uuid[])
        `);
      }

      queries.push(sql`
        DELETE FROM task_checklists
        WHERE task_id = ${missionId}
      `);

      if (row.checklistGroups.length > 0) {
        for (const [checklistIndex, checklist] of row.checklistGroups.entries()) {
          const { title: checklistTitle, items } = checklist;
          const checklistId = crypto.randomUUID();
          const itemIds = items.map(() => crypto.randomUUID());
          queries.push(sql`
            INSERT INTO task_checklists (id, task_id, title, sort_order)
            VALUES (${checklistId}, ${missionId}, ${checklistTitle}, ${checklistIndex})
          `);
          if (checklist.locations.length > 0) {
            queries.push(sql`
              INSERT INTO checklist_locations (
                task_checklist_id, building_id, floor_id, area_id,
                equipment_id, label, sort_order
              )
              SELECT ${checklistId}, x.building_id, x.floor_id, x.area_id,
                x.equipment_id, x.label, x.ord - 1
              FROM unnest(
                ${checklist.locations.map((location) => location.buildingId)}::uuid[],
                ${checklist.locations.map((location) => location.floorId)}::uuid[],
                ${checklist.locations.map((location) => location.areaId)}::uuid[],
                ${checklist.locations.map((location) => location.equipmentId)}::uuid[],
                ${checklist.locations.map((location) => location.label)}::text[]
              ) WITH ORDINALITY AS x(building_id, floor_id, area_id, equipment_id, label, ord)
            `);
          }
          // A conditional item points at the item with the controlling
          // question's sort order in this same checklist.
          const itemIdBySortOrder = new Map<number, string>();
          items.forEach((item, index) => {
            if (!itemIdBySortOrder.has(item.sortOrder)) {
              itemIdBySortOrder.set(item.sortOrder, itemIds[index]!);
            }
          });
          const showIfItemIds = items.map((item, index) => {
            if (item.showIfSortOrder == null) return null;
            const parentId = itemIdBySortOrder.get(item.showIfSortOrder) ?? null;
            return parentId && parentId !== itemIds[index] ? parentId : null;
          });
          queries.push(sql`
            INSERT INTO task_checklist_items (
              id, task_checklist_id, label, sort_order, item_type,
              field_type_original, is_required, number_unit, number_rule,
              number_min, number_max, options, show_if_item_id, show_if_values
            )
            SELECT
              x.id, ${checklistId}, x.label, x.sort_order, x.item_type,
              x.field_type_original, x.is_required, x.number_unit, x.number_rule,
              x.number_min, x.number_max, x.options::jsonb,
              x.show_if_item_id, x.show_if_values::jsonb
            FROM unnest(
              ${itemIds}::uuid[],
              ${items.map((item) => item.label)}::text[],
              ${items.map((item) => item.sortOrder)}::int[],
              ${items.map((item) => item.itemType)}::text[],
              ${items.map((item) => item.fieldTypeOriginal)}::text[],
              ${items.map((item) => item.isRequired)}::boolean[],
              ${items.map((item) => item.numberUnit)}::text[],
              ${items.map((item) => item.numberRule)}::text[],
              ${items.map((item) => item.numberMin)}::numeric[],
              ${items.map((item) => item.numberMax)}::numeric[],
              ${items.map((item) => JSON.stringify(item.options))}::text[],
              ${showIfItemIds}::uuid[],
              ${items.map((item, index) =>
                JSON.stringify(showIfItemIds[index] ? (item.showIfValues ?? []) : []),
              )}::text[]
            ) AS x(
              id, label, sort_order, item_type, field_type_original,
              is_required, number_unit, number_rule, number_min, number_max, options,
              show_if_item_id, show_if_values
            )
          `);
        }
      }

      if (queries.length >= CHUNK) {
        await flushQueries();
      }
    }

    await flushQueries();
  } catch (error) {
    await flushQueries().catch(() => undefined);
    const databaseError = error as {
      code?: unknown;
      constraint?: unknown;
      detail?: unknown;
      message?: unknown;
      severity?: unknown;
      table?: unknown;
    };
    console.error("importScheduledMissionsAction write failed", {
      code: databaseError.code,
      constraint: databaseError.constraint,
      created,
      detail: databaseError.detail,
      message: databaseError.message,
      severity: databaseError.severity,
      table: databaseError.table,
      updated,
    });
    return {
      error: t(dict.superAdmin.scheduledMissionsWriteFailed, {
        created,
        detail: describeDbError(error),
      }),
      created,
      updated,
    };
  }

  revalidatePath("/profile");
  revalidatePath("/missions");

  const success =
    updated > 0
      ? t(dict.superAdmin.scheduledMissionsUploadSuccessDetailed, {
          created,
          updated,
        })
      : t(dict.superAdmin.scheduledMissionsUploadSuccess, { count: created });

  return {
    success,
    created,
    updated,
  };
}

type MissionHistoryReferenceData = {
  buildings: TaskImportBuilding[];
  floorsByBuilding: Map<string, AreaImportFloor[]>;
  areasByBuilding: Map<string, EquipmentLocationArea[]>;
  usersByNormalizedName: Map<string, string>;
  existingMissionsByExternalId: Map<string, string>;
  existingExternalIdsAllTypes: Set<string>;
  templatesByNormalizedTitle: Map<string, MissionHistoryTemplateMatch>;
  categoriesByNormalizedName: Map<string, string>;
};

async function loadMissionHistoryReferenceData(
  complexId: string,
  rows: MissionHistoryImportRow[],
): Promise<MissionHistoryReferenceData> {
  // Only the batch's own ids matter for matching/conflicts; scanning every
  // external_id in tasks on each batch made large previews crawl.
  const externalIds = [...new Set(rows.map((row) => row.externalId))];
  const [
    buildings,
    floors,
    areas,
    users,
    existingMissions,
    existingExternalIds,
    templates,
    categories,
  ] = await Promise.all([
      sql`SELECT id, name FROM buildings WHERE complex_id = ${complexId} ORDER BY name ASC`,
      sql`
        SELECT id, name, number, building_id FROM floors
        WHERE building_id IN (SELECT id FROM buildings WHERE complex_id = ${complexId})
      `,
      sql`
        SELECT id, name, floor_id, parent_area_id, building_id
        FROM areas
        WHERE building_id IN (SELECT id FROM buildings WHERE complex_id = ${complexId})
      `,
      usersSql`
        SELECT DISTINCT u.id, u.full_name
        FROM users u
        INNER JOIN user_complex_permissions ucp ON ucp.user_id = u.id
        WHERE ucp.complex_id = ${complexId}
      `,
      sql`
        SELECT id, external_id
        FROM tasks
        WHERE type = 'mission' AND external_id = ANY(${externalIds}::text[])
          AND building_id IN (SELECT id FROM buildings WHERE complex_id = ${complexId})
      `,
      // Deliberately system-wide: tasks.external_id is globally unique, so a
      // row colliding with ANY existing task (incl. another complex's) is
      // skipped as a conflict rather than inserted or updated.
      sql`SELECT external_id FROM tasks WHERE external_id = ANY(${externalIds}::text[])`,
      sql`
        SELECT id, title, task_category_id, building_id, floor_id, area_id
        FROM tasks
        WHERE type = 'template-mission'
          AND building_id IN (SELECT id FROM buildings WHERE complex_id = ${complexId})
      `,
      sql`SELECT id, name FROM task_categories WHERE complex_id = ${complexId}`,
    ]);

  const floorsByBuilding = new Map<string, AreaImportFloor[]>();
  for (const row of floors) {
    const buildingId = row.building_id as string;
    const list = floorsByBuilding.get(buildingId) ?? [];
    list.push({
      id: row.id as string,
      name: row.name as string,
      number: Number(row.number),
    });
    floorsByBuilding.set(buildingId, list);
  }

  const areasByBuilding = new Map<string, EquipmentLocationArea[]>();
  for (const row of areas) {
    const buildingId = row.building_id as string;
    const list = areasByBuilding.get(buildingId) ?? [];
    list.push({
      id: row.id as string,
      name: row.name as string,
      floor_id: (row.floor_id as string | null) ?? null,
      parent_area_id: (row.parent_area_id as string | null) ?? null,
    });
    areasByBuilding.set(buildingId, list);
  }

  const usersByNormalizedName = new Map<string, string>();
  for (const row of users) {
    const key = normalizeLookup(row.full_name as string);
    if (key && !usersByNormalizedName.has(key)) {
      usersByNormalizedName.set(key, row.id as string);
    }
  }

  const templatesByNormalizedTitle = new Map<string, MissionHistoryTemplateMatch>();
  for (const row of templates) {
    templatesByNormalizedTitle.set(normalizeLookup(row.title as string), {
      id: row.id as string,
      taskCategoryId: (row.task_category_id as string | null) ?? null,
      buildingId: (row.building_id as string | null) ?? null,
      floorId: (row.floor_id as string | null) ?? null,
      areaId: (row.area_id as string | null) ?? null,
    });
  }

  const categoriesByNormalizedName = new Map<string, string>();
  for (const row of categories) {
    const key = normalizeLookup(row.name as string);
    if (key && !categoriesByNormalizedName.has(key)) {
      categoriesByNormalizedName.set(key, row.id as string);
    }
  }

  return {
    buildings: buildings.map((row) => ({
      id: row.id as string,
      name: row.name as string,
    })),
    floorsByBuilding,
    areasByBuilding,
    usersByNormalizedName,
    existingMissionsByExternalId: new Map(
      existingMissions.map((row) => [
        row.external_id as string,
        row.id as string,
      ]),
    ),
    existingExternalIdsAllTypes: new Set(
      existingExternalIds.map((row) => row.external_id as string),
    ),
    templatesByNormalizedTitle,
    categoriesByNormalizedName,
  };
}

/**
 * Adds Visitt's description (and, when the file has it, the next run) to the
 * scheduled missions already in the database. Rows are matched by title and
 * building; nothing is created.
 */
export async function importMissionDescriptionsAction(
  complexId: string,
  rows: MissionDescriptionImportRow[],
): Promise<{
  error?: string;
  updated?: number;
  failures?: { rowNumber: number; label: string; error: string }[];
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.missionDescriptionsUploadEmpty };
  }
  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) return { error: dict.admin.complexNotFound };

  try {
    const missionRows = await sql`
      SELECT
        t.id, t.title, b.name AS building_name,
        ms.frequency, ms.weekdays, ms.weekday, ms.interval_count,
        ms.interval_unit, ms.start_day_of_month, ms.start_month,
        ms.end_weekday, t.created_at
      FROM tasks t
      INNER JOIN buildings b ON b.id = t.building_id
      LEFT JOIN mission_schedules ms ON ms.template_mission_id = t.id
      WHERE t.type = 'template-mission'
        AND b.complex_id = ${scopedComplexId}
      ORDER BY t.created_at ASC
    `;
    const targets: DescriptionTarget[] = missionRows.map((row) => ({
      id: row.id as string,
      title: (row.title as string | null) ?? "",
      buildingName: (row.building_name as string | null) ?? "",
    }));
    const missionById = new Map(missionRows.map((row) => [row.id as string, row]));

    const claimed = new Set<string>();
    const failures: { rowNumber: number; label: string; error: string }[] = [];
    const queries: ReturnType<typeof sql>[] = [];
    let updated = 0;

    for (const row of rows) {
      const target = matchMissionForDescription(row, targets, claimed);
      if (!target) {
        failures.push({
          rowNumber: row.rowNumber,
          label: row.title,
          error: t(dict.superAdmin.missionDescriptionsNotFound, { title: row.title }),
        });
        continue;
      }
      claimed.add(target.id);
      const mission = missionById.get(target.id)!;

      if (row.description) {
        queries.push(sql`
          UPDATE tasks
          SET description = ${row.description}, updated_at = now()
          WHERE id = ${target.id} AND type = 'template-mission'
        `);
      }

      if (row.nextRun && mission.frequency) {
        const current: ParsedMissionSchedule = {
          frequency: mission.frequency as ParsedMissionSchedule["frequency"],
          weekdays: (mission.weekdays as number[] | null) ?? null,
          weekday: (mission.weekday as number | null) ?? null,
          intervalCount: (mission.interval_count as number | null) ?? null,
          intervalUnit:
            (mission.interval_unit as ParsedMissionSchedule["intervalUnit"]) ?? null,
          startDayOfMonth: (mission.start_day_of_month as number | null) ?? null,
          startMonth: (mission.start_month as number | null) ?? null,
          endWeekday: (mission.end_weekday as number | null) ?? null,
        };
        const { schedule, anchorAt } = applyNextRunToSchedule(
          current,
          row.nextRun,
          mission.created_at ? new Date(mission.created_at as string).toISOString() : null,
        );
        queries.push(sql`
          UPDATE mission_schedules
          SET
            weekday = ${schedule.weekday},
            start_day_of_month = ${schedule.startDayOfMonth ?? null},
            start_month = ${schedule.startMonth ?? null},
            end_weekday = ${schedule.endWeekday ?? null},
            updated_at = now()
          WHERE template_mission_id = ${target.id}
        `);
        if (anchorAt) {
          queries.push(sql`
            UPDATE tasks SET created_at = ${anchorAt}::timestamptz
            WHERE id = ${target.id} AND type = 'template-mission'
          `);
        }
      }
      updated += 1;
    }

    const CHUNK = 40;
    for (let i = 0; i < queries.length; i += CHUNK) {
      await sql.transaction(queries.slice(i, i + CHUNK));
    }
    revalidatePath("/all-tasks");
    return { updated, failures };
  } catch (error) {
    console.error("importMissionDescriptionsAction failed:", error);
    return { error: dict.superAdmin.missionDescriptionsUploadFailed };
  }
}

export async function previewMissionHistoryImportAction(
  complexId: string,
  rows: MissionHistoryImportRow[],
): Promise<{ error: string } | { rows: ResolvedMissionHistoryImportRow[] }> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.missionHistoryUploadEmpty };
  }
  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) return { error: dict.admin.complexNotFound };

  const refData = await loadMissionHistoryReferenceData(scopedComplexId, rows);
  return { rows: classifyMissionHistoryImportRows({ rows, ...refData }) };
}

export type MissionHistoryImportFailure = {
  rowNumber: number;
  label: string;
  error: string;
};

export async function importMissionHistoryAction(
  complexId: string,
  rows: MissionHistoryImportRow[],
): Promise<{
  error?: string;
  success?: string;
  created?: number;
  updated?: number;
  skipped?: number;
  failures?: MissionHistoryImportFailure[];
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.missionHistoryUploadEmpty };
  }
  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) return { error: dict.admin.complexNotFound };

  const refData = await loadMissionHistoryReferenceData(scopedComplexId, rows);
  const classified = classifyMissionHistoryImportRows({ rows, ...refData });

  const allImageUrls = [
    ...new Set(classified.flatMap((row) => row.imageUrls)),
  ];
  const sourceAttachmentByUrl = new Map<string, SourceAttachmentMeta>();
  if (allImageUrls.length > 0) {
    const existingSourceRows = await sql`
      SELECT
        tas.source_storage_url,
        ta.file_name,
        ta.mime_type,
        ta.storage_url
      FROM task_attachment_sources tas
      INNER JOIN task_attachments ta ON ta.id = tas.task_attachment_id
      WHERE tas.source_system = ${MISSION_HISTORY_ATTACHMENT_SOURCE_SYSTEM}
        AND tas.source_storage_url = ANY(${allImageUrls}::text[])
    `;
    for (const row of existingSourceRows) {
      sourceAttachmentByUrl.set(row.source_storage_url as string, {
        file_name: row.file_name as string,
        mime_type: row.mime_type as string,
        storage_url: row.storage_url as string,
      });
    }
    const missingUrls = allImageUrls.filter(
      (url) => !sourceAttachmentByUrl.has(url),
    );
    if (missingUrls.length > 0) {
      let settled: SettledS3Upload[];
      try {
        settled = await uploadUrlsToS3Settled(
          missingUrls,
          { complexId: scopedComplexId, ownerId: "imported", area: "tasks" },
          { concurrency: 4 },
        );
      } catch (error) {
        if (error instanceof S3ConfigError) {
          return { error: dict.errors.s3NotConfigured };
        }
        throw error;
      }
      for (const [index, result] of settled.entries()) {
        const url = missingUrls[index]!;
        if (result.ok) {
          sourceAttachmentByUrl.set(url, {
            file_name: result.file.file_name,
            mime_type: result.file.mime_type,
            storage_url: result.file.storage_url,
          });
          continue;
        }
        const message =
          result.error instanceof Error ? result.error.message : String(result.error);
        // Any other image that can't be copied (deleted at the source, still
        // failing after retries…) is left out; the mission itself imports.
        console.warn("importMissionHistoryAction: skipping image", {
          url,
          error: message,
        });
      }
    }
  }

  function queueMissionHistoryAttachmentInserts(
    queries: ReturnType<typeof sql>[],
    taskId: string,
    urls: string[],
  ) {
    // Pair each file with its URL before filtering: skipped (deleted) images
    // would otherwise shift the source URLs of the ones after them.
    const files = urls.flatMap((url) => {
      const file = sourceAttachmentByUrl.get(url);
      return file ? [{ ...file, source_storage_url: url }] : [];
    });
    if (files.length === 0) return;

    const ids = files.map(() => crypto.randomUUID());
    queries.push(sql`
      WITH candidates AS (
        SELECT *
        FROM unnest(
          ${ids}::uuid[],
          ${files.map((f) => f.file_name)}::text[],
          ${files.map((f) => f.mime_type)}::text[],
          ${files.map((f) => f.storage_url)}::text[],
          ${files.map((f) => f.source_storage_url)}::text[]
        ) AS x(id, file_name, mime_type, storage_url, source_storage_url)
      ),
      new_for_task AS (
        SELECT c.*
        FROM candidates c
        WHERE NOT EXISTS (
          SELECT 1
          FROM task_attachment_sources tas
          INNER JOIN task_attachments ta ON ta.id = tas.task_attachment_id
          WHERE tas.source_system = ${MISSION_HISTORY_ATTACHMENT_SOURCE_SYSTEM}
            AND tas.source_storage_url = c.source_storage_url
            AND ta.task_id = ${taskId}
        )
      ),
      inserted_attachments AS (
        INSERT INTO task_attachments (
          id, task_id, file_name, mime_type, storage_url, storage_key, attachment_type
        )
        SELECT id, ${taskId}, file_name, mime_type, storage_url,
          CASE WHEN storage_url LIKE 's3://%' THEN substr(storage_url, 6) END,
          'resolution'
        FROM new_for_task
        RETURNING id
      )
      INSERT INTO task_attachment_sources (
        task_attachment_id, source_system, source_storage_url, imported_at, last_checked_at
      )
      SELECT nf.id, ${MISSION_HISTORY_ATTACHMENT_SOURCE_SYSTEM}, nf.source_storage_url, now(), now()
      FROM new_for_task nf
      INNER JOIN inserted_attachments ia ON ia.id = nf.id
      WHERE NOT EXISTS (
        SELECT 1 FROM task_attachment_sources tas
        WHERE tas.source_system = ${MISSION_HISTORY_ATTACHMENT_SOURCE_SYSTEM}
          AND tas.source_storage_url = nf.source_storage_url
      )
      ON CONFLICT (source_system, source_storage_url) DO NOTHING
    `);
  }

  // Each row's queries stay together so a row is written all or nothing.
  // Rows are sent in groups for speed; when a group fails, its rows are
  // retried one by one so the failing row is reported and the rest import.
  type PendingRow = {
    rowNumber: number;
    externalId: string;
    title: string;
    action: "create" | "update";
    queries: ReturnType<typeof sql>[];
    /** Copy the scheduled mission's checklists in once the row is written. */
    templateSync: { missionId: string; templateId: string } | null;
  };
  const pending: PendingRow[] = [];
  const templateSyncs: PendingRow[] = [];
  const failures: MissionHistoryImportFailure[] = [];
  let created = 0;
  let updated = 0;
  let skipped = 0;
  const CHUNK = 150;

  function countWritten(row: PendingRow) {
    if (row.action === "create") created += 1;
    else updated += 1;
    if (row.templateSync) templateSyncs.push(row);
  }

  async function flushPending() {
    if (pending.length === 0) return;
    const batch = pending.splice(0, pending.length);
    try {
      await sql.transaction(batch.flatMap((row) => row.queries));
      batch.forEach(countWritten);
      return;
    } catch (error) {
      if (isDatabaseConnectionError(error)) throw error;
    }
    for (const row of batch) {
      try {
        await sql.transaction(row.queries);
        countWritten(row);
      } catch (rowError) {
        if (isDatabaseConnectionError(rowError)) throw rowError;
        console.error("importMissionHistoryAction row failed", {
          rowNumber: row.rowNumber,
          externalId: row.externalId,
          error: rowError,
        });
        failures.push({
          rowNumber: row.rowNumber,
          label: `${row.externalId} · ${row.title}`,
          error: describeDbError(rowError),
        });
      }
    }
  }

  try {
    for (const row of classified) {
      if (row.classification === "skip") {
        skipped += 1;
        continue;
      }

      const queries: ReturnType<typeof sql>[] = [];
      const missionId = row.existingMissionId ?? crypto.randomUUID();
      const description = row.note || row.title;

      if (row.classification === "update") {
        queries.push(sql`
          UPDATE tasks
          SET
            title = ${row.title},
            description = ${description},
            status = ${row.status},
            resolution = ${row.note || null},
            resolved_at = ${row.status === "closed" ? (row.closedAt ?? row.dueAt) : null}::timestamptz,
            resolved_by_user_id = ${row.status === "closed" ? row.resolvedByUserId : null},
            due_at = ${row.dueAt}::timestamptz,
            updated_at = now()
          WHERE id = ${missionId}
            AND type = 'mission'
        `);
      } else {
        queries.push(sql`
          INSERT INTO tasks (
            id, external_id, opened_by_user_id, building_id, task_category_id,
            floor_id, area_id, type, template_task_id, title, description,
            status, resolution, resolved_at, resolved_by_user_id, due_at,
            created_at, updated_at
          )
          VALUES (
            ${missionId}, ${row.externalId}, ${user.id}, ${row.buildingId}, ${row.categoryId},
            ${row.floorId}, ${row.areaId}, 'mission', ${row.templateTaskId}, ${row.title}, ${description},
            ${row.status}, ${row.note || null},
            ${row.status === "closed" ? (row.closedAt ?? row.dueAt) : null}::timestamptz,
            ${row.status === "closed" ? row.resolvedByUserId : null},
            ${row.dueAt}::timestamptz,
            COALESCE(${row.closedAt}::timestamptz, ${row.startAt ?? null}::timestamptz, now()),
            now()
          )
        `);
      }

      const isOpenRow = row.status !== "closed";
      if (isOpenRow) {
        queries.push(sql`
          DELETE FROM task_assignees
          WHERE task_id = ${missionId}
        `);
        if (row.assignedUserId) {
          queries.push(sql`
            INSERT INTO task_assignees (task_id, user_id)
            VALUES (${missionId}, ${row.assignedUserId})
          `);
        }
      }

      // Open-missions exports carry no checks: the open mission gets its
      // scheduled mission's checklists, unanswered, from missions_cron — the
      // same copy every spawned mission gets (equipment and Visitt path of
      // every stop included). One that already has checklists keeps them and
      // their answers; its stops only get what they were copied without.
      const keepsTemplateChecklists = isOpenRow && row.checklistItems.length === 0;
      let templateSync: PendingRow["templateSync"] = null;
      if (keepsTemplateChecklists) {
        if (row.templateTaskId) {
          templateSync = { missionId, templateId: row.templateTaskId };
        }
      } else {
        queries.push(sql`
          DELETE FROM task_checklists
          WHERE task_id = ${missionId}
        `);
      }

      for (const [checklistIndex, checklist] of row.checklistGroups.entries()) {
        const { title: checklistTitle, items } = checklist;
        if (items.length === 0) continue;
        const checklistId = crypto.randomUUID();
        const itemIds = items.map(() => crypto.randomUUID());
        queries.push(sql`
          INSERT INTO task_checklists (id, task_id, title, sort_order)
          VALUES (${checklistId}, ${missionId}, ${checklistTitle}, ${checklistIndex})
        `);
        if (checklist.locations.length > 0) {
          queries.push(sql`
            INSERT INTO checklist_locations (
              task_checklist_id, building_id, floor_id, area_id
            )
            SELECT ${checklistId}, x.building_id, x.floor_id, x.area_id
            FROM unnest(
              ${checklist.locations.map((location) => location.buildingId)}::uuid[],
              ${checklist.locations.map((location) => location.floorId)}::uuid[],
              ${checklist.locations.map((location) => location.areaId)}::uuid[]
            ) AS x(building_id, floor_id, area_id)
          `);
        }
        queries.push(sql`
          INSERT INTO task_checklist_items (
            id, task_checklist_id, label, sort_order, item_type,
            is_required, number_unit, number_rule, number_min, number_max,
            options, answer_value, is_completed, completed_at
          )
          SELECT
            x.id, ${checklistId}, x.label, x.sort_order, x.item_type,
            false, x.number_unit,
            CASE WHEN x.item_type = 'number' THEN 'any' ELSE NULL END,
            NULL, NULL,
            x.options::jsonb, x.answer_value, x.is_completed,
            CASE WHEN x.is_completed THEN ${row.closedAt}::timestamptz ELSE NULL END
          FROM unnest(
            ${itemIds}::uuid[],
            ${items.map((item) => item.label)}::text[],
            ${items.map((item) => item.sortOrder)}::int[],
            ${items.map((item) => item.itemType)}::text[],
            ${items.map((item) => item.numberUnit)}::text[],
            ${items.map((item) => JSON.stringify(item.options))}::text[],
            ${items.map((item) => item.answerValue)}::text[],
            ${items.map((item) => item.isCompleted)}::boolean[]
          ) AS x(
            id, label, sort_order, item_type, number_unit, options,
            answer_value, is_completed
          )
        `);
      }

      queueMissionHistoryAttachmentInserts(queries, missionId, row.imageUrls);

      pending.push({
        rowNumber: row.rowNumber,
        externalId: row.externalId,
        title: row.title,
        action: row.classification,
        queries,
        templateSync,
      });
      if (pending.reduce((sum, item) => sum + item.queries.length, 0) >= CHUNK) {
        await flushPending();
      }
    }

    await flushPending();

    // After the rows exist: missions_cron copies each one's checklists.
    // Per batch; with several batches in flight this adds up.
    const SYNC_CONCURRENCY = 1;
    for (let index = 0; index < templateSyncs.length; index += SYNC_CONCURRENCY) {
      const group = templateSyncs.slice(index, index + SYNC_CONCURRENCY);
      const results = await Promise.all(
        group.map((row) =>
          syncTemplateChecklistsViaApi(row.templateSync!.missionId, row.templateSync!.templateId),
        ),
      );
      results.forEach((result, position) => {
        if (!("error" in result)) return;
        const row = group[position]!;
        console.error("importMissionHistoryAction checklist sync failed", {
          rowNumber: row.rowNumber,
          externalId: row.externalId,
          error: result.error,
        });
        failures.push({
          rowNumber: row.rowNumber,
          label: `${row.externalId} · ${row.title}`,
          error: `${dict.superAdmin.missionHistoryChecklistSyncFailed} (${result.error})`,
        });
      });
    }
  } catch (error) {
    const databaseError = error as {
      code?: unknown;
      constraint?: unknown;
      detail?: unknown;
      message?: unknown;
      severity?: unknown;
      table?: unknown;
    };
    console.error("importMissionHistoryAction write failed", {
      code: databaseError.code,
      constraint: databaseError.constraint,
      created,
      detail: databaseError.detail,
      message: databaseError.message,
      severity: databaseError.severity,
      table: databaseError.table,
      updated,
    });
    return {
      error: describeImportFailure(error, dict, dict.admin.uploadImportFailed),
      created,
      updated,
      skipped,
      failures,
    };
  }

  revalidatePath("/profile");
  revalidatePath("/missions");

  return {
    success: t(dict.superAdmin.missionHistoryUploadSuccess, {
      created,
      updated,
      skipped,
    }),
    created,
    updated,
    skipped,
    failures,
  };
}

function isDatabaseConnectionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /error connecting to database|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|aborted|timeout/i.test(
    message,
  );
}

function describeImportFailure(
  error: unknown,
  dict: Awaited<ReturnType<typeof getDictionary>>,
  fallback: string,
): string {
  if (isDatabaseConnectionError(error)) return dict.errors.databaseUnavailable;
  const detail = error instanceof Error ? error.message : String(error);
  return `${fallback}: ${detail}`;
}

/**
 * Plans a tags upload against the tags already in the complex: a tag whose
 * name already exists there is never created again — at most its color is
 * updated.
 */
async function planFileTagsForComplex(
  complexId: string,
  rows: FileTagImportRow[],
  dict: Awaited<ReturnType<typeof getDictionary>>,
): Promise<{ error: string } | { items: FileTagImportPlanItem[] }> {
  const parsedComplexId = z.string().uuid().safeParse(complexId);
  if (!parsedComplexId.success) {
    return { error: dict.admin.complexNotFound };
  }

  const [complex] = await sql`
    SELECT id FROM complexes WHERE id = ${parsedComplexId.data} LIMIT 1
  `;
  if (!complex) {
    return { error: dict.admin.complexNotFound };
  }

  const existing = await sql`
    SELECT id, complex_id, name, color
    FROM file_tags
    WHERE complex_id = ${parsedComplexId.data}
  `;

  const plan = planFileTagsImport({
    rows,
    complexId: parsedComplexId.data,
    existing: existing.map((row) => ({
      id: row.id as string,
      complex_id: row.complex_id as string,
      name: row.name as string,
      color: (row.color as string | null) ?? null,
    })),
  });
  return { items: plan.items };
}

export async function previewFileTagsImportAction(
  complexId: string,
  rows: FileTagImportRow[],
): Promise<{ error?: string; items?: FileTagImportPlanItem[] }> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.fileTagsUploadEmpty };
  }

  try {
    const planned = await planFileTagsForComplex(complexId, rows, dict);
    if ("error" in planned) return { error: planned.error };
    return { items: planned.items };
  } catch (error) {
    console.error("previewFileTagsImportAction failed:", error);
    return { error: describeImportFailure(error, dict, dict.superAdmin.fileTagsUploadFailed) };
  }
}

export async function importFileTagsAction(
  complexId: string,
  rows: FileTagImportRow[],
): Promise<{
  error?: string;
  success?: string;
  created?: number;
  updated?: number;
  skipped?: number;
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.fileTagsUploadEmpty };
  }

  try {
    const planned = await planFileTagsForComplex(complexId, rows, dict);
    if ("error" in planned) return { error: planned.error };
    const plan = planned;

    const queries = plan.items
      .filter((item) => item.action !== "skip")
      .map((item) =>
        item.action === "update"
          ? sql`
            UPDATE file_tags
            SET color = ${item.color}
            WHERE id = ${item.id}
          `
          : sql`
            INSERT INTO file_tags (id, complex_id, name, color)
            VALUES (
              ${item.id},
              ${item.complexId},
              ${item.name},
              ${item.color}
            )
          `,
      );

    const CHUNK = 40;
    for (let i = 0; i < queries.length; i += CHUNK) {
      await sql.transaction(queries.slice(i, i + CHUNK));
    }

    const created = plan.items.filter((item) => item.action === "create").length;
    const updated = plan.items.filter((item) => item.action === "update").length;
    const skipped = plan.items.filter((item) => item.action === "skip").length;

    revalidatePath("/profile");
    revalidatePath("/documents");

    return {
      success: t(dict.superAdmin.fileTagsUploadSuccess, {
        create: created,
        update: updated,
        skip: skipped,
      }),
      created,
      updated,
      skipped,
    };
  } catch (error) {
    console.error("importFileTagsAction failed:", error);
    return { error: describeImportFailure(error, dict, dict.superAdmin.fileTagsUploadFailed) };
  }
}

type RowResolveFailure = { rowNumber: number; code: string; value: string };

/**
 * Runs a whole-file resolver, but drops each row it rejects and tries again,
 * so one unknown tag/resident only skips that row instead of the whole file.
 */
function resolveSkippingFailedRows<Row extends { rowNumber: number }, Item>(
  rows: Row[],
  resolve: (
    rows: Row[],
  ) => { ok: true; items: Item[] } | ({ ok: false } & RowResolveFailure),
): { items: Item[]; failed: { row: Row; failure: RowResolveFailure }[] } {
  let remaining = rows;
  const failed: { row: Row; failure: RowResolveFailure }[] = [];
  while (remaining.length > 0) {
    const resolved = resolve(remaining);
    if (resolved.ok) return { items: resolved.items, failed };
    const bad = remaining.find((row) => row.rowNumber === resolved.rowNumber);
    if (!bad) {
      // Can't tell which row failed: fail them all rather than loop forever.
      for (const row of remaining) failed.push({ row, failure: resolved });
      return { items: [], failed };
    }
    failed.push({ row: bad, failure: resolved });
    remaining = remaining.filter((row) => row !== bad);
  }
  return { items: [], failed };
}

async function resolveFilesImport(
  rows: FileImportRow[],
  dict: Awaited<ReturnType<typeof getDictionary>>,
  scopedComplexId: string,
): Promise<
  | { error: string }
  | {
      items: Extract<ReturnType<typeof resolveFileImportRows>, { ok: true }>["items"];
      failures: { rowNumber: number; label: string; error: string }[];
      newTags: ReturnType<typeof planMissingFileTags>;
    }
> {
  let complexes, existing, tags, residents;
  try {
    [complexes, existing, tags, residents] = await Promise.all([
      sql`SELECT id, name FROM complexes ORDER BY name ASC`,
      sql`
        SELECT id, complex_id, external_id, title FROM file_series
        WHERE complex_id = ${scopedComplexId}
      `,
      sql`SELECT id, complex_id, name FROM file_tags WHERE complex_id = ${scopedComplexId}`,
      listResidentsForImport(),
    ]);
  } catch (error) {
    console.error("importFilesAction failed:", error);
    return { error: describeImportFailure(error, dict, dict.superAdmin.filesUploadFailed) };
  }

  const existingTags = tags.map((row) => ({
    id: row.id as string,
    complex_id: row.complex_id as string,
    name: row.name as string,
  }));
  // Created on import; the preview only resolves against them.
  const newTags = planMissingFileTags({
    rows,
    complexId: scopedComplexId,
    existing: existingTags,
  });

  const resolved = resolveSkippingFailedRows(rows, (remaining) => resolveFileImportRows({
    rows: remaining,
    complexId: scopedComplexId,
    complexes: complexes.map((row) => ({
      id: row.id as string,
      name: row.name as string,
    })),
    existing: existing.map((row) => ({
      id: row.id as string,
      complex_id: row.complex_id as string,
      external_id: (row.external_id as string | null) ?? null,
      title: (row.title as string | null) ?? null,
    })),
    tags: [...existingTags, ...newTags],
    residents: residents.filter((resident) => resident.complex_id === scopedComplexId),
  }));

  const failures = resolved.failed.map(({ row, failure }) => ({
    rowNumber: row.rowNumber,
    label: row.title,
    error:
      failure.code === "tag"
        ? t(dict.superAdmin.fileTagNotFound, { name: failure.value })
        : failure.code === "resident"
          ? t(dict.superAdmin.fileResidentNotFound, { name: failure.value })
          : t(dict.superAdmin.fileComplexMismatch, { name: failure.value }),
  }));

  // A tag only a skipped row names isn't created.
  const usedTagIds = new Set(resolved.items.flatMap((item) => item.tagIds));

  return {
    items: resolved.items,
    failures,
    newTags: newTags.filter((tag) => usedTagIds.has(tag.id)),
  };
}

/**
 * Checks the whole file once before the import starts (complexes, tags and
 * residents all resolve), so rows that won't import show up red in the
 * preview instead of after several slow batches.
 */
export async function validateFilesImportAction(
  complexId: string,
  rows: FileImportRow[],
): Promise<{
  error?: string;
  ok?: true;
  failures?: { rowNumber: number; label: string; error: string }[];
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.filesUploadEmpty };
  }
  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) return { error: dict.admin.complexNotFound };

  const resolved = await resolveFilesImport(rows, dict, scopedComplexId);
  if ("error" in resolved) return { error: resolved.error };
  return { ok: true, failures: resolved.failures };
}

export async function importFilesAction(
  complexId: string,
  rows: FileImportRow[],
): Promise<{
  error?: string;
  success?: string;
  created?: number;
  updated?: number;
  failures?: { rowNumber: number; label: string; error: string }[];
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.filesUploadEmpty };
  }
  const scopedComplexId = await resolveImportComplexId(complexId);
  if (!scopedComplexId) return { error: dict.admin.complexNotFound };

  const resolvedImport = await resolveFilesImport(rows, dict, scopedComplexId);
  if ("error" in resolvedImport) {
    return { error: resolvedImport.error };
  }
  const resolved = { items: resolvedImport.items };
  const failures = resolvedImport.failures;
  if (resolved.items.length === 0) {
    return { created: 0, updated: 0, failures };
  }

  // One transaction per batch: a single round trip to the database instead
  // of one per row, which matters a lot on a slow connection.
  const seriesQueries = resolved.items.map((item) =>
    item.action === "update"
      ? sql`
          UPDATE file_series
          SET
            external_id = ${item.externalId},
            title = ${item.title},
            tag_id = ${item.tagIds[0] ?? null},
            tag_ids = ${item.tagIds}::uuid[],
            resident_id = COALESCE(${item.residentId}, resident_id)
          WHERE id = ${item.id}
        `
      : sql`
          INSERT INTO file_series (id, complex_id, external_id, title, tag_id, tag_ids, resident_id)
          VALUES (
            ${item.id},
            ${item.complexId},
            ${item.externalId},
            ${item.title},
            ${item.tagIds[0] ?? null},
            ${item.tagIds}::uuid[],
            ${item.residentId}
          )
        `,
  );

  const queries = [
    ...resolvedImport.newTags.map(
      (tag) => sql`
        INSERT INTO file_tags (id, complex_id, name, color)
        VALUES (${tag.id}, ${tag.complex_id}, ${tag.name}, ${tag.color})
      `,
    ),
    ...seriesQueries,
  ];

  // The documents file knows "תוקף", the attachments file doesn't — so an end
  // date like "29/9/22" that step 3 stored as 2022 gets its century fixed here
  // (2222). Only the century changes; day, month and year-in-century must match.
  for (const item of resolved.items) {
    if (item.action !== "update" || !item.expirationDate) continue;
    queries.push(sql`
      UPDATE files f
      SET expiration_date = ${item.expirationDate}::date, updated_at = now()
      WHERE f.series_id = ${item.id}
        AND f.version = (SELECT max(version) FROM files WHERE series_id = ${item.id})
        AND f.expiration_date IS NOT NULL
        AND f.expiration_date <> ${item.expirationDate}::date
        AND to_char(f.expiration_date, 'MM-DD') = to_char(${item.expirationDate}::date, 'MM-DD')
        AND extract(year FROM f.expiration_date)::int % 100
          = extract(year FROM ${item.expirationDate}::date)::int % 100
    `);
  }

  // "תיאור" belongs to a version, so it goes on the current one. An empty
  // cell never clears a description someone already wrote in the app.
  for (const item of resolved.items) {
    if (item.action !== "update" || !item.description) continue;
    queries.push(sql`
      UPDATE files f
      SET description = ${item.description}, updated_at = now()
      WHERE f.series_id = ${item.id}
        AND f.version = (SELECT max(version) FROM files WHERE series_id = ${item.id})
        AND f.description IS DISTINCT FROM ${item.description}
    `);
  }

  try {
    await sql.transaction(queries);
  } catch (error) {
    console.error("importFilesAction failed:", error);
    return { error: describeImportFailure(error, dict, dict.superAdmin.filesUploadFailed) };
  }

  const created = resolved.items.filter((item) => item.action === "create").length;
  const updated = resolved.items.filter((item) => item.action === "update").length;

  revalidatePath("/profile");
  revalidatePath("/documents");

  const success =
    updated > 0
      ? t(dict.superAdmin.filesUploadSuccessDetailed, { created, updated })
      : t(dict.superAdmin.filesUploadSuccess, { create: created, update: 0 });

  return {
    success,
    created,
    updated,
    failures,
  };
}

type FileAttachmentImportContext = {
  complexId: string;
  existingSeries: { id: string; title: string; external_id: string | null }[];
  existingVersions: {
    id: string;
    series_id: string;
    version: number;
    file_external_id: string | null;
  }[];
  existingAttachments: {
    series_id: string;
    file_id: string;
    file_name: string;
    mime_type: string;
    storage_url: string;
    storage_key: string | null;
    external_id: string | null;
  }[];
  tags: { id: string; complex_id: string; name: string }[];
  residents: { id: string; complex_id: string; display_name: string }[];
  users: { id: string; complex_id: string; full_name: string }[];
};

async function loadFileAttachmentImportContext(
  complexId: string,
): Promise<{ error?: string; context?: FileAttachmentImportContext }> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }

  const parsedComplexId = z.string().uuid().safeParse(complexId);
  if (!parsedComplexId.success) {
    return { error: dict.admin.complexNotFound };
  }

  const [complex] = await sql`
    SELECT id FROM complexes WHERE id = ${parsedComplexId.data} LIMIT 1
  `;
  if (!complex) {
    return { error: dict.admin.complexNotFound };
  }

  const [existingSeries, existingVersions, existingAttachments, tags, residents, users] =
    await Promise.all([
      sql`
        SELECT id, title, external_id
        FROM file_series
        WHERE complex_id = ${parsedComplexId.data}
          AND external_id IS NOT NULL
      `,
      sql`
        SELECT f.id, f.series_id, f.version, f.external_id AS file_external_id
        FROM files f
        INNER JOIN file_series fs ON fs.id = f.series_id
        WHERE fs.complex_id = ${parsedComplexId.data}
      `,
      sql`
        SELECT
          f.series_id,
          fa.file_id,
          fa.file_name,
          fa.mime_type,
          fa.storage_url,
          fa.storage_key,
          f.external_id
        FROM file_attachments fa
        INNER JOIN files f ON f.id = fa.file_id
        INNER JOIN file_series fs ON fs.id = f.series_id
        WHERE fs.complex_id = ${parsedComplexId.data}
          AND f.external_id IS NOT NULL
        ORDER BY fa.created_at ASC
      `,
      sql`
        SELECT id, complex_id, name
        FROM file_tags
        WHERE complex_id = ${parsedComplexId.data}
      `,
      listResidentsForImport(),
      usersSql`
        SELECT DISTINCT u.id, u.full_name, ucp.complex_id
        FROM users u
        INNER JOIN user_complex_permissions ucp ON ucp.user_id = u.id
        WHERE ucp.complex_id = ${parsedComplexId.data}
      `,
    ]);

  return {
    context: {
      complexId: parsedComplexId.data,
      existingSeries: existingSeries.map((row) => ({
        id: row.id as string,
        title: row.title as string,
        external_id: (row.external_id as string | null) ?? null,
      })),
      existingVersions: existingVersions.map((row) => ({
        id: row.id as string,
        series_id: row.series_id as string,
        version: Number(row.version),
        file_external_id: (row.file_external_id as string | null) ?? null,
      })),
      existingAttachments: existingAttachments.map((row) => ({
        series_id: row.series_id as string,
        file_id: row.file_id as string,
        file_name: row.file_name as string,
        mime_type: row.mime_type as string,
        storage_url: row.storage_url as string,
        storage_key: (row.storage_key as string | null) ?? null,
        external_id: (row.external_id as string | null) ?? null,
      })),
      tags: tags.map((row) => ({
        id: row.id as string,
        complex_id: row.complex_id as string,
        name: row.name as string,
      })),
      residents,
      users: users.map((row) => ({
        id: row.id as string,
        complex_id: row.complex_id as string,
        full_name: row.full_name as string,
      })),
    },
  };
}

type FileAttachmentImportFailure = {
  rowNumber: number;
  rowNumbers?: number[];
  label: string;
  error: string;
};

function fileAttachmentFailure(
  row: FileAttachmentImportDocument,
  error: string,
): FileAttachmentImportFailure {
  return {
    rowNumber: row.rowNumber,
    rowNumbers: row.sourceRowNumbers,
    label: `${row.externalId} · v${row.version}`,
    error,
  };
}

/** Resolves the rows, skipping (and describing) each one that can't be matched. */
function resolveFileAttachmentsForImport(
  rows: FileAttachmentImportDocument[],
  context: FileAttachmentImportContext,
  dict: Dictionary,
) {
  const resolved = resolveSkippingFailedRows(rows, (remaining) =>
    resolveFileAttachmentImportRows({
      rows: remaining,
      complexId: context.complexId,
      existingSeries: context.existingSeries,
      existingVersions: context.existingVersions,
      existingAttachments: context.existingAttachments,
      tags: context.tags,
      residents: context.residents,
      users: context.users,
    }),
  );
  return {
    items: resolved.items,
    failures: resolved.failed.map(({ row, failure }) =>
      fileAttachmentFailure(
        row,
        failure.code === "user"
          ? t(dict.superAdmin.userNotFound, { name: failure.value })
          : failure.code === "series"
            ? t(dict.superAdmin.fileSeriesNotFound, { name: failure.value })
            : failure.code === "tag"
              ? t(dict.superAdmin.fileTagNotFound, { name: failure.value })
              : t(dict.superAdmin.fileResidentNotFound, { name: failure.value }),
      ),
    ),
  };
}

export async function previewFileAttachmentsImportAction(
  complexId: string,
  rows: FileAttachmentImportDocument[],
): Promise<{
  error?: string;
  items?: Array<{
    rowNumber: number;
    externalId: string;
    title: string;
    version: number;
    action: "create" | "update" | "skip";
    uploadCount: number;
    skipCount: number;
    reuseCount: number;
  }>;
  failures?: FileAttachmentImportFailure[];
}> {
  const [dict] = await Promise.all([getDictionary()]);
  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.fileAttachmentsUploadEmpty };
  }

  const loaded = await loadFileAttachmentImportContext(complexId);
  if (loaded.error || !loaded.context) {
    return { error: loaded.error };
  }

  const resolved = resolveFileAttachmentsForImport(rows, loaded.context, dict);

  return {
    failures: resolved.failures,
    items: resolved.items.map((item) => {
      const uploadCount = item.attachments.filter(
        (attachment) => !attachment.alreadyOnFile && !attachment.reuse,
      ).length;
      const skipCount = item.attachments.filter(
        (attachment) => attachment.alreadyOnFile,
      ).length;
      const reuseCount = item.attachments.filter(
        (attachment) => !attachment.alreadyOnFile && attachment.reuse,
      ).length;

      let action: "create" | "update" | "skip";
      if (item.action === "create") {
        action = "create";
      } else if (uploadCount === 0 && reuseCount === 0 && skipCount > 0) {
        action = "skip";
      } else {
        action = "update";
      }

      return {
        rowNumber: item.rowNumber,
        externalId: item.externalId,
        title: item.title,
        version: item.version,
        action,
        uploadCount,
        skipCount,
        reuseCount,
      };
    }),
  };
}

export async function importFileAttachmentsAction(
  complexId: string,
  rows: FileAttachmentImportDocument[],
): Promise<{
  error?: string;
  success?: string;
  created?: number;
  updated?: number;
  failures?: FileAttachmentImportFailure[];
}> {
  const [user, dict] = await Promise.all([requireUser(), getDictionary()]);
  if (user.role !== "super_admin") {
    return { error: dict.errors.unauthorized };
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: dict.superAdmin.fileAttachmentsUploadEmpty };
  }

  const loaded = await loadFileAttachmentImportContext(complexId);
  if (loaded.error || !loaded.context) {
    return { error: loaded.error };
  }

  const resolved = resolveFileAttachmentsForImport(rows, loaded.context, dict);
  const failures = resolved.failures;
  const rowByNumber = new Map(rows.map((row) => [row.rowNumber, row]));
  const failItem = (rowNumber: number, error: string) => {
    const row = rowByNumber.get(rowNumber);
    failures.push(
      row ? fileAttachmentFailure(row, error) : { rowNumber, label: "", error },
    );
  };

  const items = resolved.items.filter((item) => {
    const nonCloudinaryUrl = item.attachments
      .map((attachment) => attachment.storageUrl)
      .find((url) => url && !isCloudinaryStorageUrl(url));
    if (!nonCloudinaryUrl) return true;
    failItem(
      item.rowNumber,
      t(dict.superAdmin.fileAttachmentsNotCloudinary, { url: nonCloudinaryUrl }),
    );
    return false;
  });

  let created = 0;
  let updated = 0;

  // Documents go to S3. A failed upload fails the
  // whole batch; the client then retries its rows one by one to find which
  // document's file is the problem.
  const uploadTargets = new Map<
    string,
    { url: string; target: { complexId: string; ownerId: string } }
  >();
  for (const item of items) {
    for (const attachment of item.attachments) {
      if (attachment.alreadyOnFile || attachment.reuse) continue;
      if (!uploadTargets.has(attachment.storageUrl)) {
        uploadTargets.set(attachment.storageUrl, {
          url: attachment.storageUrl,
          target: { complexId: item.complexId, ownerId: item.seriesId },
        });
      }
    }
  }
  let uploadedBySource = new Map<string, S3UploadedDocument>();
  try {
    uploadedBySource = await uploadDocumentsFromUrlsToS3(
      [...uploadTargets.values()],
      { concurrency: 8 },
    );
  } catch (error) {
    console.error("importFileAttachmentsAction S3 upload failed:", error);
    if (error instanceof S3ConfigError) {
      return { error: dict.errors.s3NotConfigured };
    }
    const detail =
      error instanceof S3UploadError || error instanceof Error
        ? error.message
        : "S3 upload failed";
    const match = detail.match(/https?:\/\/\S+/i);
    return {
      error: t(dict.superAdmin.imageImportFailed, {
        url: match?.[0] ?? [...uploadTargets.keys()][0] ?? "",
      }),
    };
  }

  for (const item of items) {
    try {
      const attachmentsToUpload = item.attachments.filter(
        (attachment) => !attachment.alreadyOnFile && !attachment.reuse,
      );
      const attachmentsToReuse = item.attachments.filter(
        (attachment) => !attachment.alreadyOnFile && attachment.reuse,
      );

      const queries: ReturnType<typeof sql>[] = [];
      if (item.seriesAction === "create") {
        queries.push(sql`
          INSERT INTO file_series (id, complex_id, external_id, title, tag_id, tag_ids, resident_id)
          VALUES (${item.seriesId}, ${item.complexId}, ${item.externalId}, ${item.title}, ${item.tagIds[0] ?? null}, ${item.tagIds}::uuid[], ${item.residentId})
        `);
      } else {
        queries.push(sql`
          UPDATE file_series
          SET
            tag_id = COALESCE(${item.tagIds[0] ?? null}, tag_id),
            tag_ids = CASE
              WHEN cardinality(${item.tagIds}::uuid[]) > 0 THEN ${item.tagIds}::uuid[]
              ELSE tag_ids
            END,
            resident_id = COALESCE(${item.residentId}, resident_id)
          WHERE id = ${item.seriesId}
            AND complex_id = ${item.complexId}
        `);
      }

      if (item.action === "update") {
        queries.push(sql`
          UPDATE files
          SET
            start_date = ${item.startDate},
            -- Keep a century the documents upload already fixed (2222, not
            -- the 2022 a two-digit "29/9/22" parses to).
            expiration_date = CASE
              WHEN expiration_date IS NOT NULL
                AND ${item.expirationDate}::date IS NOT NULL
                AND to_char(expiration_date, 'MM-DD') = to_char(${item.expirationDate}::date, 'MM-DD')
                AND extract(year FROM expiration_date)::int % 100
                  = extract(year FROM ${item.expirationDate}::date)::int % 100
              THEN expiration_date
              ELSE ${item.expirationDate}::date
            END,
            created_by_user_id = COALESCE(
              ${item.createdByUserId}::uuid,
              created_by_user_id
            ),
            external_id = COALESCE(${item.fileExternalId}, external_id),
            updated_at = now()
          WHERE id = ${item.id}
            AND series_id = ${item.seriesId}
        `);
      } else {
        queries.push(sql`
          INSERT INTO files (
            id,
            series_id,
            version,
            start_date,
            expiration_date,
            created_by_user_id,
            created_at,
            external_id
          )
          SELECT
            ${item.id},
            fs.id,
            ${item.version},
            ${item.startDate},
            ${item.expirationDate},
            ${item.createdByUserId}::uuid,
            COALESCE(${item.createdAt}::timestamptz, now()),
            ${item.fileExternalId}
          FROM file_series fs
          WHERE fs.id = ${item.seriesId}
            AND fs.complex_id = ${item.complexId}
        `);
      }

      await sql.transaction(queries);

      if (item.action === "update") updated += 1;
      else created += 1;

      const copiedAttachments = [
        ...attachmentsToReuse.flatMap((attachment) => {
          if (!attachment.reuse || isVisittStorageUrl(attachment.reuse.storage_url)) {
            return [];
          }
          return [
            {
              file_name: attachment.reuse.file_name,
              mime_type: attachment.reuse.mime_type,
              storage_url: attachment.reuse.storage_url,
              storage_key: attachment.reuse.storage_key,
              external_id: attachment.externalId,
            },
          ];
        }),
        ...attachmentsToUpload.flatMap((source) => {
          const file = uploadedBySource.get(source.storageUrl);
          if (!file) return [];
          return [
            {
              // The downloaded file's real type wins over the export's guess
              // (exports only see ".jpg" previews, even for PDFs).
              file_name: fileNameForMime(
                source.fileName || file.file_name,
                file.mime_type || source.mimeType,
              ),
              mime_type: file.mime_type || source.mimeType,
              storage_url: file.storage_url,
              storage_key: file.storage_key as string | null,
              external_id:
                source.externalId ??
                cloudinaryPublicIdFromSource(
                  source.storageUrl,
                  source.fileName ?? file.file_name,
                ),
            },
          ];
        }),
      ];

      if (copiedAttachments.length > 0) {
        const fileNames = copiedAttachments.map((file) => file.file_name);
        const mimeTypes = copiedAttachments.map((file) => file.mime_type);
        const storageUrls = copiedAttachments.map((file) => file.storage_url);
        const storageKeys = copiedAttachments.map((file) => file.storage_key);
        await sql`
          INSERT INTO file_attachments (
            file_id, file_name, mime_type, storage_url, storage_key
          )
          SELECT ${item.id}, x.file_name, x.mime_type, x.storage_url, x.storage_key
          FROM unnest(
            ${fileNames}::text[],
            ${mimeTypes}::text[],
            ${storageUrls}::text[],
            ${storageKeys}::text[]
          ) AS x(file_name, mime_type, storage_url, storage_key)
          WHERE NOT EXISTS (
            SELECT 1
            FROM file_attachments fa
            WHERE fa.file_id = ${item.id}
              AND (
                fa.file_name = x.file_name
                OR fa.storage_url = x.storage_url
              )
          )
        `;
      }
    } catch (error) {
      // One document's write failing must not stop the rest of the batch.
      console.error("importFileAttachmentsAction failed:", error);
      failItem(
        item.rowNumber,
        describeImportFailure(error, dict, dict.superAdmin.fileAttachmentsUploadFailed),
      );
    }
  }

  revalidatePath("/profile");
  revalidatePath("/documents");

  const success =
    updated > 0
      ? t(dict.superAdmin.fileAttachmentsUploadSuccessDetailed, {
          created,
          updated,
        })
      : t(dict.superAdmin.fileAttachmentsUploadSuccess, {
          create: created,
          update: 0,
        });

  return {
    success,
    created,
    updated,
    failures,
  };
}
