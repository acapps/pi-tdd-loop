// Contract tests for the fold's PURE core (src/fold.ts).
//
// Spec: internal/wire-holdback-test-contract.md. The fold is the mechanical
// settle step: promote every non-conceded [holdback] Inventory row to
// [visible], drop every conceded one (matched by test+subtest → file), and
// (U3) merge the promoted files out of the holdback subdir. This module is the
// pure, I/O-free core so it is hermetic to test. STUB bodies — these fail until
// the Writer implements the fold.

import { describe, it, expect } from "vitest";
import {
  promoteHoldback,
  dropConceded,
  consolidate,
  canonicalHoldbackTarget,
  planHoldbackMerge,
  fileForConcededTest,
  attributeHoldbackFailures,
} from "../src/fold";

// A spec Inventory with two holdback rows.
const SPEC_WITH_HOLDBACK = [
  "## Inventory",
  "- `test/holdback/math.test.ts` [holdback]",
  "- `test/holdback/string.test.ts` [holdback]",
  "",
].join("\n");

// Holdback file contents, keyed by path. The mapping from a conceded test to
// its defining file is derived from these contents.
const HOLDBACK_FILES = {
  "test/holdback/math.test.ts": 'describe("math", () => { it("adds", () => {}); });',
  "test/holdback/string.test.ts": 'describe("strings", () => { it("reverses", () => {}); });',
};

describe("promoteHoldback", () => {
  it("flips every [holdback] row to [visible] and counts them", () => {
    const { specText, promoted } = promoteHoldback(SPEC_WITH_HOLDBACK);
    expect(promoted).toBe(2);
    expect(specText).not.toContain("[holdback]");
    expect(specText).toContain("`test/holdback/math.test.ts` [visible]");
    expect(specText).toContain("`test/holdback/string.test.ts` [visible]");
  });

  it("is a no-op when there are no holdback rows", () => {
    const { specText, promoted } = promoteHoldback("## Inventory\n- `a.test.ts` [visible]");
    expect(promoted).toBe(0);
    expect(specText).toBe("## Inventory\n- `a.test.ts` [visible]");
  });

  it("is a no-op on an empty spec", () => {
    const { specText, promoted } = promoteHoldback("");
    expect(promoted).toBe(0);
    expect(specText).toBe("");
  });
});

describe("dropConceded", () => {
  it("removes the conceded files' rows and counts them", () => {
    const { specText, promoted } = dropConceded(
      SPEC_WITH_HOLDBACK,
      ["test/holdback/string.test.ts"],
    );
    expect(promoted).toBe(1);
    expect(specText).not.toContain("string.test.ts");
    expect(specText).toContain("`test/holdback/math.test.ts` [holdback]");
  });
});

describe("consolidate (promote + drop + test→file mapping)", () => {
  it("promotes the non-conceded file and drops the conceded one", () => {
    const result = consolidate({
      specText: SPEC_WITH_HOLDBACK,
      holdbackFiles: HOLDBACK_FILES,
      resolvedFailures: [{ test: "strings", subtest: "reverses", output: "expected 1" }],
    });
    // The conceded test "strings/reverses" lives in string.test.ts → dropped.
    expect(result.droppedFiles).toEqual(["test/holdback/string.test.ts"]);
    // The other file is promoted.
    expect(result.promotedFiles).toEqual(["test/holdback/math.test.ts"]);
    expect(result.promoted).toBe(1);
    expect(result.dropped).toBe(1);
    // Folded spec: promoted row is [visible], conceded row is gone.
    expect(result.specText).toContain("`test/holdback/math.test.ts` [visible]");
    expect(result.specText).not.toContain("string.test.ts");
  });

  it("maps the conceded test to its file by test+subtest, not by guess", () => {
    // Two files both contain "it"; the subtest disambiguates which file.
    const files = {
      "test/holdback/a.test.ts": 'describe("suite", () => { it("edge", () => {}); });',
      "test/holdback/b.test.ts": 'describe("suite", () => { it("other", () => {}); });',
    };
    const result = consolidate({
      specText: [
        "## Inventory",
        "- `test/holdback/a.test.ts` [holdback]",
        "- `test/holdback/b.test.ts` [holdback]",
        "",
      ].join("\n"),
      holdbackFiles: files,
      resolvedFailures: [{ test: "suite", subtest: "edge", output: "boom" }],
    });
    expect(result.droppedFiles).toEqual(["test/holdback/a.test.ts"]);
    expect(result.promotedFiles).toEqual(["test/holdback/b.test.ts"]);
  });

  it("is idempotent: a second run over the folded spec folds nothing", () => {
    const first = consolidate({
      specText: SPEC_WITH_HOLDBACK,
      holdbackFiles: HOLDBACK_FILES,
      resolvedFailures: [{ test: "strings", subtest: "reverses", output: "x" }],
    });
    expect(first.promoted).toBeGreaterThan(0);
    const second = consolidate({
      specText: first.specText,
      holdbackFiles: HOLDBACK_FILES,
      resolvedFailures: [],
    });
    expect(second.promoted).toBe(0);
    expect(second.dropped).toBe(0);
  });

  it("promotes a single holdback file when nothing is conceded", () => {
    const result = consolidate({
      specText: "## Inventory\n- `test/holdback/only.test.ts` [holdback]\n",
      holdbackFiles: { "test/holdback/only.test.ts": 'describe("x", () => { it("y", () => {}); });' },
      resolvedFailures: [],
    });
    expect(result.promoted).toBe(1);
    expect(result.dropped).toBe(0);
    expect(result.promotedFiles).toEqual(["test/holdback/only.test.ts"]);
    expect(result.specText).toContain("`test/holdback/only.test.ts` [visible]");
  });

  it("is a no-op on empty inputs", () => {
    const result = consolidate({
      specText: "",
      holdbackFiles: {},
      resolvedFailures: [],
    });
    expect(result.promoted).toBe(0);
    expect(result.dropped).toBe(0);
    expect(result.promotedFiles).toEqual([]);
    expect(result.droppedFiles).toEqual([]);
  });
});

describe("U3 — canonicalHoldbackTarget", () => {
  it("derives a canonical test-tree location, not the holdback path", () => {
    const target = canonicalHoldbackTarget("test/holdback/string.test.ts", "test/holdback");
    expect(target).not.toBe("test/holdback/string.test.ts");
    expect(target).not.toContain("holdback");
    expect(target).not.toBe("");
  });
});

describe("consolidate — mapping edges", () => {
  it("promotes (not drops) a holdback file when no recorded failure maps to it", () => {
    const result = consolidate({
      specText: SPEC_WITH_HOLDBACK,
      holdbackFiles: HOLDBACK_FILES,
      // "nope" appears in neither holdback file → nothing is conceded.
      resolvedFailures: [{ test: "adds", subtest: "nope", output: "" }],
    });
    expect(result.dropped).toBe(0);
    expect(result.promoted).toBe(2);
    expect(result.droppedFiles).toEqual([]);
    expect(result.specText).not.toContain("[holdback]");
  });

  it("maps an empty-subtest failure to the file whose contents contain the test", () => {
    const result = consolidate({
      specText: SPEC_WITH_HOLDBACK,
      holdbackFiles: HOLDBACK_FILES,
      resolvedFailures: [{ test: "adds", subtest: "", output: "" }],
    });
    expect(result.dropped).toBe(1);
    expect(result.droppedFiles).toEqual(["test/holdback/math.test.ts"]);
    expect(result.promoted).toBe(1);
  });

  it("returns null from fileForConcededTest when no file content matches", () => {
    expect(fileForConcededTest("adds", "nope", HOLDBACK_FILES)).toBeNull();
  });

  it("resolves the test to the first matching file when several files mention both names", () => {
    const spec = [
      "## Inventory",
      "- `test/holdback/first.test.ts` [holdback]",
      "- `test/holdback/second.test.ts` [holdback]",
      "",
    ].join("\n");
    const files = {
      "test/holdback/first.test.ts": 'it("adds", () => { edge(); });',
      "test/holdback/second.test.ts": 'it("adds", () => { edge(); });',
    };
    const result = consolidate({
      specText: spec,
      holdbackFiles: files,
      resolvedFailures: [{ test: "adds", subtest: "edge", output: "" }],
    });
    expect(result.droppedFiles).toEqual(["test/holdback/first.test.ts"]);
    expect(result.promoted).toBe(1);
  });

  it("leaves [visible] and untagged rows untouched", () => {
    const spec = "## Inventory\n- `a.test.ts` [visible]\n- `b.test.ts`\n- `test/holdback/c.test.ts` [holdback]\n";
    const result = consolidate({ specText: spec });
    expect(result.specText).toContain("- `a.test.ts` [visible]");
    expect(result.specText).toContain("- `b.test.ts`");
    expect(result.specText).toContain("- `test/holdback/c.test.ts` [visible]");
    expect(result.promoted).toBe(1);
    expect(result.dropped).toBe(0);
  });
});

describe("canonicalHoldbackTarget — fallbacks", () => {
  it("strips the holdback subdir prefix", () => {
    expect(canonicalHoldbackTarget("test/holdback/math.test.ts", "test/holdback")).toBe("math.test.ts");
  });

  it("falls back to the basename when the file is not under the subdir", () => {
    expect(canonicalHoldbackTarget("test/math.test.ts", "test/holdback")).toBe("math.test.ts");
  });

  it("returns the file itself when it has no directory", () => {
    expect(canonicalHoldbackTarget("math.test.ts", "test/holdback")).toBe("math.test.ts");
  });

  it("falls back to the basename when the subdir is empty", () => {
    expect(canonicalHoldbackTarget("test/math.test.ts", "")).toBe("math.test.ts");
  });
});

describe("U3 — planHoldbackMerge", () => {
  it("plans one move per promoted file under the subdir, to its canonical location", () => {
    const plan = planHoldbackMerge(
      ["test/holdback/math.test.ts", "test/holdback/string.test.ts"],
      "test/holdback",
    );
    expect(plan).toEqual([
      { from: "test/holdback/math.test.ts", to: "math.test.ts" },
      { from: "test/holdback/string.test.ts", to: "string.test.ts" },
    ]);
  });

  it("skips files outside the subdir (no holdback origin — no move), including a prefixed sibling dir", () => {
    // "test/holdback-extra" starts with "test/holdback" — the boundary must be
    // the directory separator, not a raw prefix.
    const plan = planHoldbackMerge(
      ["test/math.test.ts", "test/holdback-extra/x.test.ts", "test/holdback/a.test.ts"],
      "test/holdback",
    );
    expect(plan).toEqual([{ from: "test/holdback/a.test.ts", to: "a.test.ts" }]);
  });

  it("plans nothing with an empty subdir", () => {
    expect(planHoldbackMerge(["test/holdback/a.test.ts"], "")).toEqual([]);
  });

  it("plans nothing when nothing was promoted", () => {
    expect(planHoldbackMerge([], "test/holdback")).toEqual([]);
  });
});

describe("attributeHoldbackFailures (wire-holdback-tier-accountability U1)", () => {
  const files = {
    "test/holdback/a.test.ts": 'describe("suite", () => { it("adds numbers", () => { it("handles negative inputs", () => {}); }); });',
    "test/holdback/b.test.ts": 'describe("suite", () => { it("reverses strings", () => {}); });',
  };

  it("counts a failure whose test+subtest both appear in a holdback file", () => {
    const failures = [{ test: "adds numbers", subtest: "handles negative inputs", output: "boom" }];
    expect(attributeHoldbackFailures(failures, files)).toBe(1);
  });

  it("counts 0 when no failure matches", () => {
    const failures = [{ test: "unrelated test", subtest: "nope", output: "boom" }];
    expect(attributeHoldbackFailures(failures, files)).toBe(0);
  });

  it("counts 0 for an empty failure list", () => {
    expect(attributeHoldbackFailures([], files)).toBe(0);
  });

  it("counts a failure once even when it matches two files", () => {
    const dup = {
      "test/holdback/a.test.ts": 'it("same name", () => {});',
      "test/holdback/b.test.ts": 'it("same name", () => {});',
    };
    const failures = [{ test: "same name", subtest: "same name", output: "boom" }];
    expect(attributeHoldbackFailures(failures, dup)).toBe(1);
  });

  it("counts 0 when no holdback files were read", () => {
    const failures = [{ test: "adds numbers", subtest: "handles negative inputs", output: "boom" }];
    expect(attributeHoldbackFailures(failures, {})).toBe(0);
  });
});
