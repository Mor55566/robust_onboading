import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { planTaskCategories, type CategoryNode } from "./task-category-tree";

function plan(pairs: [string, string][], existing: CategoryNode[] = []) {
  let next = 0;
  const result = planTaskCategories({
    rows: pairs.map(([category, subcategory], index) => ({
      rowNumber: index,
      category,
      subcategory,
    })),
    existing,
    newId: () => `new-${++next}`,
  });
  const all = [...existing, ...result.create].map((node) => ({
    ...node,
    parentId:
      result.reparent.find((r) => r.id === node.id)?.parentId ?? node.parentId,
  }));
  const path = (id: string | null | undefined): string => {
    const node = all.find((n) => n.id === id);
    if (!node) return "";
    return node.parentId ? `${path(node.parentId)}>${node.name}` : node.name;
  };
  return {
    ...result,
    paths: pairs.map((_, index) => path(result.categoryIdByRow.get(index))),
  };
}

describe("planTaskCategories", () => {
  it("creates one parent with its subcategories under it", () => {
    const result = plan([
      ["אחזקת שבר", "אינסטלציה"],
      ["אחזקת שבר", "תאורה"],
      ["אחזקת שבר", ""],
    ]);
    assert.deepEqual(result.paths, [
      "אחזקת שבר>אינסטלציה",
      "אחזקת שבר>תאורה",
      "אחזקת שבר",
    ]);
    assert.equal(result.create.length, 3);
  });

  it("keeps same-named subcategories of different parents apart", () => {
    const result = plan([
      ["א", "כללי"],
      ["ב", "כללי"],
    ]);
    assert.deepEqual(result.paths, ["א>כללי", "ב>כללי"]);
  });

  it("reuses the existing tree, including deeper levels", () => {
    const result = plan(
      [
        ["א", "ג"],
        ["", "ג"],
      ],
      [
        { id: "a", name: "א", parentId: null },
        { id: "b", name: "ב", parentId: "a" },
        { id: "c", name: "ג", parentId: "b" },
      ],
    );
    assert.deepEqual(result.paths, ["א>ב>ג", "א>ב>ג"]);
    assert.equal(result.create.length, 0);
  });

  it("moves a flat category under its parent", () => {
    const result = plan(
      [["א", "ב"]],
      [{ id: "b", name: "ב", parentId: null }],
    );
    assert.deepEqual(result.reparent, [{ id: "b", parentId: "new-1" }]);
    assert.deepEqual(result.paths, ["א>ב"]);
  });

  it("leaves a flat category alone when the parent is ambiguous", () => {
    const result = plan(
      [
        ["א", "כללי"],
        ["ב", "כללי"],
      ],
      [{ id: "g", name: "כללי", parentId: null }],
    );
    assert.equal(result.reparent.length, 0);
    assert.deepEqual(result.paths, ["א>כללי", "ב>כללי"]);
  });

  it("treats a repeated name as a single category", () => {
    assert.deepEqual(plan([["א", "א"]]).paths, ["א"]);
  });
});
