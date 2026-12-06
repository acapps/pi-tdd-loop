// --- consolidate (settle effect) ---
// The mechanical settle effect that folds the Tester's two-tier contract into
// one visible contract. It rewrites the spec Inventory (promote non-conceded
// [holdback] rows, drop conceded ones), removes the conceded files from disk,
// merges the promoted files out of the holdback subdir (U3), and emits the
// fold status prompt. Runs before the loop reports done, so the loop cannot
// report green with an un-promoted holdback tier.
//
// Spec: internal/done-wire-holdback-test-contract.md. Row 5 (the fold) + U3
// (physical merge tidiness).

import {
  readFileSync,
  writeFileSync,
  rmSync,
  renameSync,
  mkdirSync,
  existsSync,
} from "node:fs";
import { join, dirname } from "node:path";
import type { DisputeState } from "../../types";
import type { LanguageConfig } from "../../languages";
import { validateInventoryTags } from "../../spec-inventory";
import {
  consolidate as pureConsolidate,
  planHoldbackMerge,
  type ConsolidateResult as FoldResult,
} from "../../fold";

// Matches a [holdback] Inventory row:  - `test/holdback/x.test.ts` [holdback]
const HOLDBACK_ROW = /^- `([^`]+)`\s*\[holdback\]/;

export interface ConsolidateInput {
  state: { specPath: string; dispute?: DisputeState };
  ctx: {
    ui: {
      notify: (message: string, level: string) => void;
      setStatus: (scope: string, status: string) => void;
    };
    cwd: string;
  };
  pi: unknown;
  debug: (msg: string) => void;
  lang: LanguageConfig;
  holdbackFiles?: Record<string, string>;
}

export interface ConsolidateResult {
  promoted: number;
  dropped: number;
  merged: boolean;
}

/**
 * Read the holdback files' contents from disk (keyed by path). Used only when
 * the caller does not supply holdbackFiles. The fold's test→file mapping needs
 * the file contents to concede by test+subtest.
 *
 * Exported (wire-holdback-tier-accountability U1): the gate handler attributes
 * Phase B/C failures to the holdback tier with the same read + content match.
 */
export function readHoldbackFiles(specText: string, cwd: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const line of specText.split("\n")) {
    const m = line.match(HOLDBACK_ROW);
    if (!m) continue;
    const path = m[1];
    try {
      files[path] = readFileSync(join(cwd, path), "utf-8");
    } catch {
      // File missing on disk — skip it; the fold still folds the Inventory.
    }
  }
  return files;
}

/**
 * U3 physical merge: move each promoted file from the holdback subdir to its
 * canonical location, then remove the subdir if the moves emptied it.
 *   - A collision at the destination keeps the visible file and the holdback
 *     copy stays in the subdir (never overwrite a visible-contract file).
 *   - rmSync without { recursive } removes only an empty dir — a subdir that
 *     still holds files (collision, or files outside the Inventory) is left
 *     intact (the throw is caught).
 * Returns true when the subdir was removed (files moved out AND it emptied);
 * the status line reports the subdir as retained otherwise.
 */
function mergeHoldbackSubdir(
  promotedFiles: string[],
  subdir: string,
  cwd: string,
  debug: (msg: string) => void,
): boolean {
  let moved = false;
  for (const { from, to } of planHoldbackMerge(promotedFiles, subdir)) {
    const fromPath = join(cwd, from);
    const toPath = join(cwd, to);
    if (existsSync(toPath)) {
      debug(`Merge: ${to} already exists — keeping the holdback copy at ${from}`);
      continue;
    }
    mkdirSync(dirname(toPath), { recursive: true });
    renameSync(fromPath, toPath);
    moved = true;
  }
  if (!moved) return false;
  try {
    rmSync(join(cwd, subdir));
    return true;
  } catch {
    debug(`Merge: ${subdir} still holds files — subdir retained`);
    return false;
  }
}

/**
 * Run the fold: read the spec, fold it, write the folded spec back, remove the
 * conceded files from disk, merge the promoted files out of the holdback
 * subdir, and emit the fold status prompt.
 */
export function runConsolidation(input: ConsolidateInput): ConsolidateResult {
  const { state, ctx, debug, lang, holdbackFiles } = input;
  const subdir = lang.holdbackSubdir;
  const cwd = ctx.cwd;

  const specText = readFileSync(state.specPath, "utf-8");
  const files = holdbackFiles ?? readHoldbackFiles(specText, cwd);
  const resolvedFailures = state.dispute?.resolvedFailures ?? [];

  const result: FoldResult = pureConsolidate({
    specText,
    holdbackFiles: files,
    resolvedFailures,
  });

  let merged = false;

  // Only touch disk, status, and the debug trace when something actually
  // folded. A run with no holdback tier is a no-op: leave the visible contract,
  // its status line, and the debug trace untouched so it never perturbs the
  // existing settle path.
  if (result.promoted > 0 || result.dropped > 0) {
    // Rewrite the visible contract (promote + drop) back onto disk.
    writeFileSync(state.specPath, result.specText);

    // Defensive drop: remove every conceded holdback file so a mis-specified
    // test can neither block the Phase C gate nor be enshrined in the contract.
    for (const file of result.droppedFiles) {
      rmSync(join(cwd, file));
    }

    // U3: merge the promoted files out of the holdback subdir.
    merged = mergeHoldbackSubdir(result.promotedFiles, subdir, cwd, debug);

    ctx.ui.setStatus("loop", lang.prompts.promptConsolidationStatus(result.promoted, result.dropped, merged));
    debug(`Fold: ${result.promoted} promoted, ${result.dropped} dropped${merged ? ", holdback subdir merged" : ""}`);
  }

  // A two-tier spec with untagged Inventory rows is unverifiable: the fold
  // cannot tell which untagged files belong to the withheld tier. Flag it —
  // the fold itself already did its best with the tagged rows.
  const tagError = validateInventoryTags(specText);
  if (tagError && /\[holdback\]/.test(specText)) {
    ctx.ui.notify(tagError, "warning");
    debug(`Fold: ${tagError}`);
  }

  return { promoted: result.promoted, dropped: result.dropped, merged };
}

/** Settle-effect entry point — the fold at settle. */
export function consolidateEffect(input: ConsolidateInput): ConsolidateResult {
  return runConsolidation(input);
}
