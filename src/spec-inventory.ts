// --- spec-inventory ---
// Inventory tag validation for the two-tier contract.
//
// Spec: internal/wire-holdback-test-contract.md. Every Inventory row is tagged
// [visible] or [holdback]; the fold decides promote vs. drop from the tag, so an
// untagged Inventory row is rejected/flagged.
//
// parseInventory (src/scope-check.ts) extracts backtick-quoted Inventory paths
// but does NOT validate the [visible]/[holdback] tag — this module owns that
// check.

// Shared with src/fold.ts (imported there): an Inventory row is a backtick-
// quoted path with an optional [visible]/[holdback] tag, e.g.
//   - `test/a.test.ts` [visible]
//   - `test/b.test.ts`
export const INVENTORY_ROW = /^-\s*`([^`]+)`\s*(?:\[([^\]]+)\])?/;

/**
 * Validate that every Inventory row is tagged [visible] or [holdback].
 * Returns null when all rows are tagged, or an error message naming the first
 * untagged row's path otherwise.
 */
export function validateInventoryTags(specText: string): string | null {
  for (const line of specText.split("\n")) {
    const m = line.match(INVENTORY_ROW);
    if (!m) continue;
    const path = m[1];
    const tag = m[2];
    if (tag !== "visible" && tag !== "holdback") {
      return `Inventory row for ${path} is not tagged [visible] or [holdback].`;
    }
  }
  return null;
}

/**
 * Count [holdback] rows in the spec's ## Inventory section
 * (wire-holdback-tier-accountability).
 * Returns null when the spec has no ## Inventory section — the check skips,
 * the same safe default as parseInventory for doc-only specs. A section that
 * exists but declares no [holdback] rows returns 0 (the gate finding).
 *
 * Counts any Inventory-section line containing the substring `[holdback]` —
 * deliberately broader than the row-shaped INVENTORY_ROW regex, so table-form
 * Inventory cells are counted too: the empty-tier gate must never block a spec
 * that did declare the tier in a shape the row regex can't parse.
 */
export function countHoldbackRows(specText: string): number | null {
  const lines = specText.split("\n");
  let inInventory = false;
  let count = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s+Inventory\b/i.test(trimmed)) {
      inInventory = true;
      continue;
    }
    if (inInventory && /^##\s+/i.test(trimmed)) break; // next section
    if (inInventory && trimmed.includes("[holdback]")) count++;
  }
  return inInventory ? count : null;
}
