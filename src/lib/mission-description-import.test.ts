import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { describe, it } from "node:test";
import {
  matchMissionForDescription,
  parseMissionDescriptionsImportContent,
} from "./mission-description-import";

const CSV = `"#","מזהה","שם","תדירות","בניינים","ריצה הבאה","תיאור"
1,"a","בדיקת ניקוזים","חודשית","בניין A","1/1/27, 0:00","בדיקה ויזואלית
שורה שנייה"
2,"b","ללא תיאור","חודשית","בניין A","",""
3,"c","בדיקת ניקוזים","חודשית","בניין B","","תיאור ב"
`;

describe("mission description import", () => {
  it("reads description, building and next run (multi-line cells kept)", () => {
    const parsed = parseMissionDescriptionsImportContent(CSV, "x.csv");
    assert.ok("rows" in parsed);
    if (!("rows" in parsed)) return;
    assert.equal(parsed.rows.length, 2);
    assert.equal(parsed.rows[0]!.description, "בדיקה ויזואלית\nשורה שנייה");
    assert.deepEqual(parsed.rows[0]!.buildings, ["בניין A"]);
    assert.equal(parsed.rows[0]!.nextRun, "2027-01-01");
    assert.equal((parseMissionDescriptionsImportContent("שם,תיאור,ריצה הבאה\nx,,\"27/12/26, 0:00\"\n", "x.csv") as { rows: { nextRun: string | null }[] }).rows[0]?.nextRun, "2026-12-27");
    assert.equal(parsed.rows[1]!.nextRun, null);
  });

  it("requires the title and description columns", () => {
    const parsed = parseMissionDescriptionsImportContent("שם,בניינים\nx,y\n", "x.csv");
    assert.ok("error" in parsed);
  });

  it("matches same-titled missions by building, each once", () => {
    const targets = [
      { id: "1", title: "בדיקת ניקוזים", buildingName: "בניין A" },
      { id: "2", title: "בדיקת ניקוזים", buildingName: "בניין B" },
    ];
    const claimed = new Set<string>();
    const b = matchMissionForDescription({ title: "בדיקת ניקוזים", buildings: ["בניין B"] }, targets, claimed);
    assert.equal(b?.id, "2");
    claimed.add("2");
    const a = matchMissionForDescription({ title: "בדיקת ניקוזים", buildings: ["בניין A"] }, targets, claimed);
    assert.equal(a?.id, "1");
    claimed.add("1");
    assert.equal(matchMissionForDescription({ title: "בדיקת ניקוזים", buildings: ["בניין A"] }, targets, claimed), null);
  });

  it("parses the real Visitt export when present", () => {
    const path = "/Users/zloof/Documents/משימות - 21_12_26.csv";
    if (!existsSync(path)) return;
    const parsed = parseMissionDescriptionsImportContent(readFileSync(path, "utf8"), "m.csv");
    assert.ok("rows" in parsed);
    if (!("rows" in parsed)) return;
    assert.equal(parsed.rows.length, 18);
    assert.ok(parsed.rows.some((row) => row.description.includes("יש לבדוק את הדברים הבאים")));
    assert.equal(parsed.rows.find((r) => r.title === "בדיקת חדר חשמל")?.nextRun, "2026-12-22");
  });
});
