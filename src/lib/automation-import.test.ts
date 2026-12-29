import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAutomationsImportContent, resolveAutomationImportRows } from "./automation-import";

describe("automation CSV import", () => {
  it("imports the other rows and lists those the exporter failed to read", () => {
    const csv = [
      "index,trigger_type,action_type,users,rule_preview,action_preview,needs_review,export_error",
      "1,נפתחת קריאה,משתמשים משוייכים,ישראל,,ישראל,no,",
      "2,,,,,,yes,שדה המשתמשים נמצא במודל אך לא נמצאו בו משתמשים מסומנים.",
    ].join("\n");
    const parsed = parseAutomationsImportContent(csv, "automations.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0]?.sourceIndex, "1");
    assert.match(parsed.notices[0] ?? "", /1 אוטומציות לא יועלו/);
    assert.match(parsed.notices[0] ?? "", /שורה 3 \(אוטומציה #2\): שדה המשתמשים/);
    const onlyFailed = parseAutomationsImportContent([csv.split("\n")[0], csv.split("\n")[2]].join("\n"), "automations.csv");
    assert.ok("error" in onlyFailed && onlyFailed.error === "invalidRow");
  });

  it("imports 'not seen for' triggers with a delay column", () => {
    const csv = [
      "index,trigger_type,action_type,users,rule_preview,action_preview,needs_review,delay",
      "6,הקריאה לא נראתה במשך,משתמשים שיותראו,עדן אבנעים,,עדן אבנעים,no,1 יום",
      "7,הקריאה לא נראתה במשך,משתמשים שיותראו,עדן אבנעים,,עדן אבנעים,no,",
    ].join("\n");
    const ok = parseAutomationsImportContent(csv.split("\n").slice(0, 2).join("\n"), "automations.csv");
    assert.ok(!("error" in ok), JSON.stringify(ok));
    assert.equal(ok.rows[0]?.triggerType, "task_not_opened_for");
    assert.equal(ok.rows[0]?.delayValue, 1);
    assert.equal(ok.rows[0]?.delayUnit, "day");
    const missing = parseAutomationsImportContent(csv, "automations.csv");
    assert.ok("error" in missing && missing.error === "invalidRow");
  });

  it("parses > hierarchy and uses action_preview for exported users", () => {
    const csv = [
      "index,trigger_type,priorities,buildings,categories,action_type,users,rule_preview,action_preview,hidden_values,needs_review",
      '4,נפתחת קריאה,כל עדיפות,בניין A,אחזקת שבר,משתמשים משוייכים,בחר משתמש,"בניין A>אחזקת שבר>חשמל, תאורה",ישראל ישראלי,,no',
    ].join("\n");
    const parsed = parseAutomationsImportContent(csv, "automations.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.deepEqual(parsed.rows[0]?.buildingNames, ["בניין A"]);
    assert.deepEqual(parsed.rows[0]?.categoryNames, ["אחזקת שבר"]);
    assert.deepEqual(parsed.rows[0]?.subcategoryNames, ["חשמל", "תאורה"]);
    assert.deepEqual(parsed.rows[0]?.userNames, ["ישראל ישראלי"]);
  });

  it("splits pipe-delimited users and subcategories from the scanner export", () => {
    const csv = [
      "index,trigger_type,buildings,categories,action_type,users,rule_preview,action_preview,needs_review",
      '1,נפתחת קריאה,בניין A,אחזקת שבר,משתמשים משוייכים,"סמיון קיפניס | רן אזולאי","בניין A>אחזקת שבר>חשמל | תאורה","סמיון קיפניס | רן אזולאי",no',
    ].join("\n");
    const parsed = parseAutomationsImportContent(csv, "automations.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.deepEqual(parsed.rows[0]?.userNames, ["סמיון קיפניס", "רן אזולאי"]);
    assert.deepEqual(parsed.rows[0]?.subcategoryNames, ["חשמל", "תאורה"]);
  });

  it("reads the path as category → subcategory when all buildings are selected", () => {
    const csv = [
      "index,trigger_type,buildings,categories,action_type,users,rule_preview,action_preview,needs_review",
      "4,נפתחת קריאה,כל בניין,,משתמשים משוייכים,יובל קורן,בקשות>כללי | כרטיסים ואישורי כניסה,יובל קורן,no",
      "5,נפתחת קריאה,כל בניין,בקשות,משתמשים משוייכים,יובל קורן,בקשות>כללי,יובל קורן,no",
    ].join("\n");
    const parsed = parseAutomationsImportContent(csv, "automations.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    for (const row of parsed.rows) {
      assert.deepEqual(row.buildingNames, []);
      assert.deepEqual(row.categoryNames, ["בקשות"]);
    }
    assert.deepEqual(parsed.rows[0]?.subcategoryNames, ["כללי", "כרטיסים ואישורי כניסה"]);
    assert.deepEqual(parsed.rows[1]?.subcategoryNames, ["כללי"]);
  });

  it("drops the category filter when 'אין קטגוריה' is selected", () => {
    const csv = [
      "index,trigger_type,buildings,categories,action_type,users,rule_preview,action_preview,needs_review",
      '14,נפתחת קריאה,"בניין A | בניין B","אחזקת שבר | אין קטגוריה",משתמשים שיותראו,סמיון קיפניס,"בניין A | בניין B>אחזקת שבר | אין קטגוריה",סמיון קיפניס,no',
    ].join("\n");
    const parsed = parseAutomationsImportContent(csv, "automations.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.equal(parsed.rows[0]?.incompleteReason, "");
    assert.deepEqual(parsed.rows[0]?.buildingNames, ["בניין A", "בניין B"]);
    assert.deepEqual(parsed.rows[0]?.categoryNames, []);
    assert.deepEqual(parsed.rows[0]?.subcategoryNames, []);
    assert.equal(parsed.rows[0]?.actionType, "notify_users");
  });

  it("rejects rows whose +N values were not exported", () => {
    const csv = [
      "index,trigger_type,action_type,rule_preview,action_preview,hidden_values,needs_review",
      "1,נפתחת קריאה,משתמשים משוייכים,בניין A>אחזקת שבר,ישראל,בבניין:+4,yes",
    ].join("\n");
    const parsed = parseAutomationsImportContent(csv, "automations.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    const resolved = resolveAutomationImportRows(parsed.rows, { buildings: [], categories: [], users: [] });
    assert.equal(resolved.ok, false);
    if (!resolved.ok) assert.match(resolved.message, /חסרים ערכים/);
  });

  it("resolves subcategories only under the resolved parent", () => {
    const csv = [
      "index,trigger_type,buildings,categories,action_type,users,rule_preview,action_preview,needs_review",
      "1,נפתחת קריאה,בניין A,אחזקת שבר,משתמשים משוייכים,ישראל,בניין A>אחזקת שבר>חשמל,ישראל,no",
    ].join("\n");
    const parsed = parseAutomationsImportContent(csv, "automations.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    const resolved = resolveAutomationImportRows(parsed.rows, {
      buildings: [{ id: "b1", name: "בניין A" }],
      categories: [
        { id: "c1", name: "אחזקת שבר", parentId: null },
        { id: "s1", name: "חשמל", parentId: "c1" },
        { id: "s2", name: "חשמל", parentId: "c2" },
      ],
      users: [{ id: "u1", name: "ישראל" }],
    });
    assert.ok(resolved.ok, JSON.stringify(resolved));
    assert.deepEqual(resolved.rows[0]?.subcategoryIds, ["s1"]);
  });

  it("imports 'time to handle' rows as set_due_at with a delay", () => {
    const csv = [
      "index,trigger_type,priorities,buildings,categories,action_type,users,rule_preview,action_preview,needs_review",
      "1,נפתחת קריאה,כל עדיפות,,כל קטגוריה,זמן לטיפול בקריאה,,,3 ימים,no",
      "2,נפתחת קריאה,כל עדיפות,,,זמן לטיפול בקריאה,,,12 שעות,no",
    ].join("\n");
    const parsed = parseAutomationsImportContent(csv, "automations.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.equal(parsed.rows.length, 2);
    assert.equal(parsed.rows[0]?.actionType, "set_due_at");
    assert.equal(parsed.rows[0]?.delayValue, 3);
    assert.equal(parsed.rows[0]?.delayUnit, "day");
    assert.deepEqual(parsed.rows[0]?.userNames, []);
    assert.equal(parsed.rows[1]?.delayUnit, "hour");
    const resolved = resolveAutomationImportRows(parsed.rows, { buildings: [], categories: [], users: [] });
    assert.ok(resolved.ok, JSON.stringify(resolved));
  });

  it("imports without unknown users and reports them as warnings", () => {
    const csv = [
      "index,trigger_type,action_type,users,rule_preview,action_preview",
      '1,נפתחת קריאה,משתמשים משוייכים,"Eli Golan | מיכאל גלוזמן",,"Eli Golan | מיכאל גלוזמן"',
      "2,נפתחת קריאה,משתמשים משוייכים,מיכאל גלוזמן,,מיכאל גלוזמן",
    ].join("\n");
    const parsed = parseAutomationsImportContent(csv, "automations.csv");
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    const resolved = resolveAutomationImportRows(parsed.rows, {
      buildings: [],
      categories: [],
      users: [{ id: "u1", name: "Eli Golan" }],
    });
    assert.ok(resolved.ok, JSON.stringify(resolved));
    assert.equal(resolved.rows.length, 1);
    assert.deepEqual(resolved.rows[0]?.userIds, ["u1"]);
    assert.match(resolved.rows[0]?.warnings[0] ?? "", /מיכאל גלוזמן/);
    assert.deepEqual(resolved.skipped.map((row) => row.rowNumber), [3]);
  });

  it("rejects a 'time to handle' row without a valid duration", () => {
    const csv = [
      "index,trigger_type,action_type,rule_preview,action_preview",
      "1,נפתחת קריאה,זמן לטיפול בקריאה,,ימים",
    ].join("\n");
    const parsed = parseAutomationsImportContent(csv, "automations.csv");
    assert.ok("error" in parsed);
  });
});
