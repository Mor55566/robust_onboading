import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyNextRunToSchedule,
  buildMissionsCsvTemplate,
  collapseLocationChecklistItems,
  compactMissionRowForTransport,
  expandMissionRowsFromTransport,
  groupMissionChecklistItems,
  MISSING_LOCATION_ORDER_PREFIX,
  fallbackNextRun,
  type ParsedMissionSchedule,
  UNKNOWN_FREQUENCY_PREFIX,
  missionChecklistSlots,
  parseMissionFrequency,
  parseMissionImportDate,
  parseMissionNextRun,
  parseMissionsImportContent,
  resolveMissionImportRows,
  tryParseMissionFrequency,
} from "./mission-import";

describe("scheduled missions CSV import", () => {
  it("carries holiday booleans from exporter rows through database resolution", () => {
    for (const [value, expected] of [
      ["yes", true], ["true", true], [" YES ", true], ["1", true],
      ["no", false], ["false", false], ["0", false], ["", false],
    ] as const) {
      const parsed = parseMissionsImportContent(
        `source_index,assignment_name,frequency,skip_on_holidays,checklist_name\n1,בדיקה,יומית,${value},ראשונה\n1,בדיקה,יומית,${value},שנייה`,
        "export.csv",
      );
      assert.ok(!("error" in parsed), JSON.stringify(parsed));
      assert.equal(parsed.rows.length, 1);
      assert.equal(parsed.rows[0]?.skipHolidays, expected);
      assert.equal(parsed.rows[0]?.checklistItems.length, 2);
      const resolved = resolveMissionImportRows({
        rows: parsed.rows,
        buildings: [], floorsByBuilding: new Map(), areasByBuilding: new Map(),
        users: [], categories: [], fallbackOpenedByUserId: "fallback",
      });
      assert.ok(resolved.ok);
      assert.equal(resolved.rows[0]?.skipHolidays, expected);
    }
  });

  it("groups by source_index without storing it as the external id", () => {
    const parsed = parseMissionsImportContent(
      "source_index,assignment_name,checklist_name\n1,בדיקה,ראשונה\n1,בדיקה,שנייה\n2,אחרת,בדוק",
      "export.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.equal(parsed.rows.length, 2);
    assert.equal(parsed.rows[0]?.externalId, "");
    assert.equal(parsed.rows[0]?.checklistItems.length, 2);
  });

  it("skips one-time (חד פעמית) missions instead of rejecting the file", () => {
    const parsed = parseMissionsImportContent(
      "source_index,assignment_name,frequency,checklist_name\n1,קליטת עובד,חד פעמית,תג\n1,קליטת עובד,חד פעמית,מחשב\n2,ניקיון,חודשית,בדוק",
      "export.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0]?.title, "ניקיון");
  });

  it("defaults missing holiday columns to false", () => {
    const parsed = parseMissionsImportContent(
      "source_index,assignment_name\n1,בדיקה", "legacy.csv",
    );
    assert.ok(!("error" in parsed));
    assert.equal(parsed.rows[0]?.skipHolidays, false);
  });

  it("rejects invalid or conflicting holiday values", () => {
    for (const rows of ["1,בדיקה,maybe", "1,בדיקה,yes\n1,בדיקה,no"]) {
      const parsed = parseMissionsImportContent(
        `source_index,assignment_name,skip_on_holidays\n${rows}`, "invalid.csv",
      );
      assert.ok("error" in parsed);
      assert.equal(parsed.error, "invalidRow");
    }
  });

  it("carries paused state from exporter rows through database resolution", () => {
    for (const [value, expected] of [
      ["yes", true], [" YES ", true], ["true", true], ["1", true],
      ["no", false], ["false", false], ["0", false], ["", false],
    ] as const) {
      const parsed = parseMissionsImportContent(
        `source_index,assignment_name,is_paused,checklist_name\n1,בדיקה,${value},ראשונה\n1,בדיקה,${value},שנייה`,
        "export.csv",
      );
      assert.ok(!("error" in parsed), JSON.stringify(parsed));
      assert.equal(parsed.rows[0]?.isPaused, expected);
      const resolved = resolveMissionImportRows({
        rows: parsed.rows,
        buildings: [], floorsByBuilding: new Map(), areasByBuilding: new Map(),
        users: [], categories: [], fallbackOpenedByUserId: "fallback",
      });
      assert.ok(resolved.ok);
      assert.equal(resolved.rows[0]?.isPaused, expected);
    }
  });

  it("leaves paused state unknown when the column is missing", () => {
    const parsed = parseMissionsImportContent(
      "source_index,assignment_name\n1,בדיקה", "legacy.csv",
    );
    assert.ok(!("error" in parsed));
    assert.equal(parsed.rows[0]?.isPaused, null);
  });

  it("rejects invalid or conflicting paused values", () => {
    for (const rows of ["1,בדיקה,maybe", "1,בדיקה,yes\n1,בדיקה,no"]) {
      const parsed = parseMissionsImportContent(
        `source_index,assignment_name,is_paused\n${rows}`, "invalid.csv",
      );
      assert.ok("error" in parsed);
      assert.equal(parsed.error, "invalidRow");
    }
  });

  it("round-trips the generated template", () => {
    const parsed = parseMissionsImportContent(
      buildMissionsCsvTemplate(),
      "scheduled-missions-template.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.equal(parsed.rows.length, 2);
    assert.equal(parsed.rows[0]?.externalId, "Afy8iZwboyHnC5HjM");
    assert.equal(parsed.rows[0]?.title, "בדיקה של משאבת מתזים חשמלית");
  });

  it("parses Visitt export headers", () => {
    const csv = [
      '#,"מזהה","שם","תדירות","בניינים","כתובות בניין","קטגוריה","משתמש משויך","ריצה הבאה","תאריך התחלה","GPS","תיאור","בדיקות","מיקומים","שעות עבודה משוערות","תאריך יצירה","נוצר ע\"י"',
      '1,"ext-1","בדיקה שבועית","שבועית","שטח משותף","","אחזקה מונעת","סרגיי גורינוב","","4/2/23","ללא","","item one;item two","מינוס 1 / משותף","","4/11/23, 9:08 AM","אורה סרטורי"',
    ].join("\n");
    const parsed = parseMissionsImportContent(csv, "missions.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0]?.externalId, "ext-1");
    assert.deepEqual(parsed.rows[0]?.locations, ["מינוס 1 / משותף"]);
    assert.deepEqual(parsed.rows[0]?.assignees, ["סרגיי גורינוב"]);
    assert.equal(parsed.rows[0]?.createdAt, "2023-04-11T09:08:00+03:00");
  });

  it("rejects a multi-location export without location_order (the exporter missed the סדר step)", () => {
    const csv = [
      "source_index,assignment_name,assignees,location,checklist_title,checklist_order,checklist_name,field_type,next_run",
      '1,"בדיקת כיבוי אש","סמיון קיפניס","בניין A / קומה 36 / עמדה 1A","בניין A / קומה 36 / עמדה 1A",1,"בדוק את העמדה",multi_select,2026-11-15',
      '1,"בדיקת כיבוי אש","סמיון קיפניס","בניין A / קומה 36 / עמדה 2A","בניין A / קומה 36 / עמדה 2A",1,"בדוק את העמדה",multi_select,2026-11-15',
      '2,"בדיקה אחת","סמיון קיפניס","בניין A / קומה 1","בניין A / קומה 1",1,"בדוק",checkbox,2026-11-15',
      '3,"סיור","סמיון קיפניס","בניין A / קומה 1;בניין A / קומה 2","בדיקות",1,"בדוק",checkbox,2026-11-15',
    ].join("\n");

    const parsed = parseMissionsImportContent(csv, "unordered.csv");
    assert.ok("error" in parsed);
    assert.equal(parsed.message, `${MISSING_LOCATION_ORDER_PREFIX}בדיקת כיבוי אש | סיור`);
  });

  it("accepts a partly ordered export only when every location row has an order", () => {
    const csv = [
      "source_index,assignment_name,location,location_order,checklist_title,checklist_order,checklist_name,next_run",
      '1,"בדיקה","בניין A / קומה 1",1,"בניין A / קומה 1",1,"בדוק",2026-11-15',
      '1,"בדיקה","בניין A / קומה 2",,"בניין A / קומה 2",1,"בדוק",2026-11-15',
    ].join("\n");
    const parsed = parseMissionsImportContent(csv, "partial.csv");
    assert.ok("error" in parsed);
    assert.equal(parsed.message, `${MISSING_LOCATION_ORDER_PREFIX}בדיקה`);
  });

  it("preserves separate location checklists when their questions differ", () => {
    const csv = [
      "source_index,assignment_name,building,location,location_order,checklist_title,checklist_order,checklist_name,field_type,next_run",
      '1,"בדיקת אל פסק","בניין A","בניין A / קומה 36",1,"בניין A / קומה 36",1,"בדוק לוח 1",checkbox,2026-11-15',
      '1,"בדיקת אל פסק","בניין A","בניין A / קומה 35",2,"בניין A / קומה 35",1,"בדוק ארון תקשורת",checkbox,2026-11-15',
    ].join("\n");

    const parsed = parseMissionsImportContent(csv, "multiple-checklists.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    const groups = groupMissionChecklistItems(parsed.rows[0]!.checklistItems);
    assert.equal(groups.length, 2);
    assert.deepEqual(groups.map((group) => group.locations), [
      ["בניין A / קומה 36"],
      ["בניין A / קומה 35"],
    ]);
  });

  it("parses assigned_users, trims comma-separated names, and merges names across checklist rows", () => {
    const csv = [
      "source_index,assignment_name,assigned_users,checklist_name",
      '1,"בדיקה","  סמיון קיפניס , סרגיי גורינוב  ","בדיקה ראשונה"',
      '1,"בדיקה","סרגיי גורינוב, אורה סרטורי","בדיקה שנייה"',
    ].join("\n");

    const parsed = parseMissionsImportContent(csv, "assigned-users.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.deepEqual(parsed.rows[0]?.assignees, [
      "סמיון קיפניס",
      "סרגיי גורינוב",
      "אורה סרטורי",
    ]);
  });

  it("keeps assignees empty when assigned_users is absent", () => {
    const parsed = parseMissionsImportContent(
      "source_index,assignment_name,checklist_name\n1,בדיקה,בדוק",
      "without-assigned-users.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.deepEqual(parsed.rows[0]?.assignees, []);
  });

  it("matches assignees by normalized name, ignores unknown names, and deduplicates user ids", () => {
    const parsed = parseMissionsImportContent(
      [
        "source_index,assignment_name,assigned_users,building",
        '1,"בדיקה"," סמיון   קיפניס, לא קיים,סמיון קיפניס","בניין A"',
      ].join("\n"),
      "resolve-assigned-users.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));

    const resolved = resolveMissionImportRows({
      rows: parsed.rows,
      buildings: [{ id: "building-a", name: "בניין A" }],
      floorsByBuilding: new Map(),
      areasByBuilding: new Map(),
      users: [
        { id: "user-1", full_name: "סמיון קיפניס", building_id: "building-a" },
      ],
      categories: [],
      fallbackOpenedByUserId: "fallback-user",
    });
    assert.equal(resolved.ok, true);
    if (!resolved.ok) return;
    assert.deepEqual(resolved.rows[0]?.assigneeIds, ["user-1"]);
  });

  it("does not collapse intentional checklist groups that are not location titles", () => {
    const items = collapseLocationChecklistItems(
      [
        {
          checklistTitle: "ציוד",
          sortOrder: 0,
          label: "בדוק ציוד",
          itemType: "checklist",
          fieldTypeOriginal: "צ׳ק",
          isRequired: false,
          numberUnit: null,
          numberRule: null,
          numberMin: null,
          numberMax: null,
          options: [],
        },
      ],
      ["בניין A / קומה 1"],
    );
    assert.equal(items[0]?.checklistTitle, "ציוד");
  });

  it("keeps one checklist per location in Visitt's location order", () => {
    // Identical questions on every location would normally collapse into one
    // checklist; with location_order they must stay separate and ordered.
    const parsed = parseMissionsImportContent(
      [
        "source_index,assignment_name,location,location_order,checklist_title,checklist_order,checklist_name,field_type,next_run",
        '1,"סיור","בניין A / קומה 2",3,"בניין A / קומה 2",1,"בדוק",checkbox,2026-11-15',
        '1,"סיור","בניין A / קומה 3",1,"בניין A / קומה 3",1,"בדוק",checkbox,2026-11-15',
        '1,"סיור","בניין A / קומה 1",2,"בניין A / קומה 1",1,"בדוק",checkbox,2026-11-15',
      ].join("\n"),
      "ordered.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));

    const groups = groupMissionChecklistItems(parsed.rows[0]!.checklistItems);
    assert.deepEqual(
      groups.map((group) => group.title),
      ["בניין A / קומה 3", "בניין A / קומה 1", "בניין A / קומה 2"],
    );
  });

  it("parses conditional fields from the exporter's condition columns", () => {
    const parsed = parseMissionsImportContent(
      [
        "source_index,assignment_name,checklist_title,checklist_order,checklist_name,field_type,options,is_conditional,condition_parent_order,condition_parent_name,condition_option,next_run",
        '1,"סיור","גג",1,"עובד",multi_select,"[""כן"",""לא""]",no,,,,2026-11-15',
        '1,"סיור","גג",2,"טמפרטורה",number,,yes,1,"עובד","כן",2026-11-15',
        '1,"סיור","גג",3,"רעש",multi_select,"[""כן"",""לא""]",yes,,,"כן",2026-11-15',
      ].join("\n"),
      "conditions.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));

    const items = parsed.rows[0]!.checklistItems;
    assert.equal(items[0]?.showIfSortOrder, null);
    assert.deepEqual(items[0]?.showIfValues, []);
    assert.equal(items[1]?.showIfSortOrder, 0);
    assert.deepEqual(items[1]?.showIfValues, ["כן"]);
    // No resolved parent: the field is imported as always shown.
    assert.equal(items[2]?.showIfSortOrder, null);
    assert.deepEqual(items[2]?.showIfValues, []);
  });

  it("leaves fields unconditional when the file has no condition columns", () => {
    const parsed = parseMissionsImportContent(
      [
        "source_index,assignment_name,checklist_order,checklist_name,field_type",
        '1,"סיור",1,"בדוק",checkbox',
      ].join("\n"),
      "legacy.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.equal(parsed.rows[0]!.checklistItems[0]?.showIfSortOrder, null);
  });

  it("keeps a comma inside an ordered row's location name", () => {
    const location = "קומה 36 / גלריה 1/ מפוח R1A / יניקה משרותים קומות 26-34 , קומות 10 עד מינוס 4";
    const parsed = parseMissionsImportContent(
      [
        "source_index,assignment_name,location,location_order,checklist_title,checklist_name,next_run",
        `1,"סיור","${location}",1,"${location}","בדוק",2026-11-15`,
      ].join("\n"),
      "comma.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.deepEqual(parsed.rows[0]?.locations, [location]);
    assert.deepEqual(parsed.rows[0]?.checklistItems[0]?.locations, [location]);
  });

  it("resolves and retains every imported mission location", () => {
    const parsed = parseMissionsImportContent(
      [
        "source_index,assignment_name,building,location,location_order,checklist_title,checklist_order,checklist_name,field_type,next_run",
        '1,"בדיקה","בניין A","בניין A / קומה 1",1,"בדיקות",1,"בדוק",checkbox,2026-11-15',
        '1,"בדיקה","בניין A","בניין A / קומה 2",2,"בדיקות",1,"בדוק",checkbox,2026-11-15',
      ].join("\n"),
      "locations.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));

    const resolved = resolveMissionImportRows({
      rows: parsed.rows,
      buildings: [{ id: "building-a", name: "בניין A" }],
      floorsByBuilding: new Map([
        [
          "building-a",
          [
            { id: "floor-1", name: "קומה 1", number: 1 },
            { id: "floor-2", name: "קומה 2", number: 2 },
          ],
        ],
      ]),
      areasByBuilding: new Map(),
      users: [],
      categories: [],
      fallbackOpenedByUserId: "fallback-user",
    });
    assert.equal(resolved.ok, true);
    if (!resolved.ok) return;
    assert.deepEqual(resolved.rows[0]?.locations, [
      { buildingId: "building-a", floorId: "floor-1", areaId: null },
      { buildingId: "building-a", floorId: "floor-2", areaId: null },
    ]);
    assert.equal(resolved.rows[0]?.floorId, "floor-1");
    // One checklist row per location, sharing the card's title and checks.
    assert.deepEqual(
      resolved.rows[0]?.checklistGroups.map((group) => [group.title, group.locations]),
      [
        ["בדיקות", [{ buildingId: "building-a", floorId: "floor-1", areaId: null, equipmentId: null, label: "בניין A / קומה 1" }]],
        ["בדיקות", [{ buildingId: "building-a", floorId: "floor-2", areaId: null, equipmentId: null, label: "בניין A / קומה 2" }]],
      ],
    );
  });

  it("places a location in the building its path names, keeping the deepest existing part", () => {
    const roof = "בניין B / קומה 35 < קומה 35 / גג טכני < קומה 35 / גג טכני / צ'ילר 2";
    const missing = "בניין B / קומה 35 < קומה 35 / גרעין < קומה 35 / גריען / עמדה 3B";
    const parsed = parseMissionsImportContent(
      [
        "source_index,assignment_name,building,location,location_order,checklist_title,checklist_order,checklist_name,field_type,next_run",
        `1,"סיור","בניין A, בניין B","${roof}",1,"${roof}",1,"בדוק",checkbox,2026-11-15`,
        `1,"סיור","בניין A, בניין B","${missing}",2,"${missing}",1,"בדוק",checkbox,2026-11-15`,
      ].join("\n"),
      "prefixed.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));

    const floors = (prefix: string, id: string) => [
      { id, name: `${prefix} / קומה 35`, number: 35 },
    ];
    const areas = (floorId: string, id: string) => [
      { id, name: "קומה 35 / גג טכני", floor_id: floorId, parent_area_id: null },
    ];
    const resolved = resolveMissionImportRows({
      rows: parsed.rows,
      buildings: [
        { id: "building-a", name: "בניין A" },
        { id: "building-b", name: "בניין B" },
      ],
      floorsByBuilding: new Map([
        ["building-a", floors("בניין A", "floor-a35")],
        ["building-b", floors("בניין B", "floor-b35")],
      ]),
      areasByBuilding: new Map([
        ["building-a", areas("floor-a35", "roof-a")],
        ["building-b", areas("floor-b35", "roof-b")],
      ]),
      users: [],
      categories: [],
      fallbackOpenedByUserId: "fallback-user",
    });
    assert.ok(resolved.ok);
    assert.deepEqual(
      resolved.rows[0]?.checklistGroups.map((group) =>
        group.locations.map(({ buildingId, floorId, areaId }) => ({ buildingId, floorId, areaId })),
      ),
      [
        [{ buildingId: "building-b", floorId: "floor-b35", areaId: "roof-b" }],
        [{ buildingId: "building-b", floorId: "floor-b35", areaId: null }],
      ],
    );
  });

  it("keeps a multi-location card as one card: a row per location, same title and checks", () => {
    const pumps = [
      "בניין A / קומה 35 < קומה 35 / גג טכני < קומה 35 / גג טכני / משאבת P13A חיוני",
      "בניין A / קומה 35 < קומה 35 / גג טכני < קומה 35 / גג טכני / משאבת P12A חיוני",
    ];
    const tank = "בניין A / קומה 35 < קומה 35 / גג טכני < קומה 35 / גג טכני / מאגר מים ממוחזרים";
    const parsed = parseMissionsImportContent(
      [
        "source_index,assignment_name,location,location_order,checklist_title,checklist_order,checklist_name,field_type,next_run",
        `1,"סיור","${tank}",1,"${tank}",1,"בדוק מאגר",checkbox,2026-11-15`,
        `1,"סיור","${pumps[0]}",2,"${pumps.join(" | ")}",1,"עובד",checkbox,2026-11-15`,
        `1,"סיור","${pumps[0]}",2,"${pumps.join(" | ")}",2,"רעש",checkbox,2026-11-15`,
        `1,"סיור","${pumps[1]}",3,"${pumps.join(" | ")}",1,"עובד",checkbox,2026-11-15`,
        `1,"סיור","${pumps[1]}",3,"${pumps.join(" | ")}",2,"רעש",checkbox,2026-11-15`,
      ].join("\n"),
      "pumps.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));

    const slots = missionChecklistSlots(parsed.rows[0]!.checklistItems);
    const card = pumps.join(" | ");
    assert.deepEqual(
      slots.map((slot) => [slot.title, slot.location, slot.items.map((item) => item.label)]),
      [
        [tank, tank, ["בדוק מאגר"]],
        [card, pumps[0], ["עובד", "רעש"]],
        [card, pumps[1], ["עובד", "רעש"]],
      ],
    );
  });

  it("retains locations concatenated without a separator under one mission", () => {
    const parsed = parseMissionsImportContent(
      [
        "source_index,assignment_name,building,location,checklist_name",
        '2,"בדיקה שנתית - אל פסק","בניין A, בניין B","בניין A / קומה 36בניין A","בדוק"',
      ].join("\n"),
      "concatenated-building.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));

    const resolved = resolveMissionImportRows({
      rows: parsed.rows,
      buildings: [
        { id: "building-a", name: "בניין A" },
        { id: "building-b", name: "בניין B" },
      ],
      floorsByBuilding: new Map([
        ["building-a", [{ id: "floor-36", name: "בניין A / קומה 36", number: 36 }]],
      ]),
      areasByBuilding: new Map(),
      users: [],
      categories: [],
      fallbackOpenedByUserId: "fallback-user",
    });
    assert.equal(resolved.ok, true);
    if (!resolved.ok) return;
    assert.deepEqual(resolved.rows[0]?.locations, [
      { buildingId: "building-a", floorId: "floor-36", areaId: null },
      { buildingId: "building-a", floorId: null, areaId: null },
    ]);
  });

  it("maps an imported equipment leaf to its selectable floor or area", () => {
    const parsed = parseMissionsImportContent(
      [
        "source_index,assignment_name,building,location,checklist_title,checklist_order,checklist_name,field_type,next_run",
        '1,"בדיקה","בניין A","בניין A / קומה 36 < קומה 36 / גרעין < קומה 36 / גרעין / עמדת כיבוי אש מס\' 1A","בדיקות",1,"בדוק",checkbox,2026-11-15',
      ].join("\n"),
      "equipment-location.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));

    const resolved = resolveMissionImportRows({
      rows: parsed.rows,
      buildings: [{ id: "building-a", name: "בניין A" }],
      floorsByBuilding: new Map([
        ["building-a", [{ id: "floor-36", name: "בניין A / קומה 36", number: 36 }]],
      ]),
      areasByBuilding: new Map([
        [
          "building-a",
          [{ id: "core-36", name: "קומה 36 / גרעין", floor_id: "floor-36", parent_area_id: null }],
        ],
      ]),
      equipmentByBuilding: new Map([
        [
          "building-a",
          [{
            id: "station-1a",
            name: "קומה 36 / גרעין / עמדת כיבוי אש מס' 1A",
            building_id: "building-a",
            floor_id: "floor-36",
            area_id: "core-36",
          }],
        ],
      ]),
      users: [],
      categories: [],
      fallbackOpenedByUserId: "fallback-user",
    });
    assert.equal(resolved.ok, true);
    if (!resolved.ok) return;
    assert.deepEqual(resolved.rows[0]?.locations, [
      { buildingId: "building-a", floorId: "floor-36", areaId: "core-36", equipmentId: "station-1a" },
    ]);
    assert.deepEqual(resolved.rows[0]?.checklistGroups[0]?.locations, [{
      buildingId: "building-a", floorId: "floor-36", areaId: "core-36", equipmentId: "station-1a",
      label: "בניין A / קומה 36 < קומה 36 / גרעין < קומה 36 / גרעין / עמדת כיבוי אש מס' 1A",
    }]);
  });

  it("keeps legacy imports as one checklist when no checklist title exists", () => {
    const groups = groupMissionChecklistItems([
      {
        checklistTitle: "",
        sortOrder: 0,
        label: "בדיקה ראשונה",
        itemType: "checklist",
        fieldTypeOriginal: "צ׳ק",
        isRequired: false,
        numberUnit: null,
        numberRule: null,
        numberMin: null,
        numberMax: null,
        options: [],
      },
      {
        checklistTitle: "",
        sortOrder: 1,
        label: "בדיקה שנייה",
        itemType: "checklist",
        fieldTypeOriginal: "צ׳ק",
        isRequired: false,
        numberUnit: null,
        numberRule: null,
        numberMin: null,
        numberMax: null,
        options: [],
      },
    ]);
    assert.equal(groups.length, 1);
    assert.equal(groups[0]?.title, "בדיקות");
    assert.equal(groups[0]?.items.length, 2);
  });

  it("maps Hebrew frequencies", () => {
    assert.equal(parseMissionFrequency("שבועית").frequency, "week");
    assert.equal(parseMissionFrequency("שנתית").frequency, "year");
    assert.equal(parseMissionFrequency("חודשית").frequency, "month");
    assert.equal(parseMissionFrequency("תלת חודשית").frequency, "custom");
    assert.equal(parseMissionFrequency("תלת חודשית").intervalCount, 3);
    assert.equal(parseMissionFrequency("דו-חודשית").intervalCount, 2);
  });

  it("maps year-based and third-of-year frequencies", () => {
    const threeYears = parseMissionFrequency("כל 3 שנים (התאמה אישית)");
    assert.equal(threeYears.frequency, "custom");
    assert.equal(threeYears.intervalCount, 36);
    assert.equal(threeYears.intervalUnit, "month");
    assert.equal(parseMissionFrequency("2 years").intervalCount, 24);
    const third = parseMissionFrequency("שליש שנתית");
    assert.equal(third.intervalCount, 4);
    assert.equal(third.intervalUnit, "month");
  });

  it("parses daily frequency with Hebrew weekday lists", () => {
    const schedule = parseMissionFrequency("יומית: (א׳;ב׳;ג׳;ד׳;ה׳)");
    assert.equal(schedule.frequency, "day");
    assert.deepEqual(schedule.weekdays, [0, 1, 2, 3, 4]);
  });

  it("parses daily open/close hours", () => {
    for (const value of ["יומית6:00-17:00", "יומית 06:00 - 17:00", "daily 6-17:00"]) {
      const schedule = tryParseMissionFrequency(value);
      assert.equal(schedule?.frequency, "day", value);
      assert.equal(schedule?.startHour, 6, value);
      assert.equal(schedule?.endHour, 17, value);
    }
    const withDays = tryParseMissionFrequency("יומית: (א׳;ב׳) 6:00-17:00");
    assert.deepEqual(withDays?.weekdays, [0, 1]);
    assert.equal(withDays?.startHour, 6);
    assert.equal(tryParseMissionFrequency("יומית")?.startHour, undefined);
    // Unusable hours, or hours on a non-daily frequency, are rejected.
    assert.equal(tryParseMissionFrequency("יומית 6:30-17:00"), null);
    assert.equal(tryParseMissionFrequency("יומית 17:00-6:00"), null);
    assert.equal(tryParseMissionFrequency("שבועית 6:00-17:00"), null);
  });

  it("parses weekly frequency with a Hebrew weekday", () => {
    const schedule = parseMissionFrequency("שבועית: ראשון");
    assert.equal(schedule.frequency, "week");
    assert.equal(schedule.weekday, 0);
  });

  it("parses US-style dates from Visitt exports", () => {
    assert.equal(
      parseMissionImportDate("4/11/23, 9:08 AM"),
      "2023-04-11T09:08:00+03:00",
    );
    assert.equal(parseMissionImportDate("9/8/26, 0:00"), "2026-09-08T00:00:00+03:00");
  });
});

describe("checklist slots in Visitt's order", () => {
  it("orders each location of a card by its location_order across cards", () => {
    const parsed = parseMissionsImportContent(
      [
        "source_index,assignment_name,location,location_order,checklist_title,checklist_order,checklist_name,field_type,next_run",
        '1,"סיור","גג / צ\'ילר 1",3,"צ\'ילרים",1,"עובד",checkbox,2026-11-15',
        '1,"סיור","גג / צ\'ילר 2",1,"צ\'ילרים",1,"עובד",checkbox,2026-11-15',
        '1,"סיור","חדר חשמל",2,"חדר חשמל",1,"לוח",checkbox,2026-11-15',
      ].join("\n"),
      "ordered.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.deepEqual(
      missionChecklistSlots(parsed.rows[0]!.checklistItems).map((slot) => [slot.title, slot.location]),
      [["צ'ילרים", "גג / צ'ילר 2"], ["חדר חשמל", "חדר חשמל"], ["צ'ילרים", "גג / צ'ילר 1"]],
    );
  });
});

// Mirrors missions_cron's fetchDueTemplates for "custom" schedules: does the
// cron open this template on `date`, given its created_at (anchor) date?
function cronOpensCustom(
  schedule: ReturnType<typeof parseMissionFrequency>,
  anchorDate: string,
  date: string,
): boolean {
  const idx = (iso: string) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);
  const dow = (i: number) => (((i % 7) + 4) % 7 + 7) % 7;
  const n = schedule.intervalCount!;
  const today = idx(date);
  const anchor = idx(anchorDate);
  if (schedule.intervalUnit === "day") {
    return today >= anchor && (today - anchor) % n === 0;
  }
  if (schedule.intervalUnit === "week") {
    if (dow(today) !== schedule.weekday) return false;
    const first = anchor + ((schedule.weekday! - dow(anchor) + 7) % 7);
    return today >= first && ((today - first) / 7) % n === 0;
  }
  const [ty, tm, td] = date.split("-").map(Number) as [number, number, number];
  const [ay, am] = anchorDate.split("-").map(Number) as [number, number];
  return (
    today >= anchor &&
    ((ty - ay) * 12 + (tm - am)) % n === 0 &&
    td === schedule.startDayOfMonth
  );
}

describe("next run → missions_cron schedule fields", () => {
  it("falls back to today + one interval when next run is missing or unreadable", () => {
    const header = "source_index,assignment_name,frequency,is_paused,checklist_title,checklist_name,next_run";
    const csv = [
      header,
      '1,"תקין","שבועית",no,"בדיקות","בדוק",2026-11-15',
      '2,"ריק","שבועית",no,"בדיקות","בדוק",',
      '3,"מושהית","שבועית",yes,"בדיקות","בדוק",',
    ].join("\n");
    const parsed = parseMissionsImportContent(csv, "export.csv");
    assert.ok(!("error" in parsed));
    const byTitle = Object.fromEntries(parsed.rows.map((r) => [r.title, r.nextRun]));
    assert.equal(byTitle["תקין"], "2026-11-15");
    assert.match(byTitle["ריק"] ?? "", /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(byTitle["מושהית"], null);
  });

  it("fallbackNextRun adds one interval to today", () => {
    const now = new Date("2026-12-12T09:00:00Z");
    const f = (frequency: ParsedMissionSchedule["frequency"], extra = {}) =>
      fallbackNextRun({ frequency, weekdays: null, weekday: null, intervalCount: null, intervalUnit: null, ...extra }, now);
    assert.equal(f("week"), "2026-12-19");
    assert.equal(f("month"), "2027-01-12");
    assert.equal(f("year"), "2027-12-12");
    assert.equal(f("custom", { intervalCount: 3, intervalUnit: "month" }), "2027-03-12");
  });

  it("parses the exporter's ISO date and Visitt's US date", () => {
    assert.equal(parseMissionNextRun("2026-11-15"), "2026-11-15");
    assert.equal(parseMissionNextRun("11/15/26"), "2026-11-15");
    assert.equal(parseMissionNextRun(""), null);
    assert.equal(parseMissionNextRun("not a date"), null);
  });

  it("reads next_run from exporter rows", () => {
    const parsed = parseMissionsImportContent(
      "source_index,assignment_name,frequency,next_run,checklist_name\n1,בדיקה,שבועית,2026-11-15,א\n1,בדיקה,שבועית,2026-11-15,ב",
      "export.csv",
    );
    assert.ok(!("error" in parsed));
    assert.equal(parsed.rows[0]?.nextRun, "2026-11-15");
    const resolved = resolveMissionImportRows({
      rows: parsed.rows,
      buildings: [], floorsByBuilding: new Map(), areasByBuilding: new Map(),
      users: [], categories: [], fallbackOpenedByUserId: "fallback",
    });
    assert.ok(resolved.ok);
    // 15/11/26 is a Sunday.
    assert.equal(resolved.rows[0]?.schedule.weekday, 0);
  });

  it("sets the weekday of weekly missions", () => {
    // 2026-11-18 is a Wednesday.
    const { schedule, anchorAt } = applyNextRunToSchedule(
      parseMissionFrequency("שבועית"), "2026-11-18", null,
    );
    assert.equal(schedule.weekday, 3);
    // Open a full week like Visitt: closes Tuesday, the day before it reopens.
    assert.equal(schedule.endWeekday, 2);
    assert.equal(anchorAt, null);
  });

  it("maps semi-annual to every 6 months phased from the next run", () => {
    for (const value of ["חצי שנתית", "חצי-שנתית", "Semi-annual"]) {
      const parsed = parseMissionFrequency(value);
      assert.equal(parsed.frequency, "custom", value);
      assert.equal(parsed.intervalCount, 6, value);
      assert.equal(parsed.intervalUnit, "month", value);
    }
    // Visitt: next run 2027-01-01 (Jan + Jul). Created 2026-11-12 → anchor July.
    const { schedule, anchorAt } = applyNextRunToSchedule(
      parseMissionFrequency("חצי שנתית"), "2027-01-01", "2026-11-12T14:09:23Z",
    );
    assert.equal(schedule.frequency, "custom");
    assert.equal(schedule.startDayOfMonth, 1);
    assert.equal(schedule.weekday, null);
    assert.equal(anchorAt?.slice(0, 7), "2026-07");
  });

  it("reads Visitt's \"כל N ...\" frequencies with a custom-schedule note", () => {
    const sixMonths = tryParseMissionFrequency("כל 6 חודשים (התאמה אישית)");
    assert.equal(sixMonths?.frequency, "custom");
    assert.equal(sixMonths?.intervalCount, 6);
    assert.equal(sixMonths?.intervalUnit, "month");
    const threeWeeks = tryParseMissionFrequency("כל 3 שבועות");
    assert.equal(threeWeeks?.intervalCount, 21);
    assert.equal(threeWeeks?.intervalUnit, "day");
    assert.equal(tryParseMissionFrequency("כל חודש")?.frequency, "month");
  });

  it("rejects an unrecognised frequency instead of defaulting to weekly", () => {
    const parsed = parseMissionsImportContent(
      "source_index,assignment_name,frequency,next_run\n1,בדיקה,חודשית,2026-12-01\n2,בדיקה אחרת,פעם בעשור,2026-12-01",
      "export.csv",
    );
    assert.ok("error" in parsed);
    assert.equal(parsed.error, "invalidRow");
    assert.equal(parsed.message, `${UNKNOWN_FREQUENCY_PREFIX}3:פעם בעשור`);
  });

  it("every frequency fits mission_schedules_shape_check after the next run", () => {
    const values = [
      "", "יומית", "שבועית", "דו-שבועית", "חודשית", "דו-חודשית", "רבעונית",
      "חצי שנתית", "שנתית", "3 שבועות", "2 weeks", "10 days", "4 חודשים",
    ];
    for (const value of values) {
      const { schedule: s } = applyNextRunToSchedule(
        parseMissionFrequency(value), "2026-11-25", "2026-11-12T14:09:23Z",
      );
      const none = (v: unknown) => v == null;
      const ok =
        (s.frequency === "day" && !none(s.weekdays) && none(s.weekday) && none(s.intervalCount) && none(s.intervalUnit)) ||
        (s.frequency === "week" && !none(s.weekday) && none(s.weekdays) && none(s.intervalCount) && none(s.intervalUnit)) ||
        ((s.frequency === "month" || s.frequency === "year") && none(s.weekdays) && none(s.weekday) && none(s.intervalCount) && none(s.intervalUnit)) ||
        (s.frequency === "custom" && (s.intervalCount ?? 0) > 0 && !none(s.intervalUnit) && none(s.weekdays) && none(s.weekday));
      assert.ok(ok, `${value}: ${JSON.stringify(s)}`);
    }
  });

  it("maps bi-weekly to every 14 days phased to the next run", () => {
    for (const value of ["דו-שבועית", "דו שבועית", "bi-weekly"]) {
      const parsed = parseMissionFrequency(value);
      assert.equal(parsed.frequency, "custom", value);
      assert.equal(parsed.intervalCount, 14, value);
      assert.equal(parsed.intervalUnit, "day", value);
    }
    // 2026-11-25 is a Wednesday.
    const { schedule, anchorAt } = applyNextRunToSchedule(
      parseMissionFrequency("דו-שבועית"), "2026-11-25", "2026-11-12T14:09:23Z",
    );
    // mission_schedules_shape_check: custom schedules carry no weekday.
    assert.equal(schedule.weekday, null);
    assert.ok(anchorAt);
    assert.equal(new Date(anchorAt!).getUTCDay(), 3);
    const days = (Date.parse("2026-11-25") - Date.parse(anchorAt!.slice(0, 10))) / 86_400_000;
    assert.equal(days % 14, 0);
  });

  it("sets day of month (and month for yearly)", () => {
    const monthly = applyNextRunToSchedule(parseMissionFrequency("חודשית"), "2026-12-17", null);
    assert.equal(monthly.schedule.startDayOfMonth, 17);
    assert.equal(monthly.anchorAt, null);
    const yearly = applyNextRunToSchedule(parseMissionFrequency("שנתית"), "2027-03-05", null);
    assert.equal(yearly.schedule.startDayOfMonth, 5);
    assert.equal(yearly.schedule.startMonth, 3);
  });

  it("leaves schedules alone without a next run", () => {
    const base = parseMissionFrequency("חודשית");
    const result = applyNextRunToSchedule(base, null, null);
    assert.equal(result.schedule, base);
    assert.equal(result.anchorAt, null);
  });

  for (const frequency of ["תלת חודשית", "דו-חודשית", "3 weeks", "2 weeks", "10 days", "1 week"]) {
    it(`re-phases "${frequency}" so the cron opens on the next run`, () => {
      const now = new Date("2026-11-10T09:00:00Z");
      for (const nextRun of ["2026-11-15", "2027-01-04", "2026-12-31"]) {
        for (const createdAt of [null, "2023-04-11T09:08:00+03:00", "2026-11-09T09:00:00+03:00"]) {
          const { schedule, anchorAt } = applyNextRunToSchedule(
            parseMissionFrequency(frequency), nextRun, createdAt, now,
          );
          const anchorDate = (anchorAt ?? createdAt)!.slice(0, 10);
          const label = `${frequency} ${nextRun} ${createdAt}`;
          assert.ok(cronOpensCustom(schedule, anchorDate, nextRun), label);
          // The anchor never moves past the real creation date (or today).
          assert.ok(anchorDate <= (createdAt ?? "2026-11-10").slice(0, 10), label);
          // …and doesn't open it earlier within the interval before it.
          const day = 86_400_000;
          const n = schedule.intervalCount!;
          const stepDays =
            schedule.intervalUnit === "day" ? n : schedule.intervalUnit === "week" ? n * 7 : n * 28;
          const from = Math.max(Date.parse("2026-11-11"), Date.parse(nextRun) - (stepDays - 1) * day);
          for (let t = from; t < Date.parse(nextRun); t += day) {
            const date = new Date(t).toISOString().slice(0, 10);
            assert.ok(!cronOpensCustom(schedule, anchorDate, date), `${label} opened on ${date}`);
          }
        }
      }
    });
  }
});

describe("mission transport compaction", () => {
  it("round-trips repeated long checklist titles and shrinks the payload", () => {
    const longTitle = "מיקום ארוך מאוד ".repeat(50);
    const parsed = parseMissionsImportContent(
      `source_index,assignment_name,frequency,checklist_title,checklist_name\n` +
        Array.from({ length: 30 }, (_, i) => `1,בדיקה,יומית,${longTitle.trim()},פריט ${i}`).join("\n"),
      "export.csv",
    );
    assert.ok("rows" in parsed);
    const original = parsed.rows;
    const compact = original.map(compactMissionRowForTransport);
    assert.ok(JSON.stringify(compact).length < JSON.stringify(original).length / 2);
    assert.deepEqual(expandMissionRowsFromTransport(compact), original);
  });
});
