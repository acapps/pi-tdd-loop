// --- Transition logic (pure functions) ---

import type { LoopState, Phase, GateResult } from "./types";
import { RETRY_PROMPTS, ADVANCE_PROMPTS, REPROMPT_KEYS } from "./constants";
import { getPhaseMax } from "./phase-max";
import type { RetryPromptType, AdvancePromptType } from "./constants";
import * as GP from "./generic-prompts";

// --- Types ---

type TransitionEffect =
  | { type: "noop" }
  | { type: "retry"; phase: Phase; round: number; status: string; notify?: string; level?: string; prompt?: RetryPromptType }
  | { type: "advance"; phase: Phase; status: string; notify: string; prompt?: AdvancePromptType }
  | { type: "done"; status: string; notify: string }
  | { type: "escalated"; status: string; notify: string }
  | { type: "review-request"; notify: string }
  | { type: "feedback"; notify: string }
  | { type: "reprompt"; notify: string; level: string; prompt: string; round?: number; lastProposal?: string };

// --- Public API ---

export function computeTransition(
  state: LoopState,
  gate: GateResult | null,
): { state: LoopState; effect: TransitionEffect } {
  if (gate === null) return handleNoGate(state);
  if (isTesterCompileFail(state, gate)) {
    return handleTesterCompileFail(state, gate);
  }
  if (isWriterDisputeFixIncomplete(state)) {
    return handleDisputeFixIncomplete(state, gate);
  }
  if (state.phase === "A" && gate.compile) {
    // Zero-test check (ruleset-role-compliance R3): Phase A must produce
    // at least one new or modified test file. If the count is 0, the gate
    // passes vacuously — the Tester wrote no tests.
    // bug-phase-a-zero-test-prompt: the retry prompt must name the ACTUAL
    // gate finding (zero test files), not claim a compile failure that did
    // not occur (session 01a1c767: empty error block, 3 misdiagnosed
    // rounds, escalate).
    if (gate.newTestFiles === 0) {
      if (state.round < state.maxA) {
        return {
          state: incrementRound(state),
          effect: retryEffect(state, RETRY_PROMPTS.TESTER_ZERO_TEST_RETRY),
        };
      }
      return {
        state: escalateTo(state, "A"),
        effect: escalatedEffect("A"),
      };
    }
    // Empty-holdback-tier check (wire-holdback-tier-accountability U2): the
    // zero-test gate's sibling. An Inventory with no [holdback] rows grades the
    // Writer only on tests it can see — the withheld tier must exist (or the
    // Tester raises the exemption via negotiate_propose, the zero-test
    // precedent). `undefined` = the check could not run (no parseable
    // Inventory / unreadable spec) — proceed, the scope-check safe default.
    // Order: the zero-test check above wins (first-match-wins).
    if (gate.holdbackFiles === 0) {
      if (state.round < state.maxA) {
        return {
          state: incrementRound(state),
          effect: retryEffect(state, RETRY_PROMPTS.TESTER_HOLDBACK_EMPTY_RETRY),
        };
      }
      return {
        state: escalateTo(state, "A"),
        effect: escalatedEffect("A"),
      };
    }
    return { state: advanceToNegotiate(state), effect: advanceEffect("negotiate", ADVANCE_PROMPTS.WRITER_NEGOTIATE) };
  }
  if (state.phase === "B") {
    return handlePhaseBTransition(state, gate);
  }

  if (state.phase === "C") {
    return handlePhaseCTransition(state, gate);
  }
  return { state, effect: { type: "noop" } };
}

// T5 (bug-gate-signal-integrity): GateOutcome.kind === "error" — retry with
// the gate_error prompt, escalation at the phase's existing retry budget.
// Pure: builds the effect directly, never fabricates a GateResult.
export function computeGateErrorTransition(
  state: LoopState,
  error: string,
): { state: LoopState; effect: TransitionEffect } {
  const phase = state.phase;
  const max = getPhaseMax(state, phase);
  if (state.round >= max) {
    return {
      state: escalateTo(state, phase),
      effect: escalatedEffect(phase),
    };
  }
  return {
    state: incrementRound(state),
    effect: {
      type: "retry",
      phase,
      round: state.round + 1,
      status: `Phase ${phase} — round ${state.round + 1}`,
      notify: GP.promptGateError(error),
      level: "warning",
      prompt: RETRY_PROMPTS.GATE_ERROR,
    },
  };
}

export function computeNegotiateTransition(
  state: LoopState,
): { state: LoopState; effect: TransitionEffect } {
  if (state.negotiateProposed === true) {
    return {
      state: advanceNegotiateRound(state),
      effect: { type: "review-request", notify: "Writer proposed — Tester reviewing." },
    };
  }
  if ((state.negotiateFeedback ?? "") !== "") {
    if ((state.round + 2) / 2 <= state.maxNegotiate) {
      return {
        state: advanceNegotiateRound(state),
        effect: { type: "feedback", notify: "Tester feedback recorded — Writer revising." },
      };
    }
    return {
      state: escalateTo(state, "negotiate"),
      effect: { type: "escalated", status: "escalated (Phase negotiate exhausted)", notify: "Negotiation limit reached. Escalating to human." },
    };
  }
  if (state.negotiateReprompted) {
    return autoAdvanceToPhaseB(state);
  }
  if (state.round % 2 === 1) {
    return repromptWriter(state);
  }
  return repromptTester(state);
}

// Advances the negotiate round and clears the pending round markers
// (proposal / feedback / reprompted) — the shared shape of the two
// in-negotiate transitions above.
function advanceNegotiateRound(state: LoopState): LoopState {
  return {
    ...state,
    round: state.round + 1,
    negotiateProposed: false,
    negotiateFeedback: "",
    negotiateReprompted: false,
  };
}

function autoAdvanceToPhaseB(state: LoopState): { state: LoopState; effect: TransitionEffect } {
  return {
    state: { ...advanceToPhaseB(state), negotiateReprompted: false },
    effect: {
      type: "advance",
      phase: "B",
      status: "Phase B — round 1",
      notify: "Advancing to Phase B without explicit proposal.",
      prompt: ADVANCE_PROMPTS.WRITER_PHASE_B,
    },
  };
}

function repromptWriter(state: LoopState): { state: LoopState; effect: TransitionEffect } {
  return {
    state: { ...state, negotiateReprompted: true },
    effect: {
      type: "reprompt",
      notify: "Writer must use negotiate_propose tool.",
      level: "warning",
      prompt: REPROMPT_KEYS.WRITER,
      // fix-negotiate-confirm-approval-loop §3: the effect is the carrier of
      // state into the reprompt prompt (deliverReprompt takes the effect).
      round: state.round,
      lastProposal: state.lastProposal,
    },
  };
}

function repromptTester(state: LoopState): { state: LoopState; effect: TransitionEffect } {
  return {
    state: { ...state, negotiateReprompted: true },
    effect: {
      type: "reprompt",
      notify: "Tester must use negotiate_review tool.",
      level: "warning",
      prompt: REPROMPT_KEYS.TESTER,
    },
  };
}

// --- No-gate handler ---

function handleNoGate(state: LoopState): { state: LoopState; effect: TransitionEffect } {
  if (state.phase === "negotiate") {
    return computeNegotiateTransition(state);
  }
  return { state, effect: { type: "noop" } };
}

// --- Phase A ---

function isTesterCompileFail(state: LoopState, gate: GateResult): boolean {
  return state.phase === "A" && !gate.compile;
}

function handleTesterCompileFail(
  state: LoopState,
  gate: GateResult,
): { state: LoopState; effect: TransitionEffect } {
  if (state.round < state.maxA) {
    return {
      state: incrementRound(state),
      effect: retryEffect(state, RETRY_PROMPTS.TESTER_COMPILE_RETRY),
    };
  }
  return {
    state: escalateTo(state, "A"),
    effect: escalatedEffect("A"),
  };
}

// --- Phase B ---

function isWriterDisputeFixIncomplete(state: LoopState): boolean {
  return state.phase === "B" && (state.dispute?.status === "conceded" || state.dispute?.status === "defended");
}

function handleDisputeFixIncomplete(
  state: LoopState,
  gate: GateResult,
): { state: LoopState; effect: TransitionEffect } {
  if (!gate.compile) {
    return {
      state: clearDisputeMode(state),
      effect: {
        type: "retry",
        phase: state.phase,
        round: state.round + 1,
        status: `Phase ${state.phase} — round ${state.round + 1}`,
        notify: "compile failed after dispute fix.",
        level: "warning",
        prompt: RETRY_PROMPTS.TESTER_DISPUTE_FIX_COMPILE_FAIL,
      },
    };
  }
  if (!gate.allPassed) {
    return {
      state: clearDisputeMode(state),
      effect: retryEffect(state, RETRY_PROMPTS.WRITER_DISPUTE_FIX_INCOMPLETE),
    };
  }
  return { state: advanceToPhaseC(state), effect: advanceEffect("C", ADVANCE_PROMPTS.CLEANER_PHASE_C) };
}

function handlePhaseBTransition(
  state: LoopState,
  gate: GateResult,
): { state: LoopState; effect: TransitionEffect } {
  // Advance only on a fully green gate — mirrors the original branch order,
  // where a compile fail takes the fail path even if allPassed were
  // (contradictorily) true.
  if (gate.compile && gate.allPassed) {
    // T2: coverage gates in Phase B only. coverage === 0 means the coverage
    // tool reported unavailable — skip the sub-check, never fail on it.
    if (gate.coverage > 0 && gate.coverage < state.coverageThreshold) {
      return {
        state: incrementRound(state),
        effect: {
          type: "retry",
          phase: "B",
          round: state.round + 1,
          status: `Phase B — round ${state.round + 1}`,
          notify: GP.promptCoverageBelowThreshold(gate.coverage, state.coverageThreshold),
          level: "warning",
          prompt: RETRY_PROMPTS.COVERAGE_BELOW_THRESHOLD,
        },
      };
    }
    return { state: advanceToPhaseC(state), effect: advanceEffect("C", ADVANCE_PROMPTS.CLEANER_PHASE_C) };
  }
  if (state.round >= state.maxB) {
    return { state: escalateTo(state, "B"), effect: escalatedEffect("B") };
  }
  return { state: incrementRound(state), effect: retryEffect(state, RETRY_PROMPTS.WRITER_PHASE_B_RETRY) };
}

// --- Phase C ---

function handlePhaseCTransition(
  state: LoopState,
  gate: GateResult,
): { state: LoopState; effect: TransitionEffect } {
  if (!gate.allPassed) {
    if (state.round < state.maxC) {
      return { state: incrementRound(state), effect: retryEffect(state, RETRY_PROMPTS.CLEANER_RETRY) };
    }
    return {
      state: markDone(state),
      effect: doneEffect("done (cleaner failed)", "Phase C failed, keeping original code. Loop complete."),
    };
  }
  return { state: markDone(state), effect: doneEffect("done", "All phases complete.") };
}

// --- State builders ---

function incrementRound(state: LoopState): LoopState {
  return { ...state, round: state.round + 1 };
}

function advanceToNegotiate(state: LoopState): LoopState {
  return {
    ...state,
    phase: "negotiate",
    round: 1,
    turnsThisPhase: 1,
    dispute: { status: "none" },
  };
}

function advanceToPhaseB(state: LoopState): LoopState {
  return {
    ...state,
    phase: "B",
    round: 1,
    turnsThisPhase: 1,
    justTransitioned: true,
    justTransitionedBySettle: true, // settle-path flag: the next settle is consumed (S1 entry 4)
    lastPhase: state.phase,
    dispute: { status: "none" },
  };
}

function advanceToPhaseC(state: LoopState): LoopState {
  return {
    ...state,
    phase: "C",
    round: 1,
    turnsThisPhase: 1,
    dispute: { status: "none" },
  };
}

function escalateTo(state: LoopState, fromPhase: string): LoopState {
  return {
    ...state,
    phase: "escalated",
    lastPhase: state.phase,
    turnsThisPhase: 1,
    dispute: { status: "none" },
  };
}

export function markDone(state: LoopState): LoopState {
  return { ...state, phase: "done", lastPhase: state.phase, turnsThisPhase: 1, dispute: { status: "none" } };
}

function clearDisputeMode(state: LoopState): LoopState {
  return { ...state, dispute: { status: "none" }, round: state.round + 1 };
}

// --- Effect builders ---

function retryEffect(
  state: LoopState,
  prompt: RetryPromptType,
): TransitionEffect {
  const phase = state.phase;
  const round = state.round + 1;
  return {
    type: "retry",
    phase,
    round,
    status: `Phase ${phase} — round ${round}`,
    notify: `Gate failed. Retry ${round}/${getPhaseMax(state, phase)}.`,
    level: "warning",
    prompt,
  };
}

function advanceEffect(phase: Phase, prompt: AdvancePromptType): TransitionEffect {
  return {
    type: "advance",
    phase,
    status: `Phase ${phase} — round 1`,
    notify: `Phase passed. Advancing to Phase ${phase}.`,
    prompt,
  };
}

function doneEffect(status: string, notify: string): TransitionEffect {
  return { type: "done", status, notify };
}

function escalatedEffect(phase: string): TransitionEffect {
  return {
    type: "escalated",
    status: `escalated (Phase ${phase} exhausted)`,
    notify: `Phase ${phase} exhausted. Escalating to human.`,
  };
}

