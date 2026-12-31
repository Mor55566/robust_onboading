import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { planMissingFileTags } from "./file-import";

describe("planMissingFileTags", () => {
  it("creates each unknown tag of the complex once", () => {
    const missing = planMissingFileTags({
      rows: [{ tag: "חוזים, ביטוח" }, { tag: "ביטוח;חוזים" }, { tag: "" }],
      complexId: "c1",
      existing: [
        { id: "t1", complex_id: "c1", name: "חוזים" },
        { id: "t2", complex_id: "c2", name: "ביטוח" },
      ],
    });
    assert.deepEqual(
      missing.map((tag) => [tag.complex_id, tag.name, tag.color]),
      [["c1", "ביטוח", "#3b82f6"]],
    );
  });
});
