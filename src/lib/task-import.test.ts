import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildTasksCsvTemplate,
  parseTasksImportContent,
  parseChecklistItems,
  parseStatus,
  parseStatusNotes,
  parseTaskMessages,
  resolveTaskImportRows,
  splitUrls,
} from "./task-import";

describe("tasks CSV import", () => {
  it("round-trips the generated template", () => {
    const parsed = parseTasksImportContent(
      buildTasksCsvTemplate(),
      "tasks-template.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.equal(parsed.rows.length, 2);
    assert.equal(parsed.rows[0]?.callNumber, "453055");
  });

  it("marks rows with an empty status cell so updates keep the existing status", () => {
    const csv = [
      "תיאור,סטאטוס,מספר קריאה",
      "נסגרה,סגורה,453055",
      "בלי סטאטוס,,453056",
    ].join("\n");
    const parsed = parseTasksImportContent(csv, "tasks.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.equal(parsed.rows[0]?.status, "closed");
    assert.equal(parsed.rows[0]?.statusProvided, true);
    assert.equal(parsed.rows[1]?.statusProvided, false);
  });

  it("parses Visitt headers with Hebrew gershayim quotes", () => {
    const csv = [
      "תיאור,דחיפות,סטאטוס,תאריך יצירה,בניין,מיקום,מספר קריאה,נסגר ע\"י",
      "נא לטפל,medium,open,02-08-2026 05:53:21,בניין B,loc,453055,",
    ].join("\n");
    const parsed = parseTasksImportContent(csv, "visitt.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0]?.description, "נא לטפל");
    assert.equal(parsed.rows[0]?.callNumber, "453055");
  });

  it("parses semicolon-delimited Hebrew Excel exports", () => {
    const csv =
      "תיאור;דחיפות;סטאטוס;תאריך יצירה;בניין;מיקום;מספר קריאה\n" +
      "נא לטפל;medium;open;02-08-2026 05:53:21;בניין B;loc;453055";
    const parsed = parseTasksImportContent(csv, "visitt.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0]?.callNumber, "453055");
  });

  it("parses image URLs separated by newlines, commas, or semicolons", () => {
    const url =
      "https://res.cloudinary.com/gantzi/image/upload/c_scale/plfxpejgbj2atjaqsviy.jpg";
    assert.deepEqual(splitUrls(url), [url]);
    assert.deepEqual(splitUrls(`${url}\n${url}`), [url]);
    assert.deepEqual(splitUrls(`${url},${url}`), [url]);
    assert.deepEqual(splitUrls(`${url};${url}`), [url]);
  });

  it("parses opening-image URLs from CSV rows", () => {
    const url =
      "https://res.cloudinary.com/gantzi/image/upload/c_scale/plfxpejgbj2atjaqsviy.jpg";
    const csv = [
      "תיאור,תמונות הקריאה,מספר קריאה",
      `נא לטפל,${url},453055`,
    ].join("\n");
    const parsed = parseTasksImportContent(csv, "visitt.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.deepEqual(parsed.rows[0]?.imageUrls, [url]);
  });

  it("parses checklist items in order and preserves their completion state", () => {
    assert.deepEqual(
      parseChecklistItems("לוח חשמל קבלים צילר 1:No;לוח חשמל קבלים צילר 2:Yes"),
      [
        { label: "לוח חשמל קבלים צילר 1", isCompleted: false },
        { label: "לוח חשמל קבלים צילר 2", isCompleted: true },
      ],
    );
  });

  it("reads the Hebrew checklist column and distinguishes it from a missing column", () => {
    const withChecklist = parseTasksImportContent(
      "תיאור,צ'קליסט\nבדיקה,פריט ראשון:No;פריט שני:Yes",
      "visitt.csv",
    );
    assert.ok(!("error" in withChecklist), JSON.stringify(withChecklist));
    assert.deepEqual(withChecklist.rows[0]?.checklistItems, [
      { label: "פריט ראשון", isCompleted: false },
      { label: "פריט שני", isCompleted: true },
    ]);

    const withoutChecklist = parseTasksImportContent("תיאור\nבדיקה", "visitt.csv");
    assert.ok(!("error" in withoutChecklist), JSON.stringify(withoutChecklist));
    assert.equal(withoutChecklist.rows[0]?.checklistItems, null);
  });

  it("resolves the imported ticket number as the call number", () => {
    const parsed = parseTasksImportContent(
      "תיאור,מספר קריאה\nנא לטפל,453055",
      "visitt.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));

    const resolved = resolveTaskImportRows({
      rows: parsed.rows,
      buildings: [],
      floorsByBuilding: new Map(),
      areasByBuilding: new Map(),
      users: [],
      categories: [],
      fallbackOpenedByUserId: "user-1",
    });

    assert.ok(resolved.ok, JSON.stringify(resolved));
    assert.equal(resolved.rows[0]?.callNumber, "453055");
  });

  it("places a task whose location ends in equipment in the parent area", () => {
    const parsed = parseTasksImportContent(
      "תיאור,בניין,מיקום\nתקלה בלוח,בניין B,בניין B / קומה 35 < קומה 35 / גרעין < קומה 35 / גריען / לוח חשמל חירום",
      "visitt.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));

    const resolved = resolveTaskImportRows({
      rows: parsed.rows,
      buildings: [{ id: "b1", name: "בניין B" }],
      floorsByBuilding: new Map([
        ["b1", [{ id: "f35", name: "קומה 35", number: 35 }]],
      ]),
      areasByBuilding: new Map([
        [
          "b1",
          [
            {
              id: "a-core",
              name: "קומה 35 / גרעין",
              floor_id: "f35",
              parent_area_id: null,
            },
          ],
        ],
      ]),
      users: [],
      categories: [],
      fallbackOpenedByUserId: "user-1",
    });

    assert.ok(resolved.ok, JSON.stringify(resolved));
    assert.equal(resolved.rows[0]?.buildingId, "b1");
    assert.equal(resolved.rows[0]?.floorId, "f35");
    assert.equal(resolved.rows[0]?.areaId, "a-core");
  });

  it("reports a missing description column explicitly", () => {
    const parsed = parseTasksImportContent(
      "מספר קריאה,בניין\n453055,בניין B",
      "visitt.csv",
    );
    assert.ok("error" in parsed, JSON.stringify(parsed));
    assert.equal(parsed.error, "invalid");
    assert.equal(parsed.message, "__missing_description__");
  });

  it("maps Hebrew canceled statuses to canceled", () => {
    for (const value of ["מבוטל", "מבוטלת", "בוטל", "בוטלה", " מבוטל "]) {
      assert.equal(parseStatus(value), "canceled", value);
    }
  });

  it("parses a canceled row from the full Visitt issues export", () => {
    const header = [
      "#", "מזהה", "קישור", "מספר קריאה", "סוג", "מקור", "בניין", "כתובת הבניין",
      "מיקום", "אתר - כתובת", 'אתר - מסד"', "קטגוריה", "תת קטגוריה", "כותרת",
      "תיאור", "מדווח", "משתמש משויך", "קבלן משנה משויך", "דייר", "אנשי קשר",
      "אנשי קשר - מספרי טלפון", 'נסגר עי"', 'בוטל עי"', "תאריך יצירה",
      "תאריך אחרון לטיפול", "תאריך סגירה", "תאריך ביטול", "זמן סגירה בדקות",
      "זמן תגובה בדקות", "זמן חריגה בדקות", "דחיפות", "נכס", "אזור", "סטאטוס",
      "הערות סטטוס", "שעות עבודה", "מזהה חיצוני", "תמונות הקריאה",
      "תמונות התיקון", "צ'קליסט", "סה״כ לחיוב", "הודעות",
    ];
    const row = (status: string, closedBy: string) => [
      "5068", "664ec89e02e1238d0786a8da", "https://app.visitt.io/issue/664ec89e02e1238d0786a8da",
      "254585", "קריאה יזומה", "Visitt", "בניין B", "", "בניין B / מעלית משא / BGL9",
      "", "", "אחזקת שבר", "מעליות", "",
      "בהמשך לבדיקת אפיק בתאריך 20/05/24:\nתא מעלית מדופן", "אורה סרטורי",
      "סמיון  קיפניס ;אורה סרטורי;רמיל יאחיב אליהו", "", "", "", "", closedBy,
      "אורה סרטורי", "23-05-2024 07:39:58", "07-07-2024 14:00:00", "",
      "26-05-2024 07:02:12", "", "4283", "", "", "TOU Towers", "", status,
      "• [מבוטל - 26/5/2024, 7:02] לר", "", "", "", "", "", "0.00", "",
    ];
    const quote = (cell: string) => `"${cell.replaceAll('"', '""')}"`;
    const csv =
      "﻿" +
      [header, row("מבוטל", ""), row("סגור", "דני כהן")]
        .map((cells) => cells.map(quote).join(","))
        .join("\n");
    const parsed = parseTasksImportContent(csv, "visitt-issues.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.equal(parsed.rows[0]?.status, "canceled");
    assert.equal(parsed.rows[0]?.statusProvided, true);
    assert.equal(parsed.rows[0]?.callNumber, "254585");
    assert.equal(parsed.rows[1]?.status, "closed");
    assert.equal(parsed.rows[1]?.resolvedBy, "דני כהן");
  });

  it("parses Visitt messages, keeping multi-line text and the shared flag", () => {
    const messages = parseTaskMessages(
      [
        "• [28/10/2026, 15:08] דורון כהן: לאחר בדיקה הניאגרה מזרימה מים בזרם חלש.",
        "  בהמשך טיפול חטיב קבלן הבית ישלח הצעה מחיר לתיקון <shared>",
        "• [1/11/2026, 16:13] דורון כהן: אילנית תבדוק הצעה מחיר לתיקון מקבלן נוסף",
        "• [18/11/2026, 12:50] מקסים מרקוביץ: להמשך הטיפול הוזמן קבלן אינסטלציה חטיב <shared>",
      ].join("\n"),
    );
    assert.equal(messages.length, 3);
    assert.deepEqual(messages[0], {
      author: "דורון כהן",
      body: "לאחר בדיקה הניאגרה מזרימה מים בזרם חלש.\n  בהמשך טיפול חטיב קבלן הבית ישלח הצעה מחיר לתיקון",
      createdAt: "2026-10-28T15:08:00+03:00",
      visibleToResident: true,
    });
    assert.equal(messages[1]?.visibleToResident, false);
    assert.equal(messages[2]?.author, "מקסים מרקוביץ");
    assert.equal(messages[2]?.body, "להמשך הטיפול הוזמן קבלן אינסטלציה חטיב");
    assert.equal(messages[2]?.visibleToResident, true);
    assert.equal(messages[2]?.createdAt, "2026-11-18T12:50:00+03:00");
  });

  it("resolves message authors, prefixing unknown names", () => {
    const resolved = resolveTaskImportRows({
      rows: [
        {
          rowNumber: 2,
          description: "x",
          urgency: "medium",
          status: "open",
          createdAt: "2026-05-26T09:02:22+03:00",
          dueAt: null,
          building: "",
          location: "",
          category: "",
          subcategory: "",
          callNumber: "1",
          reporter: "",
          assignees: [],
          imageUrls: [],
          resolutionImageUrls: [],
          resolution: "",
          resolvedAt: null,
          resolvedBy: "",
          checklistItems: null,
          messages: parseTaskMessages(
            "• [24/6/2026, 6:40] רון גור (Visitt+): מה קורה עם זה? <shared>\n• [15/7/2026, 18:32] דורון כהן: בבדיקה",
          ),
        },
      ],
      buildings: [],
      floorsByBuilding: new Map(),
      areasByBuilding: new Map(),
      users: [{ id: "u-doron", full_name: "דורון כהן", building_id: null }],
      categories: [],
      fallbackOpenedByUserId: "u-admin",
    });
    assert.ok(resolved.ok);
    assert.deepEqual(resolved.rows[0]?.messages, [
      {
        userId: "u-admin",
        body: "רון גור (Visitt+): מה קורה עם זה?",
        createdAt: "2026-06-24T06:40:00+03:00",
        visibleToResident: true,
      },
      {
        userId: "u-doron",
        body: "בבדיקה",
        createdAt: "2026-07-15T18:32:00+03:00",
        visibleToResident: false,
      },
    ]);
  });

  it("leaves messages null when the file has no messages column", () => {
    const parsed = parseTasksImportContent("תיאור\nנזילה", "t.csv");
    assert.ok(!("error" in parsed));
    assert.equal(parsed.rows[0]?.messages, null);
  });

  it("skips rows without a description and reports their row numbers", () => {
    const parsed = parseTasksImportContent(
      "תיאור,מספר קריאה\nנזילה,1\n,2\nתאורה,3\n  ,4",
      "t.csv",
    );
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.deepEqual(parsed.rows.map((row) => row.callNumber), ["1", "3"]);
    assert.deepEqual(parsed.skippedRows, [3, 5]);
  });

  it("fails when no row has a description", () => {
    const parsed = parseTasksImportContent("תיאור,מספר קריאה\n,1", "t.csv");
    assert.ok("error" in parsed);
    assert.equal(parsed.error, "invalidRow");
  });

  it("takes the closing status note as the resolution and the rest as comments", () => {
    const parsed = parseStatusNotes(
      "• [בטיפול - 10/2/2025, 14:03] נפתחה קריאה באר פי אמ\n" +
        '• [סגור - 12/2/2025, 10:30] הוחלף ברז חשמלי ע"י אריה. הדייר נתן את הסכמתו להחלפת החלק והחיוב, תודה רבה.',
    );
    assert.equal(
      parsed.resolution,
      'הוחלף ברז חשמלי ע"י אריה. הדייר נתן את הסכמתו להחלפת החלק והחיוב, תודה רבה.',
    );
    assert.equal(parsed.messages.length, 1);
    assert.equal(parsed.messages[0]!.body, "נפתחה קריאה באר פי אמ");
    assert.ok(parsed.messages[0]!.createdAt);
  });

  it("imports status notes when the messages column is empty", () => {
    const csv =
      '"תיאור","מספר קריאה","סטאטוס","הערות סטטוס","הודעות"\n' +
      '"מזגן לא עובד","312680","סגור","• [בטיפול - 10/2/2025, 14:03] נפתחה קריאה\n• [סגור - 12/2/2025, 10:30] הוחלף ברז","' +
      '"\n';
    const parsed = parseTasksImportContent(csv, "calls.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.equal(parsed.rows[0]!.resolution, "הוחלף ברז");
    assert.equal(parsed.rows[0]!.messages?.length, 1);
  });
});
