import assert from "node:assert/strict";
import { test } from "node:test";
import { BUILDING_EXPORT_SCRIPT } from "@/lib/building-export-script";
import { parseBuildingsImportContent, planBuildingsImport } from "@/lib/building-import";

test("parses names and optional addresses, ignoring blank lines", () => {
  const parsed = parseBuildingsImportContent(
    '\uFEFFname,address\r\n"AT&T",\r\n\r\n"G.E.","Main 1, TLV"',
    "buildings.csv",
  );
  assert.deepEqual(parsed, {
    rows: [
      { rowNumber: 2, name: "AT&T", address: "" },
      { rowNumber: 4, name: "G.E.", address: "Main 1, TLV" },
    ],
  });
});

test("skips names that already exist or repeat in the file", () => {
  const plan = planBuildingsImport([{ name: "amex" }, { name: "BMC" }, { name: "bmc " }], ["AMEX"]);
  assert.deepEqual(plan.map((item) => item.isNew), [false, true, false]);
});

test("export script collects a virtualized list in full", async () => {
  const names = ["כל הבניינים", ...Array.from({ length: 64 }, (_, i) => `B${i + 1}`)];
  const scroller = {
    top: 0,
    clientHeight: 300,
    scrollHeight: names.length * 32,
    get scrollTop() {
      return this.top;
    },
    set scrollTop(value: number) {
      this.top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight));
    },
  };
  // Only the rows in view are in the DOM, like the real list.
  const renderedRows = () => {
    const first = Math.floor(scroller.scrollTop / 32);
    return names.slice(first, first + 12).map((name, offset) => ({
      getAttribute: () => String(first + offset),
      querySelector: () => ({ textContent: name }),
    }));
  };
  const menu = {
    querySelector: (selector: string) => (selector.includes("combobox-list") ? scroller : null),
    querySelectorAll: renderedRows,
  };
  let csv: Blob | undefined;
  const document = {
    querySelector: () => menu,
    createElement: () => ({ click() {}, remove() {} }),
    body: { appendChild() {} },
  };
  const URLStub = {
    createObjectURL: (blob: Blob) => {
      csv = blob;
      return "blob:x";
    },
    revokeObjectURL() {},
  };
  const run = new Function(
    "document", "URL", "setTimeout", "console",
    `return ${BUILDING_EXPORT_SCRIPT.trim().replace(/;$/, "")}`,
  );
  await run(document, URLStub, (fn: () => void) => queueMicrotask(fn), {
    log() {}, table() {}, error: (message: string) => assert.fail(message),
  });

  const parsed = parseBuildingsImportContent(await csv!.text(), "buildings.csv");
  assert.ok("rows" in parsed);
  assert.deepEqual(parsed.rows.map((row) => row.name), names.slice(1));
});
