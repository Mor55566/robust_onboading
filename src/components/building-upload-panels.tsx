"use client";

import { useEffect, useState } from "react";
import { importEquipmentAction } from "@/app/actions/admin-shared";
import {
  getBuildingsForComplexAction,
  importBuildingsAction,
  type BuildingWithUploadCounts,
} from "@/app/actions/buildings";
import {
  importAreasForSuperAdminAction,
  importFloorsAction,
  previewAreasForSuperAdminAction,
} from "@/app/actions/super-admin";
import { useComplexContext } from "@/components/complex-context";
import { CreateBuildingModal } from "@/components/create-building-modal";
import {
  DataUploadModal,
  type ImportPreviewRow,
} from "@/components/data-upload-modal";
import { DevtoolsScriptGuideModal } from "@/components/devtools-script-guide-modal";
import {
  BuildingUploadStatusTable,
  UploadCard,
  UploadMessage,
} from "@/components/upload-card";
import type { Dictionary } from "@/i18n/dictionaries/en";
import { t } from "@/i18n/t";
import { BUILDING_EXPORT_SCRIPT } from "@/lib/building-export-script";
import {
  buildBuildingsCsvTemplate,
  buildBuildingsExcelTemplate,
  parseBuildingsImportContent,
  planBuildingsImport,
  type BuildingImportRow,
} from "@/lib/building-import";
import {
  formatGuardBlockError,
  GUARD_NOT_READY_MESSAGE,
} from "@/lib/complex-guard";
import {
  buildAreasCsvTemplate,
  buildAreasExcelTemplate,
  parseAreasImportContent,
  type AreaImportRow,
} from "@/lib/area-import";
import {
  buildEquipmentCsvTemplate,
  buildEquipmentExcelTemplate,
  buildFloorsCsvTemplate,
  buildFloorsExcelTemplate,
  parseEquipmentImportContent,
  parseFloorsImportContent,
  type EquipmentImportRow,
  type FloorImportRow,
} from "@/lib/data-import";

export function BuildingUploadPanels({ dict }: { dict: Dictionary }) {
  const {
    complexId,
    checkBuildingNames,
    guardDirectoryReady,
    refreshGuardDirectory,
    refreshUploadStatus,
  } = useComplexContext();
  const [buildingsUploadOpen, setBuildingsUploadOpen] = useState(false);
  const [buildingsGuideOpen, setBuildingsGuideOpen] = useState(false);
  const [floorsUploadOpen, setFloorsUploadOpen] = useState(false);
  const [areasUploadOpen, setAreasUploadOpen] = useState(false);
  const [equipmentUploadOpen, setEquipmentUploadOpen] = useState(false);
  const [createBuildingOpen, setCreateBuildingOpen] = useState(false);
  const [message, setMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);
  const [buildings, setBuildings] = useState<BuildingWithUploadCounts[]>([]);
  const [floorsBuildingId, setFloorsBuildingId] = useState("");
  // "" = take the building from the file's building column.
  const [areasBuildingId, setAreasBuildingId] = useState("");
  const [equipmentBuildingId, setEquipmentBuildingId] = useState("");
  const floorsAllDone =
    buildings.length > 0 && buildings.every((building) => building.floorCount > 0);
  const areasAllDone =
    buildings.length > 0 && buildings.every((building) => building.areaCount > 0);
  const equipmentAllDone =
    buildings.length > 0 && buildings.every((building) => building.equipmentCount > 0);

  useEffect(() => {
    setFloorsBuildingId("");
    setAreasBuildingId("");
    setEquipmentBuildingId("");
    if (!complexId) {
      setBuildings([]);
      return;
    }
    let cancelled = false;
    void getBuildingsForComplexAction(complexId).then((result) => {
      if (!cancelled) setBuildings(result);
    });
    return () => {
      cancelled = true;
    };
  }, [complexId]);

  async function refreshBuildings() {
    if (!complexId) return;
    const result = await getBuildingsForComplexAction(complexId);
    setBuildings(result);
  }

  function previewBuildingRows(rows: BuildingImportRow[]): ImportPreviewRow[] {
    return planBuildingsImport(
      rows,
      buildings.map((building) => building.name),
    ).map(({ row, isNew }) => ({
      key: `building-${row.rowNumber}`,
      label: row.name,
      detail: row.address || undefined,
      action: isNew ? ("create" as const) : ("skip" as const),
      warnings: isNew ? checkBuildingNames([row.name]) : undefined,
    }));
  }

  async function handleBuildingsImport(rows: BuildingImportRow[]) {
    setMessage(null);
    const result = await importBuildingsAction(complexId, rows);
    if (result.error) return { error: result.error };
    setMessage({
      type: "success",
      text: t(dict.superAdmin.buildingsUploadSuccess, {
        created: result.created ?? 0,
        skipped: result.skipped ?? 0,
      }),
    });
    void refreshGuardDirectory();
    void refreshUploadStatus();
    void refreshBuildings();
  }

  function previewFloorRows(rows: FloorImportRow[]): ImportPreviewRow[] {
    return rows.map((row, index) => ({
      key: `floor-${index}`,
      label: row.name,
      detail: `${dict.superAdmin.floorLevel} ${row.number}${
        row.externalId
          ? ` · ${dict.superAdmin.floorExternalId}: ${row.externalId}`
          : ""
      }`,
      action: "create" as const,
    }));
  }

  async function handleFloorsImport(
    rows: FloorImportRow[],
    reportProgress: (percent: number) => void,
  ) {
    setMessage(null);
    if (!floorsBuildingId) return { error: dict.superAdmin.floorsUploadBuildingRequired };
    if (!guardDirectoryReady) return { error: GUARD_NOT_READY_MESSAGE };
    reportProgress(10);
    const result = await importFloorsAction(complexId, rows, floorsBuildingId);
    if (result.error) return { error: result.error };
    reportProgress(100);
    setMessage({
      type: "success",
      text: t(dict.superAdmin.floorsUploadSuccess, {
        created: result.created ?? 0,
        updated: result.updated ?? 0,
      }),
    });
    void refreshUploadStatus();
    void refreshBuildings();
  }

  async function previewAreaRows(rows: AreaImportRow[]) {
    if (!guardDirectoryReady) return { error: GUARD_NOT_READY_MESSAGE };
    if (!areasBuildingId) {
      const issues = checkBuildingNames(rows.map((row) => row.building || row.location));
      if (issues.length > 0) return { error: formatGuardBlockError(issues) };
    }
    const result = await previewAreasForSuperAdminAction(
      complexId,
      rows,
      areasBuildingId || null,
    );
    if (result.error || !result.rows) {
      return { error: result.error ?? dict.superAdmin.areasUploadInvalid };
    }
    return result.rows;
  }

  async function handleAreasImport(
    rows: AreaImportRow[],
    reportProgress: (percent: number) => void,
  ) {
    setMessage(null);
    if (!guardDirectoryReady) return { error: GUARD_NOT_READY_MESSAGE };
    if (!areasBuildingId) {
      const issues = checkBuildingNames(rows.map((row) => row.building || row.location));
      if (issues.length > 0) return { error: formatGuardBlockError(issues) };
    }
    reportProgress(10);
    const result = await importAreasForSuperAdminAction(
      complexId,
      rows,
      areasBuildingId || null,
    );
    if (result.error) return { error: result.error };
    reportProgress(100);
    setMessage({
      type: "success",
      text: t(dict.superAdmin.areasUploadSuccess, {
        created: result.created ?? 0,
        updated: result.updated ?? 0,
      }),
    });
    void refreshUploadStatus();
    void refreshBuildings();
  }

  // A picked building wins over the file: drop the building column so every
  // row falls back to it.
  function equipmentRowsForImport(rows: EquipmentImportRow[]) {
    if (!equipmentBuildingId) return rows;
    return rows.map((row) => ({ ...row, building: undefined }));
  }

  async function previewEquipmentRows(
    rows: EquipmentImportRow[],
  ): Promise<ImportPreviewRow[] | { error: string }> {
    if (!guardDirectoryReady) return { error: GUARD_NOT_READY_MESSAGE };
    if (!equipmentBuildingId) {
      const issues = checkBuildingNames(rows.map((row) => row.building));
      if (issues.length > 0) return { error: formatGuardBlockError(issues) };
    }
    const result = await importEquipmentAction(
      equipmentBuildingId || null,
      equipmentRowsForImport(rows),
      { externalIdOnly: true, complexId, previewOnly: true },
    );
    if (result.error || !result.preview) {
      return { error: result.error ?? dict.superAdmin.equipmentUploadInvalid };
    }
    return result.preview;
  }

  async function handleEquipmentImport(
    rows: EquipmentImportRow[],
    reportProgress: (percent: number) => void,
  ) {
    setMessage(null);
    if (!guardDirectoryReady) return { error: GUARD_NOT_READY_MESSAGE };
    if (!equipmentBuildingId) {
      const issues = checkBuildingNames(rows.map((row) => row.building));
      if (issues.length > 0) return { error: formatGuardBlockError(issues) };
    }
    reportProgress(10);
    const result = await importEquipmentAction(
      equipmentBuildingId || null,
      equipmentRowsForImport(rows),
      { externalIdOnly: true, complexId },
    );
    if (result.error) return { error: result.error };
    reportProgress(100);
    setMessage({
      type: "success",
      text: t(dict.superAdmin.equipmentUploadSuccess, {
        created: result.created ?? 0,
        updated: result.updated ?? 0,
      }),
    });
    void refreshUploadStatus();
    void refreshBuildings();
  }

  return (
    <div className="space-y-4">
      <UploadMessage message={message} />

      <section className="surface-card space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h2 className="text-base font-semibold">{dict.admin.buildingsInComplex}</h2>
            <button
              type="button"
              className="text-sm font-medium text-[var(--brand-strong)] hover:text-[var(--brand-hover)] hover:underline"
              onClick={() => setBuildingsGuideOpen(true)}
            >
              {dict.superAdmin.buildingsImportGuideButton}
            </button>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={!complexId}
              onClick={() => setCreateBuildingOpen(true)}
            >
              {dict.admin.buildingAdd}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!complexId}
              onClick={() => setBuildingsUploadOpen(true)}
            >
              {dict.admin.uploadData}
            </button>
          </div>
        </div>
      </section>

      <UploadCard
        title={dict.superAdmin.floorsUploadTitle}
        subtitle={dict.superAdmin.floorsUploadSubtitle}
        buttonLabel={dict.superAdmin.floorsUploadButton}
        onOpen={() => setFloorsUploadOpen(true)}
        disabled={!complexId}
        done={complexId ? floorsAllDone : undefined}
      >
        {complexId ? (
          <BuildingUploadStatusTable
            rows={buildings.map((building) => ({
              id: building.id,
              name: building.name,
              count: building.floorCount,
            }))}
          />
        ) : null}
      </UploadCard>
      <UploadCard
        title={dict.superAdmin.areasUploadTitle}
        subtitle={dict.superAdmin.areasUploadSubtitle}
        buttonLabel={dict.superAdmin.areasUploadButton}
        onOpen={() => setAreasUploadOpen(true)}
        disabled={!complexId}
        done={complexId ? areasAllDone : undefined}
      >
        {complexId ? (
          <BuildingUploadStatusTable
            rows={buildings.map((building) => ({
              id: building.id,
              name: building.name,
              count: building.areaCount,
            }))}
          />
        ) : null}
      </UploadCard>
      <UploadCard
        title={dict.superAdmin.equipmentUploadTitle}
        subtitle={dict.superAdmin.equipmentUploadSubtitle}
        buttonLabel={dict.superAdmin.equipmentUploadButton}
        onOpen={() => setEquipmentUploadOpen(true)}
        disabled={!complexId}
        done={complexId ? equipmentAllDone : undefined}
      >
        {complexId ? (
          <BuildingUploadStatusTable
            rows={buildings.map((building) => ({
              id: building.id,
              name: building.name,
              count: building.equipmentCount,
            }))}
          />
        ) : null}
      </UploadCard>

      <DataUploadModal
        open={floorsUploadOpen}
        dict={dict}
        copy={{
          title: dict.superAdmin.floorsUploadTitle,
          subtitle: dict.superAdmin.floorsUploadSubtitle,
          empty: dict.superAdmin.floorsUploadEmpty,
          invalid: dict.superAdmin.floorsUploadInvalid,
          invalidRow: dict.superAdmin.floorsUploadInvalidRow,
        }}
        csvFilename="floors-template.csv"
        excelFilename="floors-template.xls"
        buildCsv={buildFloorsCsvTemplate}
        buildExcel={buildFloorsExcelTemplate}
        parse={parseFloorsImportContent}
        preview={previewFloorRows}
        canImport={!!floorsBuildingId}
        extraFields={
          <div className="space-y-2">
            <label htmlFor="floors-upload-building" className="field-label">
              {dict.superAdmin.floorsUploadBuildingLabel}
            </label>
            <select
              id="floors-upload-building"
              value={floorsBuildingId}
              onChange={(event) => setFloorsBuildingId(event.target.value)}
            >
              <option value="">
                {dict.superAdmin.floorsUploadBuildingPlaceholder}
              </option>
              {buildings.map((building) => (
                <option key={building.id} value={building.id}>
                  {building.name}
                </option>
              ))}
            </select>
          </div>
        }
        onClose={() => setFloorsUploadOpen(false)}
        onImport={handleFloorsImport}
      />
      <DataUploadModal
        open={areasUploadOpen}
        dict={dict}
        copy={{
          title: dict.superAdmin.areasUploadTitle,
          subtitle: dict.superAdmin.areasUploadSubtitle,
          empty: dict.superAdmin.areasUploadEmpty,
          invalid: dict.superAdmin.areasUploadInvalid,
          invalidRow: dict.superAdmin.areasUploadInvalidRow,
        }}
        csvFilename="areas-template.csv"
        excelFilename="areas-template.xls"
        parse={(content, fileName) => {
          const result = parseAreasImportContent(content, fileName);
          if ("error" in result) {
            return {
              error:
                result.error.code === "empty"
                  ? ("empty" as const)
                  : result.error.code === "invalid"
                    ? ("invalid" as const)
                    : ("invalidRow" as const),
              message: result.error.message,
            };
          }
          return result;
        }}
        buildCsv={buildAreasCsvTemplate}
        buildExcel={buildAreasExcelTemplate}
        previewAsync={previewAreaRows}
        previewKey={areasBuildingId}
        hideSkippedRows
        extraFields={
          <BuildingPicker
            id="areas-upload-building"
            dict={dict}
            buildings={buildings}
            value={areasBuildingId}
            onChange={setAreasBuildingId}
          />
        }
        onClose={() => setAreasUploadOpen(false)}
        onImport={handleAreasImport}
      />
      <DataUploadModal
        open={equipmentUploadOpen}
        dict={dict}
        copy={{
          title: dict.superAdmin.equipmentUploadTitle,
          subtitle: dict.superAdmin.equipmentUploadSubtitle,
          empty: dict.superAdmin.equipmentUploadEmpty,
          invalid: dict.superAdmin.equipmentUploadInvalid,
          invalidRow: dict.superAdmin.equipmentUploadInvalidRow,
        }}
        csvFilename="equipment-template.csv"
        excelFilename="equipment-template.xls"
        buildCsv={buildEquipmentCsvTemplate}
        buildExcel={buildEquipmentExcelTemplate}
        parse={parseEquipmentImportContent}
        previewAsync={previewEquipmentRows}
        previewKey={equipmentBuildingId}
        hideSkippedRows
        extraFields={
          <BuildingPicker
            id="equipment-upload-building"
            dict={dict}
            buildings={buildings}
            value={equipmentBuildingId}
            onChange={setEquipmentBuildingId}
          />
        }
        onClose={() => setEquipmentUploadOpen(false)}
        onImport={handleEquipmentImport}
      />
      <CreateBuildingModal
        open={createBuildingOpen}
        complexId={complexId}
        dict={dict}
        onClose={() => setCreateBuildingOpen(false)}
        onCreated={(building) => {
          setCreateBuildingOpen(false);
          setMessage({
            type: "success",
            text: `${dict.admin.buildingCreated}: ${building.name}`,
          });
          void refreshGuardDirectory();
          void refreshBuildings();
        }}
      />
      <DataUploadModal
        open={buildingsUploadOpen}
        dict={dict}
        copy={{
          title: dict.superAdmin.buildingsUploadTitle,
          subtitle: dict.superAdmin.buildingsUploadSubtitle,
          empty: dict.superAdmin.buildingsUploadEmpty,
          invalid: dict.superAdmin.buildingsUploadInvalid,
          invalidRow: dict.superAdmin.buildingsUploadInvalidRow,
        }}
        csvFilename="buildings-template.csv"
        excelFilename="buildings-template.xls"
        buildCsv={buildBuildingsCsvTemplate}
        buildExcel={buildBuildingsExcelTemplate}
        parse={parseBuildingsImportContent}
        preview={previewBuildingRows}
        onClose={() => setBuildingsUploadOpen(false)}
        onImport={handleBuildingsImport}
      />
      <DevtoolsScriptGuideModal
        open={buildingsGuideOpen}
        dict={dict}
        script={BUILDING_EXPORT_SCRIPT}
        copy={{
          title: dict.superAdmin.buildingsImportGuideTitle,
          intro: dict.superAdmin.buildingsImportGuideIntro,
          step1Title: dict.superAdmin.buildingsImportGuideStep1Title,
          step1Body: dict.superAdmin.buildingsImportGuideStep1Body,
          step4Title: dict.superAdmin.buildingsImportGuideStep4Title,
          step4Body: dict.superAdmin.buildingsImportGuideStep4Body,
          scriptNote: dict.superAdmin.buildingsImportGuideScriptNote,
        }}
        onClose={() => setBuildingsGuideOpen(false)}
      />
    </div>
  );
}

/** Building override for uploads; "" means take the building from the file. */
function BuildingPicker({
  id,
  dict,
  buildings,
  value,
  onChange,
}: {
  id: string;
  dict: Dictionary;
  buildings: BuildingWithUploadCounts[];
  value: string;
  onChange: (buildingId: string) => void;
}) {
  return (
    <div className="space-y-2">
      <label htmlFor={id} className="field-label">
        {dict.superAdmin.uploadBuildingLabel}
      </label>
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{dict.superAdmin.uploadBuildingFromFile}</option>
        {buildings.map((building) => (
          <option key={building.id} value={building.id}>
            {building.name}
          </option>
        ))}
      </select>
    </div>
  );
}
