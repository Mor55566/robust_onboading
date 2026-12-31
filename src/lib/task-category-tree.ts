import { normalizeLookup } from "./task-import";

export type CategoryNode = {
  id: string;
  name: string;
  parentId: string | null;
};

/**
 * Builds the category tree from the calls file's "קטגוריה" / "תת קטגוריה"
 * columns: which categories to create (parents before their children), which
 * existing parent-less ones to move under a parent, and each row's category.
 */
export function planTaskCategories(options: {
  rows: { rowNumber: number; category: string; subcategory: string }[];
  existing: CategoryNode[];
  newId: () => string;
}): {
  create: CategoryNode[];
  reparent: { id: string; parentId: string }[];
  categoryIdByRow: Map<number, string>;
} {
  const nodes = options.existing.map((node) => ({ ...node }));
  const create: CategoryNode[] = [];
  const reparent: { id: string; parentId: string }[] = [];
  const categoryIdByRow = new Map<number, string>();

  const rows = options.rows.map((row) => {
    const category = row.category.trim();
    const subcategory = row.subcategory.trim();
    const categoryKey = normalizeLookup(category);
    const subcategoryKey = normalizeLookup(subcategory);
    return {
      rowNumber: row.rowNumber,
      category,
      categoryKey,
      // "X / X" is one category, not a category under itself.
      subcategory: subcategoryKey === categoryKey ? "" : subcategory,
      subcategoryKey: subcategoryKey === categoryKey ? "" : subcategoryKey,
    };
  });

  const parentKeys = new Set(rows.map((row) => row.categoryKey));
  const parentsBySubcategory = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!row.categoryKey || !row.subcategoryKey) continue;
    const parents = parentsBySubcategory.get(row.subcategoryKey) ?? new Set();
    parentsBySubcategory.set(row.subcategoryKey, parents.add(row.categoryKey));
  }

  const named = (key: string) =>
    nodes.filter((node) => normalizeLookup(node.name) === key);
  const topLevelFirst = (key: string) => {
    const matches = named(key);
    return matches.find((node) => !node.parentId) ?? matches[0];
  };
  const isUnder = (node: CategoryNode, ancestorId: string) => {
    const seen = new Set<string>();
    let parentId = node.parentId;
    while (parentId && !seen.has(parentId)) {
      if (parentId === ancestorId) return true;
      seen.add(parentId);
      parentId = nodes.find((n) => n.id === parentId)?.parentId ?? null;
    }
    return false;
  };
  const add = (name: string, parentId: string | null) => {
    const node = { id: options.newId(), name, parentId };
    nodes.push(node);
    create.push({ ...node });
    return node;
  };

  // Rows naming both come first, so a name that appears elsewhere with only
  // one of the two columns lands in the tree instead of a second flat copy.
  const bothFirst = [...rows].sort(
    (a, b) =>
      Number(!(a.categoryKey && a.subcategoryKey)) -
      Number(!(b.categoryKey && b.subcategoryKey)),
  );

  for (const row of bothFirst) {
    let node: CategoryNode | undefined;
    if (row.categoryKey && row.subcategoryKey) {
      const parent = topLevelFirst(row.categoryKey) ?? add(row.category, null);
      const matches = named(row.subcategoryKey);
      node = matches.find((match) => isUnder(match, parent.id));
      if (!node) {
        // A flat category left by an earlier upload is moved under its
        // parent, but only when the file leaves no doubt which parent.
        const orphan = matches.find(
          (match) =>
            !match.parentId &&
            !parentKeys.has(row.subcategoryKey) &&
            parentsBySubcategory.get(row.subcategoryKey)?.size === 1 &&
            !nodes.some((n) => n.parentId === match.id),
        );
        if (orphan) {
          orphan.parentId = parent.id;
          reparent.push({ id: orphan.id, parentId: parent.id });
          node = orphan;
        } else {
          node = add(row.subcategory, parent.id);
        }
      }
    } else if (row.subcategoryKey) {
      node = named(row.subcategoryKey)[0] ?? add(row.subcategory, null);
    } else if (row.categoryKey) {
      node = topLevelFirst(row.categoryKey) ?? add(row.category, null);
    }
    if (node) categoryIdByRow.set(row.rowNumber, node.id);
  }

  return { create, reparent, categoryIdByRow };
}
