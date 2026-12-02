// Contract tests for the fold settle effect (src/events/agent-settled/consolidate.ts).
//
// Spec: internal/done-wire-holdback-test-contract.md. The fold is a MECHANICAL
// settle effect: it rewrites the spec Inventory (promote non-conceded [holdback]
// rows, drop conceded ones), removes the conceded files from disk, merges the
// promoted files out of the holdback subdir (U3), and emits the settle status
// prompt. It runs before the loop reports done, so the loop cannot report green
// with an un-promoted holdback tier.
//
// node:fs is mocked (no real spec file on disk). The language config is the REAL
// one (go: holdbackSubdir "test/holdback", promptConsolidationStatus) — only the
// filesystem boundary is mocked.

import { describe, it, expect, vi, beforeEach } from "vitest";

const readFileSync = vi.fn();
const writeFileSync = vi.fn();
const rmSync = vi.fn();
const renameSync = vi.fn();
const existsSync = vi.fn();
const mkdirSync = vi.fn();

vi.mock("node:fs", () => ({
  readFileSync: (...args: unknown[]) => readFileSync(...args),
  writeFileSync: (...args: unknown[]) => writeFileSync(...args),
  rmSync: (...args: unknown[]) => rmSync(...args),
  renameSync: (...args: unknown[]) => renameSync(...args),
  existsSync: (...args: unknown[]) => existsSync(...args),
  mkdirSync: (...args: unknown[]) => mkdirSync(...args),
}));

import { consolidateEffect, runConsolidation } from "../../../src/events/agent-settled/consolidate";
import { getLanguageConfig } from "../../../src/languages";
import type { LoopState } from "../../../src/types";
import type { EventCtx } from "../../../src/events";
import type { MockExtensionAPI } from "../../__mocks__/@earendil-works/pi-coding-agent";
import { createMockExtensionAPI } from "../../__mocks__/@earendil-works/pi-coding-agent";

const go = getLanguageConfig("go");

const SPEC_WITH_HOLDBACK = [
  "## Inventory",
  "- `test/holdback/math.test.ts` [holdback]",
  "- `test/holdback/string.test.ts` [holdback]",
  "",
].join("\n");

const HOLDBACK_FILES = {
  "test/holdback/math.test.ts": 'describe("math", () => { it("adds", () => {}); });',
  "test/holdback/string.test.ts": 'describe("strings", () => { it("reverses", () => {}); });',
};

function makeState(overrides: Partial<LoopState> = {}): LoopState {
  return {
    phase: "C",
    round: 1,
    specPath: "SPEC.md",
    language: "go",
    buildTool: "go",
    maxA: 3,
    maxNegotiate: 3,
    maxB: 5,
    maxC: 3,
    maxDispute: 3,
    maxTurnsPerPhase: 5,
    coverageThreshold: 80,
    gateTimeoutSec: 60,
    disputeCount: 0,
    turnsThisPhase: 0,
    lastProposal: "",
    lastPhase: "C",
    justTransitioned: false,
    negotiateReprompted: false,
    dispute: { status: "none", resolvedFailures: [] },
    ...overrides,
  } as LoopState;
}

function makeCtx(): EventCtx {
  return {
    ui: { notify: vi.fn(), setStatus: vi.fn() },
    sessionManager: { getEntries: () => [] },
    cwd: "/repo",
  };
}

function pi(): MockExtensionAPI {
  return createMockExtensionAPI() as unknown as MockExtensionAPI;
}

beforeEach(() => {
  readFileSync.mockReset();
  writeFileSync.mockReset();
  rmSync.mockReset();
  renameSync.mockReset();
  existsSync.mockReset(); // default: no destination exists → moves proceed
  mkdirSync.mockReset();
});

describe("consolidateEffect — fold at settle", () => {
  it("reads the spec, folds it, and writes the folded spec back", () => {
    readFileSync.mockReturnValue(SPEC_WITH_HOLDBACK);
    const res = consolidateEffect({
      state: makeState(),
      ctx: makeCtx(),
      pi: pi(),
      debug: vi.fn(),
      lang: go,
      holdbackFiles: HOLDBACK_FILES,
    });
    // The spec was read from disk.
    expect(readFileSync).toHaveBeenCalledWith("SPEC.md", expect.anything());
    // The folded spec was written back.
    expect(writeFileSync).toHaveBeenCalledWith("SPEC.md", expect.not.stringContaining("[holdback]"));
    const written = writeFileSync.mock.calls[0][1] as string;
    expect(written).toContain("`test/holdback/math.test.ts` [visible]");
    expect(res.promoted).toBeGreaterThan(0);
  });

  it("emits the fold status prompt via the language's promptConsolidationStatus", () => {
    readFileSync.mockReturnValue(SPEC_WITH_HOLDBACK);
    const ctx = makeCtx();
    consolidateEffect({
      state: makeState(),
      ctx,
      pi: pi(),
      debug: vi.fn(),
      lang: go,
      holdbackFiles: HOLDBACK_FILES,
    });
    expect(ctx.ui.setStatus).toHaveBeenCalledWith("loop", expect.stringContaining("holdback test(s) promoted"));
  });

  it("is idempotent: a second fold over the folded spec folds nothing", () => {
    readFileSync.mockReturnValueOnce(SPEC_WITH_HOLDBACK);
    readFileSync.mockReturnValueOnce("[visible] folded spec");
    writeFileSync.mockImplementation((_p, content: string) => content);
    const first = runConsolidation({
      state: makeState(),
      ctx: makeCtx(),
      pi: pi(),
      debug: vi.fn(),
      lang: go,
      holdbackFiles: HOLDBACK_FILES,
    });
    expect(first.promoted).toBeGreaterThan(0);
    renameSync.mockReset();
    rmSync.mockReset();
    const second = runConsolidation({
      state: makeState(),
      ctx: makeCtx(),
      pi: pi(),
      debug: vi.fn(),
      lang: go,
      holdbackFiles: HOLDBACK_FILES,
    });
    expect(second.promoted).toBe(0);
    expect(second.dropped).toBe(0);
    // No files moved or removed on the second run.
    expect(renameSync).not.toHaveBeenCalled();
    expect(rmSync).not.toHaveBeenCalled();
  });
});

describe("drop-concede via the effect (reliability crux)", () => {
  it("drops the conceded file (removed from disk + spec) and promotes the rest", () => {
    readFileSync.mockReturnValue(SPEC_WITH_HOLDBACK);
    const state = makeState({
      dispute: { status: "none", resolvedFailures: [{ test: "strings", subtest: "reverses", output: "x" }] },
    });
    consolidateEffect({
      state,
      ctx: makeCtx(),
      pi: pi(),
      debug: vi.fn(),
      lang: go,
      holdbackFiles: HOLDBACK_FILES,
    });
    // The conceded file's row is gone from the written spec.
    expect(writeFileSync).toHaveBeenCalled();
    const written = writeFileSync.mock.calls[0][1] as string;
    expect(written).not.toContain("string.test.ts");
    expect(written).toContain("`test/holdback/math.test.ts` [visible]");
    // The conceded file is removed from disk, joined against the workspace root.
    const removedPaths = rmSync.mock.calls.map((c) => c[0]);
    expect(removedPaths).toContain("/repo/test/holdback/string.test.ts");
  });

  it("maps the conceded test to its file by test+subtest, not by guess", () => {
    const spec = [
      "## Inventory",
      "- `test/holdback/a.test.ts` [holdback]",
      "- `test/holdback/b.test.ts` [holdback]",
      "",
    ].join("\n");
    const files = {
      "test/holdback/a.test.ts": 'describe("suite", () => { it("edge", () => {}); });',
      "test/holdback/b.test.ts": 'describe("suite", () => { it("other", () => {}); });',
    };
    readFileSync.mockReturnValue(spec);
    const state = makeState({
      dispute: { status: "none", resolvedFailures: [{ test: "suite", subtest: "edge", output: "x" }] },
    });
    consolidateEffect({
      state,
      ctx: makeCtx(),
      pi: pi(),
      debug: vi.fn(),
      lang: go,
      holdbackFiles: files,
    });
    expect(writeFileSync).toHaveBeenCalled();
    const written = writeFileSync.mock.calls[0][1] as string;
    expect(written).not.toContain("a.test.ts");
    expect(written).toContain("`test/holdback/b.test.ts` [visible]");
  });
});

describe("deadlock fix (Phase C not blocked)", () => {
  it("removes the conceded holdback file so it can't block settlement or be enshrined", () => {
    // A conceded holdback test is mis-specified; if left on disk it would fail
    // Phase C and deadlock the loop. The fold's defensive drop removes it.
    readFileSync.mockReturnValue(SPEC_WITH_HOLDBACK);
    const state = makeState({
      dispute: { status: "none", resolvedFailures: [{ test: "strings", subtest: "reverses", output: "x" }] },
    });
    const res = consolidateEffect({
      state,
      ctx: makeCtx(),
      pi: pi(),
      debug: vi.fn(),
      lang: go,
      holdbackFiles: HOLDBACK_FILES,
    });
    expect(res.dropped).toBe(1);
    const removedPaths = rmSync.mock.calls.map((c) => c[0]);
    expect(removedPaths).toContain("/repo/test/holdback/string.test.ts");
    // The folded spec is clean: no holdback tier remains.
    const written = writeFileSync.mock.calls[0][1] as string;
    expect(written).not.toContain("[holdback]");
  });
});

// U3 — physical merge: promoted files move out of the holdback subdir to their
// canonical location; the subdir is removed when the moves empty it and left
// intact otherwise.
describe("U3 — physical merge (settle effect)", () => {
  it("moves each promoted file to its canonical location and removes the emptied subdir", () => {
    readFileSync.mockReturnValue(SPEC_WITH_HOLDBACK);
    const ctx = makeCtx();
    const res = consolidateEffect({
      state: makeState(),
      ctx,
      pi: pi(),
      debug: vi.fn(),
      lang: go,
      holdbackFiles: HOLDBACK_FILES,
    });
    expect(res.merged).toBe(true);
    // Both promoted files moved, joined against the workspace root.
    const moves = renameSync.mock.calls.map((c) => [c[0], c[1]]);
    expect(moves).toContainEqual(["/repo/test/holdback/math.test.ts", "/repo/math.test.ts"]);
    expect(moves).toContainEqual(["/repo/test/holdback/string.test.ts", "/repo/string.test.ts"]);
    // The emptied holdback subdir was removed (non-recursive rm — it was empty).
    expect(rmSync).toHaveBeenCalledWith("/repo/test/holdback");
    // The status line reports the merge.
    expect(ctx.ui.setStatus).toHaveBeenCalledWith("loop", expect.stringContaining("holdback subdir merged"));
  });

  it("leaves a non-empty subdir intact (the subdir rm fails) — status reports retained, no throw", () => {
    readFileSync.mockReturnValue(SPEC_WITH_HOLDBACK);
    const ctx = makeCtx();
    rmSync.mockImplementation((p: string) => {
      if (p === "/repo/test/holdback") throw new Error("ENOTEMPTY: directory not empty");
    });
    const res = consolidateEffect({
      state: makeState(),
      ctx,
      pi: pi(),
      debug: vi.fn(),
      lang: go,
      holdbackFiles: HOLDBACK_FILES,
    });
    // Files moved, but the subdir survived (it still holds files).
    expect(renameSync).toHaveBeenCalled();
    expect(res.merged).toBe(false);
    expect(ctx.ui.setStatus).toHaveBeenCalledWith("loop", expect.stringContaining("holdback subdir retained"));
  });

  it("a collision at the destination keeps the visible file and the holdback copy", () => {
    readFileSync.mockReturnValue(SPEC_WITH_HOLDBACK);
    // A visible file already occupies the canonical location of math.test.ts.
    existsSync.mockImplementation((p: string) => p === "/repo/math.test.ts");
    // The kept holdback copy leaves the subdir non-empty → the subdir rm fails.
    rmSync.mockImplementation((p: string) => {
      if (p === "/repo/test/holdback") throw new Error("ENOTEMPTY: directory not empty");
    });
    const res = consolidateEffect({
      state: makeState(),
      ctx: makeCtx(),
      pi: pi(),
      debug: vi.fn(),
      lang: go,
      holdbackFiles: HOLDBACK_FILES,
    });
    // The math file was NOT moved (no overwrite); the string file was.
    const moves = renameSync.mock.calls.map((c) => c[0]);
    expect(moves).not.toContain("/repo/test/holdback/math.test.ts");
    expect(moves).toContain("/repo/test/holdback/string.test.ts");
    // The subdir still holds the kept copy → retained, not merged.
    expect(res.merged).toBe(false);
  });

  it("does not move files that were not promoted", () => {
    // Concede both files: nothing is promoted, nothing moves.
    readFileSync.mockReturnValue(SPEC_WITH_HOLDBACK);
    const state = makeState({
      dispute: {
        status: "none",
        resolvedFailures: [
          { test: "math", subtest: "adds", output: "" },
          { test: "strings", subtest: "reverses", output: "" },
        ],
      },
    });
    const res = consolidateEffect({
      state,
      ctx: makeCtx(),
      pi: pi(),
      debug: vi.fn(),
      lang: go,
      holdbackFiles: HOLDBACK_FILES,
    });
    expect(res.dropped).toBe(2);
    expect(renameSync).not.toHaveBeenCalled();
    // The drops removed the two files — the subdir itself was never touched.
    const removed = rmSync.mock.calls.map((c) => c[0]);
    expect(removed).toContain("/repo/test/holdback/math.test.ts");
    expect(removed).toContain("/repo/test/holdback/string.test.ts");
    expect(removed).not.toContain("/repo/test/holdback");
    expect(res.merged).toBe(false);
  });
});

// A two-tier spec with untagged Inventory rows is unverifiable: the fold cannot
// tell which untagged files belong to the withheld tier. It flags (does not
// block) — the fold still does its best with the tagged rows.
describe("untagged Inventory flag (unverifiable-default rule)", () => {
  it("warns when a two-tier spec has untagged rows", () => {
    const spec = [
      "## Inventory",
      "- `test/holdback/math.test.ts` [holdback]",
      "- `test/stray.test.ts`",
      "",
    ].join("\n");
    readFileSync.mockReturnValue(spec);
    const ctx = makeCtx();
    const debug = vi.fn();
    consolidateEffect({
      state: makeState(),
      ctx,
      pi: pi(),
      debug,
      lang: go,
      holdbackFiles: { "test/holdback/math.test.ts": 'describe("math", () => {});' },
    });
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("test/stray.test.ts"), "warning");
    expect(debug).toHaveBeenCalledWith(expect.stringContaining("test/stray.test.ts"));
  });

  it("does not warn for a single-tier spec (no [holdback] rows)", () => {
    const spec = "## Inventory\n- `test/a.test.ts`\n";
    readFileSync.mockReturnValue(spec);
    const ctx = makeCtx();
    consolidateEffect({
      state: makeState(),
      ctx,
      pi: pi(),
      debug: vi.fn(),
      lang: go,
    });
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });
});
