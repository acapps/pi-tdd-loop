// U1 contract test: spec Inventory tag validation.
//
// Spec: internal/wire-holdback-test-contract.md. Every Inventory row is tagged
// [visible] or [holdback]; an untagged row is rejected/flagged (the fold can't
// decide promote vs. drop otherwise). STUB validation — fails until implemented.

import { describe, it, expect } from "vitest";
import { validateInventoryTags, countHoldbackRows } from "../src/spec-inventory";

const TAGGED = [
  "## Inventory",
  "- `test/a.test.ts` [visible]",
  "- `test/b.test.ts` [holdback]",
  "",
].join("\n");

const UNTAGGED = [
  "## Inventory",
  "- `test/a.test.ts`",
  "- `test/b.test.ts` [holdback]",
  "",
].join("\n");

describe("validateInventoryTags", () => {
  it("accepts a fully-tagged Inventory", () => {
    expect(validateInventoryTags(TAGGED)).toBeNull();
  });

  it("flags an Inventory row that lacks a [visible]/[holdback] tag", () => {
    const err = validateInventoryTags(UNTAGGED);
    expect(err).not.toBeNull();
    expect(err).toContain("a.test.ts");
  });
});

describe("countHoldbackRows (wire-holdback-tier-accountability)", () => {
  it("counts [holdback] rows in the Inventory section", () => {
    const spec = "# s\n\n## Inventory\n\n- `src/a.ts` [visible]\n- `test/holdback/x.test.ts` [holdback]\n";
    expect(countHoldbackRows(spec)).toBe(1);
  });

  it("returns 0 for an Inventory section without [holdback] rows", () => {
    const spec = "# s\n\n## Inventory\n\n- `src/a.ts` [visible]\n";
    expect(countHoldbackRows(spec)).toBe(0);
  });

  it("returns null when there is no ## Inventory section", () => {
    expect(countHoldbackRows("# s\n\n## Problem\n\nnothing here\n")).toBeNull();
  });

  it("counts a table-form [holdback] cell (substring scan pin)", () => {
    const spec = "## Inventory\n\n| `test/holdback/x.test.ts` | [holdback] |\n";
    expect(countHoldbackRows(spec)).toBe(1);
  });

  it("does not count [holdback] mentions outside the Inventory section", () => {
    const spec = "## Notes\n\n[holdback] mentioned in prose.\n\n## Inventory\n\n- `a.ts` [visible]\n";
    expect(countHoldbackRows(spec)).toBe(0);
  });
});
