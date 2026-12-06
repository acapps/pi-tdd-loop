# wire-holdback-tier-accountability

> **Unit seams.** One capability, two seams, land in order: **U1** is measurement
> (metrics + attribution, additive, no gate behavior change); **U2** is the
> enforcement (Phase A empty-tier gate + doc rule). Each is green on its own.
> U1 changes only what the loop *reports*; U2 changes what the loop *blocks on*.

## Problem

Verified current state as of writing (baseline: `npx vitest run` — 72 files,
1979 tests, all green):

- The two-tier contract is implemented (`internal/done-wire-holdback-test-contract.md`,
  commit 9810134): the Tester writes a **visible** tier and a **holdback** tier
  (`holdbackSubdir` per language, pinned in `test/languages/holdback-contract.test.ts`:
  go/typescript `test/holdback`, java `src/test/java/holdback`), Inventory rows are
  tagged `[visible]`/`[holdback]` (`INVENTORY_ROW` + `validateInventoryTags` in
  `src/spec-inventory.ts`), and the fold (`src/fold.ts` pure core,
  `src/events/agent-settled/consolidate.ts` effect) promotes/drops at settle.
- **Nothing measures the holdback tier.** `LoopMetrics` (`src/metrics.ts`) counts
  gate runs, compile/test fails, disputes raised/conceded/defended, files written —
  but nothing distinguishes a *holdback* failure from any other failure, and
  `formatReport` has no holdback line. The one signal that would tell the Tester
  whether their withheld tier is doing its job (did it surface? was it conceded?)
  is invisible.
- **Nothing requires a holdback tier to exist.** The Phase A gate has a zero-test
  check (`gate.newTestFiles === 0` → retry, `computeTransition` in
  `src/transitions.ts`), but a spec whose Inventory declares zero `[holdback]`
  rows sails through: the loop reports green having graded the Writer only on
  tests the Writer could see. The incentive the two-tier design exists to create —
  Tester writes a fair but uncovering holdout, Writer is held to it unseen — has no
  enforcement and no feedback.
- **The mapping machinery already exists.** `fileForConcededTest` (`src/fold.ts`)
  maps a failing test+subtest to its holdback file by content match
  (`content.includes(test) && content.includes(subtest)`); `readHoldbackFiles`
  (`src/events/agent-settled/consolidate.ts`, currently module-private) reads the
  spec's `[holdback]` rows into `{path: contents}`. Attribution of gate failures to
  the holdback tier is the same match, run against `gate.failures` instead of
  `resolvedFailures`.
- **The retry machinery already exists.** `RETRY_PROMPTS.TESTER_ZERO_TEST_RETRY`
  (`src/constants.ts`) → `buildRetryPrompt` case (`src/events/agent-settled/prompts.ts`)
  → `lang.prompts.promptTesterZeroTestRetry()` (per-language text in
  `src/languages/{go,typescript,java}.ts`). A second Phase A gate finding is a
  copy of this pattern.
- Gap, in one line: the holdback tier is executed, folded, and dropped — but never
  **counted, attributed, or required**.

Observed motivation (author's report, not a repo artifact): in a downstream tool
with true test separation, held-back tests failing *after* the implementor's code
lands is the common case, and each failure burns an implementor fix-cycle. The
loop needs to see that pattern (metrics) and needs the Tester to take the tier
seriously (a gate with teeth), or the tier degrades to theater — one token test, or
none.

## Target

One paragraph: the shape after. The loop **counts** the holdback tier: Phase A
settle records how many `[holdback]` rows the spec declares; Phase B/C gates
attribute their failures to holdback files (content match, same semantics as the
fold's concede mapping); the settle fold records promoted/dropped; the completion
report grows one line — `Holdback: N declared, M gate failures, P promoted, D
dropped`. And the loop **requires** the tier: a Phase A gate with zero
`[holdback]` Inventory rows retries the Tester with a prompt naming the finding
(mirroring the zero-test check exactly — same retry budget, same escalation, same
negotiate escape hatch). A spec with no parseable `## Inventory` section skips the
check (same safe default as the scope check). `docs/spec-authoring.md` gains the
authoring rule that makes the tier worth having: holdback assertions must state
observable behavior, because the failure output *is* the reveal channel. No gate
command changes, no dispute changes, no fold changes, no production behavior
changes beyond the two above.

## Interface

### `src/metrics.ts`

`LoopMetrics` gains four **optional** fields (optional because `LoopMetrics` is
constructed by `makeMetrics` in `test/metrics.test.ts` and `defaultMetrics` in
`test/golden/fixtures.ts`; optional keeps both valid without edits — precedent:
`endTime?` / `durationMs?` on the same interface):

```ts
// Holdback tier metrics (U1). Optional: specs without a holdback tier, and
// pre-change fixtures, leave them undefined.
holdbackDeclared?: number;   // [holdback] Inventory rows at Phase A settle
holdbackFailures?: number;   // gate failures attributed to holdback files (Phase B/C)
holdbackPromoted?: number;   // fold: rows flipped to [visible]
holdbackDropped?: number;    // fold: conceded rows dropped
```

`GateLike` gains one optional field:

```ts
export interface GateLike {
  compile: boolean;
  allPassed: boolean;
  coverage: number;
  failures: FailingTest[];
  holdbackFailures?: number;  // failures attributed to the holdback tier
}
```

`accumulateGate` — when `gate.holdbackFailures` is defined, add it:
`metrics.holdbackFailures = (metrics.holdbackFailures ?? 0) + gate.holdbackFailures`.
Undefined leaves the field untouched (a spec without attribution never shows a
number).

New accumulator, same file, same style as `accumulateDispute`:

```ts
export function accumulateHoldbackFold(
  metrics: LoopMetrics,
  fold: { promoted: number; dropped: number },
): void {
  metrics.holdbackPromoted = fold.promoted;
  metrics.holdbackDropped = fold.dropped;
}
```

(Assignment, not accumulation: the fold runs once per settle path; a double-run
fold is a no-op returning zeros and would not overwrite — see Behavior row 6.)

`formatReport` gains one line, appended after the Disputes line and before the
Duration line, emitted only when `m.holdbackDeclared !== undefined`:

```ts
`  Holdback: ${m.holdbackDeclared ?? 0} declared, ${m.holdbackFailures ?? 0} gate failures, ${m.holdbackPromoted ?? 0} promoted, ${m.holdbackDropped ?? 0} dropped`
```

### `src/fold.ts`

New pure export, beside `fileForConcededTest` (shares its matching semantics —
see Quirks):

```ts
/**
 * Count gate failures attributable to the holdback tier: a failure matches when
 * some holdback file's contents contain BOTH its test name and its subtest name
 * (same match as fileForConcededTest).
 */
export function attributeHoldbackFailures(
  failures: FailingTest[],
  holdbackFiles: Record<string, string>,
): number
```

### `src/events/agent-settled/consolidate.ts`

`readHoldbackFiles` changes from module-private to **exported** (signature
unchanged: `(specText: string, cwd: string) => Record<string, string>`). No
behavior change — the fold calls it exactly as before; the gate handler (U1) and
its tests import it. Export-only change.

### `src/spec-inventory.ts`

New pure export:

```ts
/**
 * Count [holdback] rows in the spec's ## Inventory section.
 * Returns null when the spec has no ## Inventory section (the check skips —
 * same safe default as parseInventory for doc-only specs). A section that
 * exists but declares no [holdback] rows returns 0 (the gate finding).
 *
 * Counts any Inventory-section line containing the substring `[holdback]` —
 * deliberately broader than the row-shaped INVENTORY_ROW regex, so table-form
 * Inventory cells are counted too (the gate must not block a spec that did
 * declare the tier in a shape the row regex can't parse).
 */
export function countHoldbackRows(specText: string): number | null
```

Implementation shape (order-pinned): scan lines; `/^##\s+Inventory\b/i` opens the
section; a following `/^##\s+/i` line closes it; inside, count lines whose
trimmed text contains `[holdback]`. Return `inInventory ? count : null`.

### `src/types.ts`

`GateResult` gains two optional fields (precedent: `newTestFiles?` — set by the
handler, absent when the check could not run; the transition treats absent as
"proceed"):

```ts
holdbackFiles?: number;        // Phase A: count of [holdback] Inventory rows (null-check skipped → undefined)
holdbackFailureCount?: number; // Phase B/C: gate failures attributed to holdback files
```

### `src/constants.ts` / `src/languages/*` / `src/generic-prompts.ts` / `src/events/agent-settled/prompts.ts`

- `RETRY_PROMPTS` gains `TESTER_HOLDBACK_EMPTY_RETRY: "tester_holdback_empty_retry"`
  (sits beside `TESTER_ZERO_TEST_RETRY`).
- `LanguageConfig.prompts` gains
  `promptTesterHoldbackEmptyRetry: (holdbackSubdir: string) => string;`
  (field shape precedent: `promptTesterHoldback: (holdbackSubdir: string) => string`
  in `src/languages/index.ts`). Each of `go.ts` / `typescript.ts` / `java.ts`
  wires it to the generic function, exactly as `promptTesterHoldback` is wired.
- `src/generic-prompts.ts` gains, in the two-tier holdback section (beside
  `promptTesterHoldback`):

```ts
export function promptTesterHoldbackEmptyRetry(holdbackSubdir: string): string {
  return `Phase A gate: the spec's ## Inventory declares no [holdback] rows — the withheld tier is empty.

You are the TESTER. The visible tier is the Writer's contract; the holdback tier is the pre-committed holdout that measures whether the implementation generalizes beyond the tests the Writer can see.

Write the withheld tier into ${holdbackSubdir}, and tag every row [holdback] in the spec's ## Inventory. Each assertion must state observable behavior: a holdback failure reaches the Writer through the dispute path as behavior, so an assertion that fails without stating what was expected cannot be fixed.

If the spec genuinely requires no holdback tier, do not stop — raise it via negotiate_propose so the decision is on the record before the loop burns its retry budget.

When the holdback files are written and tagged, stop producing tool calls.`;
}
```

- `buildRetryPrompt` (`src/events/agent-settled/prompts.ts`) gains one case,
  after the `TESTER_ZERO_TEST_RETRY` case:

```ts
case RETRY_PROMPTS.TESTER_HOLDBACK_EMPTY_RETRY:
  return lang.prompts.promptTesterHoldbackEmptyRetry(lang.holdbackSubdir);
```

## Behavior

### U1 — gate handler wiring (`src/events/agent-settled/gate-transition.ts`)

Both additions sit inside `handleGateTransition`, in the existing sequence. Order
pins (first-match-wins matters only between the two Phase A reads; both run
unconditionally within their guard):

| # | Where (anchor) | Condition | Action |
|---|---|---|---|
| 1 | inside the existing `if (gate && phase === "A" && gate.compile)` zero-test block, after `gate.newTestFiles` is set | `readSpecForScopeCheck(gateCwd, state.specPath)` returns text (non-null); `countHoldbackRows(text)` returns non-null | `gate.holdbackFiles = count`; if `getLiveMetrics()` exists and `metrics.holdbackDeclared === undefined`, set `metrics.holdbackDeclared = count` (first green Phase A gate wins — later A retries don't overwrite); `debug` line: `` `Phase A holdback check: ${count} [holdback] row(s) declared` `` |
| 2 | same guard | `countHoldbackRows` returns `null` (no `## Inventory` section, or spec unreadable → `readSpecForScopeCheck` returned null) | leave `gate.holdbackFiles` undefined; `debug` `Phase A holdback check: skipped (no parseable Inventory)` |
| 3 | after the dispute-exclusion block, before the `Accumulate gate metrics` block | `gate && (phase === "B" \|\| phase === "C") && gate.failures.length > 0` and the spec text contains `[holdback]` (substring test on `readSpecForScopeCheck(gateCwd, state.specPath) ?? ""`) | `const files = readHoldbackFiles(specText, gateCwd)`; `const n = attributeHoldbackFailures(gate.failures, files)`; when `n > 0`: `gate.holdbackFailureCount = n`; `debug` `` `Holdback attribution: ${n} of ${gate.failures.length} failure(s) in the withheld tier` `` |
| 4 | the existing `accumulateGate` call | unchanged shape | pass `holdbackFailures: gate.holdbackFailureCount` in the `GateLike` literal (undefined when attribution didn't run) |
| 5 | `applyDoneEffect` (`src/events/agent-settled/effect-applicator.ts`), the `runConsolidation({ state, ctx, pi, debug, lang })` call | fold did not throw | capture the result; when `getLiveMetrics()` exists, `accumulateHoldbackFold(metrics, result)`. On the existing throw path (escalate), nothing is accumulated — a failed fold reports no numbers rather than wrong ones. |

Attribution counts **failures**, not files, and runs **after** dispute exclusion —
it counts what the transition actually sees. A conceded holdback failure is
counted once (at the red gate that surfaced it) and then excluded from later
Phase B gates by `excludeResolvedDisputeFailures`; it is not double-counted.

### U2 — Phase A empty-tier gate (`src/transitions.ts`)

`computeTransition`, inside the `state.phase === "A" && gate.compile` branch,
**after** the existing zero-test check, before the `advanceToNegotiate` return:

| # | Condition | Result |
|---|---|---|
| 1 | `gate.newTestFiles === 0` | existing zero-test behavior — unchanged, and it **wins** (first-match-wins: a round with neither tests nor holdback retries for tests first) |
| 2 | `gate.holdbackFiles === 0` and `state.round < state.maxA` | `{ state: incrementRound(state), effect: retryEffect(state, RETRY_PROMPTS.TESTER_HOLDBACK_EMPTY_RETRY) }` — byte-for-byte the zero-test shape |
| 3 | `gate.holdbackFiles === 0` and `state.round >= state.maxA` | `{ state: escalateTo(state, "A"), effect: escalatedEffect("A") }` |
| 4 | `gate.holdbackFiles` undefined (check skipped: no Inventory, unreadable spec, git-less scaffold) or `> 0` | existing `advanceToNegotiate` return — unchanged |

### U2 — doc rule (`docs/spec-authoring.md`)

The two-tier bullet in the template's Inventory section gains the authoring rule
(appended to the existing bullet, not a new section): holdback assertions must
state observable behavior (the failure output is the Writer's only reveal — an
assertion that fails without stating the expectation is unfixable), and the tier
should cover behavior the visible tier does not (boundaries, error paths, invalid
input), because overlap with the visible tier measures nothing new.

### Side-effect contract

- UI: one new `debug` line per Phase A gate (row 1/2) and per attributed red
  B/C gate (row 3). **No new `notify` calls** — the report line is the user-facing
  surface; the retry prompt is the agent-facing surface.
- State mutations: `metrics.holdbackDeclared` (once, first green A gate),
  `metrics.holdbackFailures` (additive), `metrics.holdbackPromoted/Dropped` (set
  at fold). No `LoopState` fields — nothing new persists across reload; a
  restored session re-derives from the next gate/fold (same stance as the
  existing metrics: the singleton is run-scoped, `initLiveMetrics` at `/loop`
  start).
- Disk reads: `readSpecForScopeCheck` on every Phase A green gate and every red
  B/C gate with failures (both already happen elsewhere in the same handler for
  B/C; Phase A adds one small file read per green A gate). Holdback file reads
  only when the spec declares `[holdback]` and failures exist.
- Persistence: `LoopMetrics` is not persisted (module singleton; golden/e2e build
  theirs from mock data). `GateResult` is transient. No saved-shape change.

### Quirks list (current behavior, do not fix)

- `attributeHoldbackFailures` and `readHoldbackFiles` match **row-shaped**
  Inventory lines (`HOLDBACK_ROW` regex) — a table-form Inventory's holdback rows
  are invisible to attribution, so B/C attribution undercounts for table-form
  specs. The fold has the same limitation today. `countHoldbackRows` (U2's gate)
  deliberately does NOT share it (substring scan) so the gate never blocks a spec
  that declared the tier in any shape; the measurement asymmetry is accepted.
- `fileForConcededTest` semantics carry over verbatim: `content.includes(test)
  && content.includes(subtest)` — an empty `subtest` matches any holdback file
  containing the test name. Same match as the fold; do not tighten it here.
- Attribution counts a failure against **every** holdback file it matches but
  returns the failure count once (first-match-per-failure via the Set-free count
  loop shape of `attributeHoldbackFailures`: count each failure at most once).

### Intended shifts

- `accumulateGate` callers other than `gate-transition.ts`: none in `src/`
  (grep: `accumulateGate` is called only in `gate-transition.ts`; golden/e2e
  build `LoopMetrics` directly). The optional field keeps every existing call
  valid — before/after: existing calls pass no `holdbackFailures`, field stays
  undefined, report line behavior unchanged for them only if `holdbackDeclared`
  is also undefined (it will be — nothing else sets it).
- Golden scoreboard (`test/golden/score.ts`): consumes `LoopMetrics` but reads
  none of the new fields — scores unchanged. Intended: holdback metrics are
  *reported*, not *scored*, in this unit.
- A live `/loop` run on a spec whose Inventory has no `[holdback]` rows now
  blocks at Phase A where it previously advanced. That is the feature. The
  escape hatch is the negotiate path named in the retry prompt (the zero-test
  precedent, `promptTesterZeroTestRetry`).

### Ownership

| Behavior | Module | Asserting test file |
|---|---|---|
| holdback metric fields + accumulators + report line | `src/metrics.ts` | `test/metrics.test.ts` |
| failure→holdback-file attribution (pure) | `src/fold.ts` | `test/fold.test.ts` |
| `[holdback]` row counting (pure) | `src/spec-inventory.ts` | `test/spec-authoring-holdback.test.ts` |
| gate handler wiring (declared count, attribution, GateLike pass-through) | `src/events/agent-settled/gate-transition.ts` | `test/events/agent-settled/gate-transition.test.ts` |
| fold-result accumulation at done | `src/events/agent-settled/effect-applicator.ts` | `test/events/agent-settled/effect-applicator.test.ts` |
| empty-tier retry/escalate branch | `src/transitions.ts` | `test/transitions.test.ts` |
| retry prompt routing + per-language text | `src/events/agent-settled/prompts.ts`, `src/languages/*` | `test/languages/holdback-contract.test.ts` + existing prompt-routing tests |

## Inventory

**U1:**
- `src/metrics.ts` — 4 optional `LoopMetrics` fields, 1 optional `GateLike` field,
  `accumulateGate` additive branch, new `accumulateHoldbackFold`, one
  `formatReport` line. (No imports added — `FailingTest` not needed here.)
- `src/fold.ts` — new export `attributeHoldbackFailures`. Imports: none added
  (`FailingTest` already imported).
- `src/spec-inventory.ts` — new export `countHoldbackRows` (moved here from the
  U2 list at implementation time: U1's declared-count wiring consumes it, and
  it is a pure function — landing it in U1 keeps each seam green on its own).
  No imports added.
- `src/events/agent-settled/consolidate.ts` — `readHoldbackFiles` gains `export`.
  No import changes.
- `src/events/agent-settled/gate-transition.ts` — imports: `readHoldbackFiles`
  added to the existing `./consolidate` import (new import line — no existing
  consolidate import); `attributeHoldbackFailures` added to imports (new: from
  `../../fold`); `countHoldbackRows` added from `../../spec-inventory` (new).
  Call sites: rows 1–4 of the U1 table.
- `src/events/agent-settled/effect-applicator.ts` — import `accumulateHoldbackFold`
  added to the existing `../../metrics` import; `runConsolidation` result captured
  and accumulated.
- `src/types.ts` — 2 optional `GateResult` fields.

**U2:**
- `src/types.ts` — (same file, `holdbackFiles?` / `holdbackFailureCount?` land
  here in U1's types change; U2 adds no type changes — the fields are consumed,
  not redefined. If U1 lands first, U2 touches `src/types.ts` zero times.)
- `src/transitions.ts` — one branch in the Phase A block. Imports: none added
  (`RETRY_PROMPTS` already imported).
- `src/constants.ts` — one `RETRY_PROMPTS` key.
- `src/generic-prompts.ts` — `promptTesterHoldbackEmptyRetry`.
- `src/languages/index.ts` — one field on `LanguageConfig.prompts`.
- `src/languages/go.ts`, `src/languages/typescript.ts`, `src/languages/java.ts` —
  one wiring line each (3 files, last is java.ts).
- `src/events/agent-settled/prompts.ts` — one `buildRetryPrompt` case.
- `docs/spec-authoring.md` — one sentence appended to the two-tier Inventory bullet.

Completeness proof: `grep -rn "holdback" src/ --include="*.ts" -l` after both
units returns exactly: `generic-prompts.ts`, `languages/{go,typescript,java,index}.ts`,
`events/before-agent.ts`, `events/agent-settled/{prompts,consolidate}.ts`,
`events/agent-settled/effect-applicator.ts`*, `events/agent-settled/gate-transition.ts`*,
`fold.ts`*, `metrics.ts`*, `spec-inventory.ts`, `transitions.ts`*, `types.ts`*,
`constants.ts`*, `scope-check.ts` (comment only). (* = touched by this spec.)

## Test Strategy

- Baseline: 1979/1979 passing, 72 files (`npx vitest run`, at time of writing).
  No stub-era tests among the files touched.
- Per-test dispositions: **all existing tests kept, none rewritten, none
  removed.** Mechanism for the fixture files that construct `LoopMetrics`
  (`makeMetrics` in `test/metrics.test.ts`, `defaultMetrics`/`makeMetrics` in
  `test/golden/fixtures.ts`): the new fields are optional, so the object literals
  stay valid untouched.
- New tests (one per pinned behavior):
  - `test/metrics.test.ts`: `accumulateGate` adds `holdbackFailures` when present
    and leaves the field undefined when absent; `accumulateHoldbackFold` sets
    both fields; `formatReport` includes the Holdback line verbatim when
    `holdbackDeclared` is set, and omits it when undefined; the line makes the
    report 7 lines. (6 tests)
  - `test/fold.test.ts`: `attributeHoldbackFailures` — matching failure counts 1;
    non-matching counts 0; empty `failures` returns 0; a failure matching two
    files still counts once; empty holdback-files record counts 0. (5 tests)
  - `test/spec-authoring-holdback.test.ts`: `countHoldbackRows` — counts N tagged
    rows; returns 0 for an Inventory section without tags; returns null with no
    Inventory section; counts a `[holdback]` tag inside a table-form row (the
    substring-scan pin); ignores `[holdback]` mentions outside the section.
    (5 tests)
  - `test/transitions.test.ts`: Phase A + `holdbackFiles === 0` → retry with
    `TESTER_HOLDBACK_EMPTY_RETRY` (round incremented); at `maxA` → escalate to A;
    `holdbackFiles` undefined → advances to negotiate (unchanged);
    `newTestFiles === 0` **and** `holdbackFiles === 0` → the zero-test retry wins
    (order pin); `holdbackFiles > 0` → advances unchanged. (5 tests)
  - `test/events/agent-settled/gate-transition.test.ts`: Phase A green sets
    `gate.holdbackFiles` and `metrics.holdbackDeclared` (first gate wins over a
    second A gate); skip when no parseable Inventory; red Phase B gate with a
    holdback-matching failure sets `gate.holdbackFailureCount` and passes it into
    `accumulateGate`; non-matching failures leave it undefined; Phase A does not
    attribute. (6 tests)
  - `test/events/agent-settled/effect-applicator.test.ts`: done effect with a
    fold result accumulates `holdbackPromoted/Dropped`; the throw path
    (escalation) accumulates nothing; `buildRetryPrompt` routes
    `TESTER_HOLDBACK_EMPTY_RETRY` to `promptTesterHoldbackEmptyRetry(holdbackSubdir)`. (3 tests)
  - `test/languages/holdback-contract.test.ts`: each language's
    `promptTesterHoldbackEmptyRetry(subdir)` contains the subdir, the "no
    [holdback] rows" finding, and the `negotiate_propose` escape hatch (one test
    per property, looped over the three languages). (2 tests)
- Untouched: `src/gates.ts`, `src/scope-check.ts` (behavior),
  `src/tools/dispute.ts`, `src/fold.ts`'s existing exports — the gate command,
  dispute lifecycle, and fold semantics are not this unit's. Mechanism: the new
  code calls into them, they do not call into it (except the `export` keyword on
  `readHoldbackFiles`).
- Test-side ripple (found during implementation, recorded as finding #5):
  `test/events/agent-settled/{gate-transition,index,effect-applicator}.test.ts`
  mock the consolidate module wholesale; once `gate-transition.ts` imports
  `readHoldbackFiles` from it, those factories must keep the binding alive
  (gate-transition stubs it; the other two spread `importOriginal`).
  `test/events/agent-settled/deliver-advance-prompt.test.ts` builds a partial
  `LanguageConfig` fixture and gains the new prompt field.
- Live-toolchain rules (class M): **N/A** — no test in this spec spawns a real
  tool. All new tests are pure-function or mocked-boundary unit tests.

## Scope lines

- `src/gates.ts` — **unchanged.** The gate command does not know the holdback
  tier exists; attribution happens in the handler on the gate's output.
- `src/tools/dispute.ts` — **unchanged.** Concede counting stays as-is;
  `holdbackDropped` comes from the fold, not from the dispute tool.
- `src/fold.ts` — `attributeHoldbackFailures` added; `consolidate`,
  `promoteHoldback`, `dropConceded`, `fileForConcededTest`, `planHoldbackMerge`
  untouched.
- `src/scope-check.ts` — **unchanged** (its `parseInventory` is untouched;
  `readSpecForScopeCheck` is reused read-only).
- `src/events/agent-settled/consolidate.ts` — `readHoldbackFiles` exported; fold
  logic untouched.
- `src/transitions.ts` — one branch added in the Phase A block; dispute/advance/
  B/C paths untouched.
- `docs/spec-authoring.md` — one appended sentence in the two-tier bullet; the
  12 failure classes and template structure untouched.

## Acceptance Criteria

- [ ] `npx vitest run` green (72+ files; name the delta: the new/extended test
      files above). Baseline was 1979 passing.
- [ ] `npx tsc --noEmit` clean (the test run does not type-check — assert it).
- [ ] Grep sweep (functional): `grep -rn "TESTER_HOLDBACK_EMPTY_RETRY" src/`
      returns exactly 3 hits — `constants.ts` (definition), `transitions.ts`
      (retry branch), `prompts.ts` (routing case).
- [ ] Grep sweep (wiring): `grep -rn "promptTesterHoldbackEmptyRetry" src/`
      returns hits in exactly 6 files — `generic-prompts.ts`, `languages/index.ts`,
      `languages/go.ts`, `languages/typescript.ts`, `languages/java.ts`,
      `events/agent-settled/prompts.ts`.
- [ ] Grep sweep (completeness, U2): every file in the U2 Inventory list appears
      in `git diff --name-only`; no file outside the U1+U2 lists appears.
- [ ] Grep sweep (untouched): `git diff src/gates.ts src/scope-check.ts
      src/tools/dispute.ts` is empty.
- [ ] The report line renders verbatim: a unit test asserts the exact string
      `  Holdback: 2 declared, 1 gate failures, 2 promoted, 0 dropped` for a
      seeded metrics object.
- [ ] Soft (name the judgment): the holdback tier's *quality* (assertions stating
      behavior, coverage of non-overlapping behavior) is enforced by the doc rule
      and the retry prompt's wording, not by a checker — there is no mechanical
      proxy for "the assertions state behavior," and forcing one (line counts,
      assertion counts) would be a hard proxy for a soft judgment. Verified by
      reading a real run's holdback files, not by grep.

## Dependencies

- `internal/done-wire-holdback-test-contract.md` — implemented (9810134). That
  is why `holdbackSubdir`, `INVENTORY_ROW`, `validateInventoryTags`, `fold.ts`,
  `consolidate.ts`, and `readHoldbackFiles` exist in the shape this spec cites.
  Nothing upstream is pending.
- Downstream, explicitly **not** this spec: hard isolation of the holdback tier
  outside the Writer's working tree (the enforcement layer left open by
  Findings #4/#8 of the wire-holdback spec). This spec's metrics are the
  instrument that would tell us whether the soft version's blind spot costs
  anything in practice; isolation is its own spec if the numbers justify it.

## Findings log

| # | Severity | Finding | Disposition |
|---|---|---|---|
| 1 | needs-doc | The empty-tier gate could be warn-only (notify + metric) instead of retry-blocking; blocking forces a holdback tier on every spec, including trivial ones. | **Chosen: blocking**, mirroring the zero-test check (same budget, escalation, and negotiate escape hatch) — a warn-only signal does not create the Tester incentive this capability exists for, and the escape hatch (`negotiate_propose`, named in the retry prompt) keeps trivial specs possible on the record. Author decision, reversible if real runs show it firing on trivial specs more than substantive ones. |
| 2 | needs-doc | `countHoldbackRows` (substring scan) and `readHoldbackFiles`/`HOLDBACK_ROW` (row regex) disagree on table-form Inventory: the gate counts tags the attribution can't see. | **Accepted asymmetry.** The gate must never block a spec that declared the tier in any shape; attribution undercounting for table-form specs matches the fold's existing limitation. Pinned in Quirks, not unified — unifying would mean changing `readHoldbackFiles`/fold matching, which the Scope lines deny. |
| 3 | nit | Live `/loop` runs whose fixture specs lack `[holdback]` rows (e2e `test/e2e/specs/`, golden projects) will hit the new Phase A gate when e2e runs for real; the golden *scoreboard* (mocked gates) is unaffected because mocked `GateResult`s carry `holdbackFiles: undefined`. | **Flagged, deferred.** The e2e suite is an explicit commit/push gate, not the default run; fixture specs get their tags when e2e is next exercised. Noted so a future e2e failure here is recognized as the gate working, not a regression. |
| 4 | nit | This spec's own run through `/loop` is a dogfood case: its Inventory must carry `[holdback]` rows or the Author must tag them, or the loop blocks on its own gate. | **Accepted.** The Author's filling prompt (docs/spec-authoring.md) tags every Inventory row; this spec's doc change makes the rule explicit. |
| 5 | nit | (Implementation-time) Three test files mock `agent-settled/consolidate` wholesale; adding the `readHoldbackFiles` import to `gate-transition.ts` would have left that binding undefined under those mocks, and the `LanguageConfig` fixture in `deliver-advance-prompt.test.ts` misses the new prompt field (caught by the in-suite `tsc --noEmit` gate test). | **Accepted.** Mock factories updated (finding recorded so the next import across a mocked module boundary checks the same blast radius). Counts in Test Strategy amended to what was actually written: 32 new tests, 2011/2011 green, tsc clean. |