// Unit tests for transitions module (pure functions)

import { describe, it, expect } from "vitest";
import * as T from "../src/transitions";
import { RETRY_PROMPTS } from "../src/constants";
import type { LoopState, GateResult } from "../src/types";

// Spec 07 shims — the negotiate round markers (LoopState fields) and effect
// variants (review-request/feedback) land in src/types.ts and src/transitions.ts
// in the writer phase. The casts below keep this contract type-clean before
// that lands; remove once the declarations exist.
type NegotiateMarkers = { negotiateProposed?: boolean; negotiateFeedback?: string };
type EffectShape = { type: string; notify?: string; status?: string };
type NegResult = { state: LoopState & NegotiateMarkers; effect: EffectShape };

function makeState(overrides: Partial<LoopState> & NegotiateMarkers = {}): LoopState {
  return {
    phase: "idle",
    round: 0,
    specPath: "spec.md",
    language: "go",
    buildTool: "maven",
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
    lastPhase: "idle",
    justTransitioned: false,
    negotiateReprompted: false,
    ...overrides};
}

function makeGateResult(overrides = {}): GateResult {
  return {
    compile: false,
    compileError: "",
    
  coverage: 0,
  failures: [],
  allPassed: false,
    ...overrides};
}

// --- computeNegotiateTransition ---

describe("computeNegotiateTransition", () => {
  it("first settle: re-prompts Writer on odd round", () => {
    const state = makeState({ phase: "negotiate", round: 1 });
    const result = T.computeNegotiateTransition(state);

    expect(result.effect.type).toBe("reprompt");
    if (result.effect.type === "reprompt") {
      expect(result.effect.notify).toContain("negotiate_propose");
      expect(result.effect.level).toBe("warning");
    }
    expect(result.state.negotiateReprompted).toBe(true);
  });

  it("first settle: re-prompts Tester on even round", () => {
    const state = makeState({ phase: "negotiate", round: 2 });
    const result = T.computeNegotiateTransition(state);

    expect(result.effect.type).toBe("reprompt");
    if (result.effect.type === "reprompt") {
      expect(result.effect.notify).toContain("negotiate_review");
      expect(result.effect.level).toBe("warning");
    }
    // Row 5 (CHANGED): the even-round Tester reprompt now sets the flag, so a
    // Tester that never reviews cannot be reprompted forever.
    expect(result.state.negotiateReprompted).toBe(true);
  });

  it("second settle: auto-advances to Phase B", () => {
    const state = makeState({ phase: "negotiate", round: 1, negotiateReprompted: true });
    const result = T.computeNegotiateTransition(state);

    expect(result.effect.type).toBe("advance");
    expect(result.state.phase).toBe("B");
    expect(result.state.round).toBe(1);
    expect(result.state.justTransitioned).toBe(true);
    expect(result.state.negotiateReprompted).toBe(false);
    expect(result.state.lastPhase).toBe("negotiate");
  });

  it("row 1: proposed → Tester review (round 1→2), markers cleared, input unmutated", () => {
    const state = makeState({
      phase: "negotiate",
      round: 1,
      lastProposal: "plan X",
      negotiateProposed: true,
      negotiateFeedback: "stale",
      negotiateReprompted: true});
    const before = JSON.parse(JSON.stringify(state));
    const result = T.computeNegotiateTransition(state) as NegResult;

    expect(result.effect.type).toBe("review-request");
    expect(result.effect.notify).toBe("Writer proposed — Tester reviewing.");
    expect(result.state.round).toBe(2); // odd Writer round → even Tester round
    expect(result.state.negotiateProposed).toBe(false);
    expect(result.state.negotiateFeedback).toBe("");
    expect(result.state.negotiateReprompted).toBe(false);
    expect(result.state).not.toBe(state); // fresh state object
    expect(state).toEqual(before); // input never mutated
  });

  it("row 2a: feedback within maxNegotiate → Writer revision (round 4→5)", () => {
    const state = makeState({ phase: "negotiate", round: 4, negotiateFeedback: "make it faster", maxNegotiate: 3 });
    const result = T.computeNegotiateTransition(state) as NegResult;

    expect(result.effect.type).toBe("feedback");
    expect(result.effect.notify).toBe("Tester feedback recorded — Writer revising.");
    expect(result.state.round).toBe(5); // even Tester round → odd Writer round
    expect(result.state.negotiateFeedback).toBe("");
    expect(result.state.negotiateProposed).toBe(false);
    expect(result.state.negotiateReprompted).toBe(false);
  });

  it("row 2b: feedback beyond maxNegotiate → escalate (round 6, maxNegotiate 3)", () => {
    const state = makeState({ phase: "negotiate", round: 6, negotiateFeedback: "still wrong", maxNegotiate: 3 });
    const result = T.computeNegotiateTransition(state);

    expect(result.effect.type).toBe("escalated");
    if (result.effect.type === "escalated") {
      expect(result.effect.status).toBe("escalated (Phase negotiate exhausted)");
      expect(result.effect.notify).toBe("Negotiation limit reached. Escalating to human.");
    }
    expect(result.state.phase).toBe("escalated");
    expect(result.state.lastPhase).toBe("negotiate");
    expect(result.state.turnsThisPhase).toBe(1);
  });

  it("row 2b: feedback beyond maxNegotiate=1 → escalate (round 4)", () => {
    const state = makeState({ phase: "negotiate", round: 4, negotiateFeedback: "no", maxNegotiate: 1 });
    const result = T.computeNegotiateTransition(state);

    expect(result.effect.type).toBe("escalated");
    expect(result.state.phase).toBe("escalated");
    expect(result.state.lastPhase).toBe("negotiate");
  });

  it("precedence: proposed beats reprompted (row 1 over row 3, no advance)", () => {
    const state = makeState({ phase: "negotiate", round: 1, negotiateProposed: true, negotiateReprompted: true });
    const result = T.computeNegotiateTransition(state);

    expect(result.effect.type).toBe("review-request");
    expect(result.state.phase).toBe("negotiate"); // NOT advanced to B
    expect(result.state.round).toBe(2);
  });
});

// --- Phase A transitions ---

describe("Phase A transitions (via computeTransition)", () => {
  it("compile pass: advances to negotiate", () => {
    const state = makeState({ phase: "A", round: 1 });
    const gateResult = makeGateResult({ compile: true, coverage: 85, allPassed: true });
    const result = T.computeTransition(state, gateResult);

    expect(result.effect.type).toBe("advance");
    expect(result.state.phase).toBe("negotiate");
    expect(result.state.round).toBe(1);
    expect(result.state.negotiateReprompted).toBe(false);
  });

  it("compile fail: retries within maxA", () => {
    const state = makeState({ phase: "A", round: 1, maxA: 3 });
    const gateResult = makeGateResult({ compile: false, compileError: "type mismatch" });
    const result = T.computeTransition(state, gateResult);

    expect(result.effect.type).toBe("retry");
    expect(result.state.phase).toBe("A");
    expect(result.state.round).toBe(2);
  });

  it("compile fail: escalates at maxA", () => {
    const state = makeState({ phase: "A", round: 3, maxA: 3 });
    const gateResult = makeGateResult({ compile: false, compileError: "type mismatch" });
    const result = T.computeTransition(state, gateResult);

    expect(result.effect.type).toBe("escalated");
    expect(result.state.phase).toBe("escalated");
    expect(result.state.lastPhase).toBe("A");
  });
});

// --- Phase A zero-test gate (ruleset-role-compliance R3, bug-phase-a-zero-test-prompt) ---
// A Phase A gate with compile=true and newTestFiles=0 passed vacuously — the
// Tester wrote no tests. The retry must name the ACTUAL finding (zero test
// files), not a compile failure that did not occur (session 01a1c767: empty
// error block, 3 misdiagnosed rounds, escalate).
describe("Phase A zero-test gate (R3)", () => {
  it("compile pass + zero new test files: retries with the zero-test prompt, not a compile-fail prompt", () => {
    const state = makeState({ phase: "A", round: 1, maxA: 3 });
    const result = T.computeTransition(state, makeGateResult({ compile: true, allPassed: true, newTestFiles: 0 }));

    expect(result.effect.type).toBe("retry");
    expect(result.state.phase).toBe("A");
    expect(result.state.round).toBe(2);
    if (result.effect.type === "retry") {
      expect(result.effect.prompt).toBe(RETRY_PROMPTS.TESTER_ZERO_TEST_RETRY);
      expect(result.effect.prompt).not.toBe(RETRY_PROMPTS.TESTER_COMPILE_RETRY);
      expect(result.effect.notify).toBe("Gate failed. Retry 2/3.");
    }
  });

  it("zero new test files at maxA: escalates to human", () => {
    const state = makeState({ phase: "A", round: 3, maxA: 3 });
    const result = T.computeTransition(state, makeGateResult({ compile: true, allPassed: true, newTestFiles: 0 }));

    expect(result.effect.type).toBe("escalated");
    expect(result.state.phase).toBe("escalated");
    expect(result.state.lastPhase).toBe("A");
    if (result.effect.type === "escalated") {
      expect(result.effect.status).toBe("escalated (Phase A exhausted)");
    }
  });

  it("compile pass + at least one new test file: advances to negotiate", () => {
    const state = makeState({ phase: "A", round: 1 });
    const result = T.computeTransition(state, makeGateResult({ compile: true, allPassed: true, newTestFiles: 2 }));

    expect(result.effect.type).toBe("advance");
    expect(result.state.phase).toBe("negotiate");
  });

  it("gate without a newTestFiles count (git unavailable): advances — a missing count is not zero", () => {
    const state = makeState({ phase: "A", round: 1 });
    const result = T.computeTransition(state, makeGateResult({ compile: true, allPassed: true }));

    expect(result.effect.type).toBe("advance");
    expect(result.state.phase).toBe("negotiate");
  });

  it("compile fail wins over the zero-test check (the compile-fail path names a real failure)", () => {
    const state = makeState({ phase: "A", round: 1, maxA: 3 });
    const result = T.computeTransition(state, makeGateResult({ compile: false, compileError: "type mismatch", newTestFiles: 0 }));

    expect(result.effect.type).toBe("retry");
    if (result.effect.type === "retry") {
      expect(result.effect.prompt).toBe(RETRY_PROMPTS.TESTER_COMPILE_RETRY);
    }
  });
});

// --- Phase B transitions ---

describe("Phase B transitions (via computeTransition)", () => {
  it("allPassed: advances to Phase C", () => {
    const state = makeState({ phase: "B", round: 1 });
    const gateResult = makeGateResult({ compile: true, coverage: 85, allPassed: true });
    const result = T.computeTransition(state, gateResult);

    expect(result.effect.type).toBe("advance");
    expect(result.state.phase).toBe("C");
    expect(result.state.round).toBe(1);
  });

  it("failure: retries within maxB", () => {
    const state = makeState({ phase: "B", round: 1, maxB: 5 });
    const gateResult = makeGateResult({ compile: true, coverage: 0, failures: [{ test: "T", subtest: "", output: "" }] });
    const result = T.computeTransition(state, gateResult);

    expect(result.effect.type).toBe("retry");
    expect(result.state.phase).toBe("B");
    expect(result.state.round).toBe(2);
  });

  it("failure: escalates at maxB", () => {
    const state = makeState({ phase: "B", round: 5, maxB: 5 });
    const gateResult = makeGateResult({ compile: true, coverage: 0, failures: [{ test: "T", subtest: "", output: "" }] });
    const result = T.computeTransition(state, gateResult);

    expect(result.effect.type).toBe("escalated");
    expect(result.state.phase).toBe("escalated");
  });
});

// --- Phase C transitions ---

describe("Phase C transitions (via computeTransition)", () => {
  it("tests pass: done", () => {
    const state = makeState({ phase: "C", round: 1 });
    const gateResult = makeGateResult({ compile: true, coverage: 85, allPassed: true });
    const result = T.computeTransition(state, gateResult);

    expect(result.effect.type).toBe("done");
    expect(result.state.phase).toBe("done");
  });

  it("tests fail: retries within maxC", () => {
    const state = makeState({ phase: "C", round: 1, maxC: 3 });
    const gateResult = makeGateResult({ compile: true, coverage: 0, failures: [{ test: "T", subtest: "", output: "" }] });
    const result = T.computeTransition(state, gateResult);

    expect(result.effect.type).toBe("retry");
    expect(result.state.phase).toBe("C");
    expect(result.state.round).toBe(2);
  });

  it("tests fail: done (cleaner failed) at maxC", () => {
    const state = makeState({ phase: "C", round: 3, maxC: 3 });
    const gateResult = makeGateResult({ compile: true, coverage: 0, failures: [{ test: "T", subtest: "", output: "" }] });
    const result = T.computeTransition(state, gateResult);

    expect(result.effect.type).toBe("done");
    expect(result.state.phase).toBe("done");
    if (result.effect.type === "done") {
      expect(result.effect.status).toBe("done (cleaner failed)");
    }
  });
});

describe("Phase C fold at settle (U2 — wire-holdback-test-contract)", () => {
  it("green produces the done effect that folds the holdback tier before the loop reports done", () => {
    const state = makeState({ phase: "C", round: 1 });
    const gateResult = makeGateResult({ compile: true, coverage: 85, allPassed: true });
    const result = T.computeTransition(state, gateResult);

    // The done effect is what triggers the fold in applyDoneEffect (the fold is a
    // settle-time precondition of completion, not a separate transition).
    expect(result.effect.type).toBe("done");
    expect(result.state.phase).toBe("done");
  });

  it("a red gate does not fold — it retries", () => {
    const state = makeState({ phase: "C", round: 1, maxC: 3 });
    const gateResult = makeGateResult({ compile: true, coverage: 0, failures: [{ test: "T", subtest: "", output: "" }] });
    const result = T.computeTransition(state, gateResult);

    expect(result.effect.type).toBe("retry");
    expect(result.state.phase).toBe("C");
  });
});

// --- Dispute fix transitions ---

describe("Dispute fix transitions (via computeTransition)", () => {
  it("allPassed: advances to Phase C", () => {
    const state = makeState({ phase: "B", round: 1, dispute: { status: "conceded", filer: "writer" } });
    const gateResult = makeGateResult({ compile: true, coverage: 85, allPassed: true });
    const result = T.computeTransition(state, gateResult);

    expect(result.effect.type).toBe("advance");
    expect(result.state.phase).toBe("C");
    expect(result.state.dispute?.status === "conceded").toBe(false);
  });

  it("tests fail: Writer retries", () => {
    const state = makeState({ phase: "B", round: 1, dispute: { status: "conceded", filer: "writer" } });
    const gateResult = makeGateResult({ compile: true, coverage: 0, failures: [{ test: "T", subtest: "", output: "" }] });
    const result = T.computeTransition(state, gateResult);

    expect(result.effect.type).toBe("retry");
    expect(result.state.phase).toBe("B");
    expect(result.state.round).toBe(2);
    expect(result.state.dispute?.status === "conceded").toBe(false);
  });

  it("compile fail: Tester retries", () => {
    const state = makeState({ phase: "B", round: 1, dispute: { status: "conceded", filer: "writer" } });
    const gateResult = makeGateResult({ compile: false, compileError: "type mismatch" });
    const result = T.computeTransition(state, gateResult);

    expect(result.effect.type).toBe("retry");
    expect(result.state.phase).toBe("B");
    expect(result.state.round).toBe(2);
    expect(result.state.dispute?.status === "conceded").toBe(false);
    if (result.effect.type === "retry") {
      expect(result.effect.notify).toContain("compile");
    }
  });
});

// --- computeTransition dispatcher ---

describe("computeTransition (dispatcher)", () => {
  it("dispatches to Phase A", () => {
    const state = makeState({ phase: "A", round: 1 });
    const gateResult = makeGateResult({ compile: true, coverage: 85, allPassed: true });
    const result = T.computeTransition(state, gateResult);

    expect(result.effect.type).toBe("advance");
    expect(result.state.phase).toBe("negotiate");
  });

  it("dispatches to negotiate (no gate)", () => {
    const state = makeState({ phase: "negotiate", round: 1 });
    const result = T.computeTransition(state, null);

    expect(result.effect.type).toBe("reprompt");
  });

  it("returns noop for done", () => {
    const state = makeState({ phase: "done", round: 0 });
    const result = T.computeTransition(state, null);
    expect(result.effect.type).toBe("noop");
  });

  it("dispatches to dispute fix", () => {
    const state = makeState({ phase: "B", round: 1, dispute: { status: "conceded", filer: "writer" } });
    const gateResult = makeGateResult({ compile: true, coverage: 85, allPassed: true });
    const result = T.computeTransition(state, gateResult);

    expect(result.effect.type).toBe("advance");
    expect(result.state.phase).toBe("C");
  });

  it("returns noop for idle", () => {
    const state = makeState({ phase: "idle", round: 0 });
    const result = T.computeTransition(state, null);

    expect(result.effect.type).toBe("noop");
  });
});

// --- Immutability ---

describe("immutability", () => {
  it("does not mutate original state", () => {
    const state = makeState({ phase: "A", round: 1 });
    const gateResult = makeGateResult({ compile: true, coverage: 85, allPassed: true });
    const originalPhase = state.phase;
    const originalRound = state.round;

    T.computeTransition(state, gateResult);

    expect(state.phase).toBe(originalPhase);  // unchanged
    expect(state.round).toBe(originalRound);    // unchanged
  });
});

// --- Phase-boundary dispute-flag clearing (spec 08) ---
// Contract: no dispute flag survives a phase boundary. The five state
// builders are module-private, so each site is exercised through the public
// transition API that invokes it. Each test covers both flags live (the
// contract) plus a single live flag (the clears are unconditional — a live
// flag must not depend on its sibling being set).

describe("phase-boundary dispute-flag clearing (spec 08)", () => {
  const allPass = () => makeGateResult({ compile: true, coverage: 85, allPassed: true });
  const failB = () => makeGateResult({ compile: true, coverage: 0, failures: [{ test: "T", subtest: "", output: "" }] });

  it("site 1 — advanceToNegotiate: both flags cleared at the A→negotiate boundary", () => {
    const state = makeState({ phase: "A", round: 1 });
    const result = T.computeTransition(state, allPass());

    expect(result.state.phase).toBe("negotiate");
    expect(result.state.dispute?.status === "conceded").toBe(false);
    expect(result.state.dispute?.status === "defended").toBe(false);

    // edge: a single live flag — cleared unconditionally
    const one = makeState({ phase: "A", round: 1 });
    const rOne = T.computeTransition(one, allPass());
    expect(rOne.state.dispute?.status === "conceded").toBe(false);
    expect(rOne.state.dispute?.status === "defended").toBe(false);
  });

  it("site 2 — advanceToPhaseB: both flags cleared at the negotiate→B boundary", () => {
    const state = makeState({ phase: "negotiate", round: 2, negotiateReprompted: true });
    const result = T.computeNegotiateTransition(state);

    expect(result.state.phase).toBe("B");
    expect(result.state.dispute?.status === "conceded").toBe(false);
    expect(result.state.dispute?.status === "defended").toBe(false);

    // edge: single live flag
    const one = makeState({ phase: "negotiate", round: 2, negotiateReprompted: true });
    const rOne = T.computeNegotiateTransition(one);
    expect(rOne.state.dispute?.status === "conceded").toBe(false);
    expect(rOne.state.dispute?.status === "defended").toBe(false);
  });

  it("site 3 — advanceToPhaseC: both flags cleared at the B→C boundary (beside disputeMode)", () => {
    const state = makeState({ phase: "B", round: 2, dispute: { status: "conceded", filer: "writer" } });
    const result = T.computeTransition(state, allPass());

    expect(result.state.phase).toBe("C");
    expect(result.state.dispute?.status === "conceded").toBe(false);
    expect(result.state.dispute?.status === "conceded").toBe(false);
    expect(result.state.dispute?.status === "defended").toBe(false);

    // edge: single live flag, no dispute mode
    const one = makeState({ phase: "B", round: 1 });
    const rOne = T.computeTransition(one, allPass());
    expect(rOne.state.dispute?.status === "conceded").toBe(false);
    expect(rOne.state.dispute?.status === "defended").toBe(false);
  });

  it("site 4 — escalateTo: both flags cleared at the B→escalated boundary", () => {
    const state = makeState({ phase: "B", round: 5, maxB: 5 });
    const result = T.computeTransition(state, failB());

    expect(result.state.phase).toBe("escalated");
    expect(result.state.lastPhase).toBe("B");
    expect(result.state.dispute?.status === "conceded").toBe(false);
    expect(result.state.dispute?.status === "defended").toBe(false);

    // edge: single live flag
    const one = makeState({ phase: "B", round: 5, maxB: 5 });
    const rOne = T.computeTransition(one, failB());
    expect(rOne.state.dispute?.status === "conceded").toBe(false);
    expect(rOne.state.dispute?.status === "defended").toBe(false);
  });

  it("site 5 — markDone: both flags cleared at the C→done boundary", () => {
    const state = makeState({ phase: "C", round: 1 });
    const result = T.computeTransition(state, allPass());

    expect(result.state.phase).toBe("done");
    expect(result.state.dispute?.status === "conceded").toBe(false);
    expect(result.state.dispute?.status === "defended").toBe(false);

    // edge: single live flag
    const one = makeState({ phase: "C", round: 1 });
    const rOne = T.computeTransition(one, allPass());
    expect(rOne.state.dispute?.status === "conceded").toBe(false);
    expect(rOne.state.dispute?.status === "defended").toBe(false);
  });
});

// --- Phase A empty-holdback-tier gate (wire-holdback-tier-accountability U2) ---
// An Inventory with no [holdback] rows grades the Writer only on tests it can
// see. The check mirrors the zero-test gate: retry with a prompt naming the
// finding, escalate at maxA, and `undefined` (check could not run) proceeds.
describe("Phase A empty-holdback-tier gate", () => {
  it("compile pass + zero [holdback] rows: retries with the holdback-empty prompt", () => {
    const state = makeState({ phase: "A", round: 1, maxA: 3 });
    const result = T.computeTransition(state, makeGateResult({ compile: true, allPassed: true, newTestFiles: 2, holdbackFiles: 0 }));

    expect(result.effect.type).toBe("retry");
    expect(result.state.phase).toBe("A");
    expect(result.state.round).toBe(2);
    if (result.effect.type === "retry") {
      expect(result.effect.prompt).toBe(RETRY_PROMPTS.TESTER_HOLDBACK_EMPTY_RETRY);
      expect(result.effect.prompt).not.toBe(RETRY_PROMPTS.TESTER_ZERO_TEST_RETRY);
    }
  });

  it("zero [holdback] rows at maxA: escalates to human", () => {
    const state = makeState({ phase: "A", round: 3, maxA: 3 });
    const result = T.computeTransition(state, makeGateResult({ compile: true, allPassed: true, newTestFiles: 2, holdbackFiles: 0 }));

    expect(result.effect.type).toBe("escalated");
    expect(result.state.phase).toBe("escalated");
    expect(result.state.lastPhase).toBe("A");
  });

  it("no holdbackFiles count (check skipped): advances — a missing count is not zero", () => {
    const state = makeState({ phase: "A", round: 1 });
    const result = T.computeTransition(state, makeGateResult({ compile: true, allPassed: true, newTestFiles: 2 }));

    expect(result.effect.type).toBe("advance");
    expect(result.state.phase).toBe("negotiate");
  });

  it("zero-test check wins over the holdback check (first-match-wins order pin)", () => {
    const state = makeState({ phase: "A", round: 1, maxA: 3 });
    const result = T.computeTransition(state, makeGateResult({ compile: true, allPassed: true, newTestFiles: 0, holdbackFiles: 0 }));

    expect(result.effect.type).toBe("retry");
    if (result.effect.type === "retry") {
      expect(result.effect.prompt).toBe(RETRY_PROMPTS.TESTER_ZERO_TEST_RETRY);
    }
  });

  it("holdback rows declared: advances unchanged", () => {
    const state = makeState({ phase: "A", round: 1 });
    const result = T.computeTransition(state, makeGateResult({ compile: true, allPassed: true, newTestFiles: 2, holdbackFiles: 1 }));

    expect(result.effect.type).toBe("advance");
    expect(result.state.phase).toBe("negotiate");
  });
});
