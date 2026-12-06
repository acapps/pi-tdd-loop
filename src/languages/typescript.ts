// --- TypeScript language config ---

import type { LanguageConfig } from "./index";
import { delimitUntrusted, UNTRUSTED_DATA_GUARD, promptTesterHoldback as gPromptTesterHoldback, promptTesterHoldbackEmptyRetry as gPromptTesterHoldbackEmptyRetry, promptTesterHoldbackConcede as gPromptTesterHoldbackConcede, promptWriterHoldbackNotice as gPromptWriterHoldbackNotice, promptConsolidationStatus as gPromptConsolidationStatus } from "../generic-prompts";

// Two-tier contract: the subdir of the canonical test tree that holds the
// withheld (holdback) tier. The vitest default glob includes it, so the
// normal gate runs it.
const HOLDBACK_SUBDIR = "test/holdback";

// Toolchain commands only — style policy (naming, line limits) is not a role
// contract and must not be injected into prompts (no-style-policy-bloat).
const CONVENTIONS = `
Toolchain:
- Use \`npx vitest run\` for test output
- Use \`npx tsc --noEmit\` for type checking
`;

function ws(workspaceRoot?: string): string {
  if (!workspaceRoot || workspaceRoot === ".") return "";
  return `Write all files under ${workspaceRoot}/.\n`;
}

const config: LanguageConfig = {
  key: "typescript",
  sourceFilePattern: "*.ts (non-test files)",
  testFilePattern: "*.test.ts",
  holdbackSubdir: HOLDBACK_SUBDIR,
  isTestFile: (path: string) => /\.test\.ts$/.test(path) || /\.spec\.ts$/.test(path),
  isPhaseAAllowed: (path: string) => /\.test\.ts$/.test(path) || /\.spec\.ts$/.test(path) || /\.ts$/.test(path) || /tsconfig(\.[^/]+)?\.json$/.test(path) || /package\.json$/.test(path) || /vitest\.config\.ts$/.test(path) || /jest\.config\.[^/]+$/.test(path) || /\.(eslintrc|prettierrc|biomerc)\.[^/]+$/.test(path),

  prompts: {
    promptTesterPhaseA: (specPath: string, _buildTool: string, workspaceRoot?: string) =>
`You are the TESTER. Write contract tests.

Spec: ${specPath}
${ws(workspaceRoot)}Read the spec's Test Strategy section first. It defines exactly which tests to write. Start with those tests; the spec is your contract.

If the spec has no Test Strategy section, read the codebase, identify the test contract (which files to test, which behaviors to cover, which edge cases matter), and write a "## Test Strategy" section into the spec file. Then write the tests that section defines.

Write *.test.ts files and empty stub .ts files for the implementation.

Tests must:
- Cover all spec requirements
- Include edge cases: empty, undefined, null, single element
- Use Vitest describe/it blocks
- Fail against the stubs until the Writer implements them

Run the tests once to confirm they fail because of missing behavior, not because of compile errors. When all tests are written, stop producing tool calls.
${gPromptTesterHoldback(HOLDBACK_SUBDIR)}`,

    promptTesterPhaseARestart: (specPath: string, _buildTool: string, workspaceRoot?: string) =>
`You are the TESTER. Write contract tests.

Spec: ${specPath}
${ws(workspaceRoot)}Read the spec's Test Strategy section first. It defines exactly which tests to write. Start with those tests; the spec is your contract.

If the spec has no Test Strategy section, read the codebase, identify the test contract (which files to test, which behaviors to cover, which edge cases matter), and write a "## Test Strategy" section into the spec file. Then write the tests that section defines.

Write *.test.ts files and empty stub .ts files for the implementation.

Tests must:
- Cover all spec requirements
- Include edge cases: empty, undefined, null, single element
- Use Vitest describe/it blocks
- Fail against the stubs until the Writer implements them

Run the tests once to confirm they fail because of missing behavior, not because of compile errors. When all tests are written, stop producing tool calls.
${gPromptTesterHoldback(HOLDBACK_SUBDIR)}`,

    promptTesterCompileRetry: (compileError: string) =>
`Compilation failed. Fix the compilation errors.

${delimitUntrusted("COMPILE ERROR", compileError)}
${UNTRUSTED_DATA_GUARD}

When done, stop producing tool calls.`,

    promptTesterZeroTestRetry: () =>
`Phase A gate: no new or modified test files detected.

You are the TESTER. Write contract tests (*.test.ts) — the gate cannot advance until at least one new or modified test file exists.
Read the spec's Test Strategy section. It defines exactly which tests to write; write those.

If the spec genuinely requires no new tests (e.g. a refactor pinned by existing tests), do not stop — raise it via negotiate_propose so the test contract is agreed before the loop burns its retry budget.

When the test files are written, stop producing tool calls.`,

    promptNegotiateAutoAdvance: (negotiateResolution: string, workspaceRoot?: string) =>
`Advancing to Phase B without explicit approval. Write TypeScript source files.

${ws(workspaceRoot)}Negotiated resolution:
${delimitUntrusted("NEGOTIATED RESOLUTION", negotiateResolution)}
${UNTRUSTED_DATA_GUARD}

Read *.test.ts and *.ts stubs. Implement the source half of the resolution. Preserve stub signatures.
Do not modify *.test.ts — test files are owned by the Tester. If the resolution requires test changes, implement the source half and report the test half as pending the Tester.
Do not claim the resolution is complete if the test half is outstanding.

${CONVENTIONS}

When the source half is done, stop producing tool calls.`,

    promptWriterPhaseB: (workspaceRoot?: string) =>
`Phase B (Writer). Write TypeScript source files to pass all tests.

${ws(workspaceRoot)}Read *.test.ts and *.ts stubs. Implement the logic. Preserve stub signatures.
Do not modify *.test.ts — test files are owned by the Tester.
Dispute wrong tests via negotiate_propose.
Concede with negotiate_propose("agree") if the test is correct and your code is wrong.

${CONVENTIONS}

Stop producing tool calls when all tests pass, or when every remaining failure is a test you have disputed via negotiate_propose.`,

    promptWriterPhaseBContinue: (failureSummary: string, failureCount: number, workspaceRoot?: string) =>
`Phase B (Writer). Tests failed.

${ws(workspaceRoot)}Failure summary:
${delimitUntrusted("TEST OUTPUT", failureSummary)}
${UNTRUSTED_DATA_GUARD}

Do not modify *.test.ts — test files are owned by the Tester.
Dispute wrong tests via negotiate_propose.
Concede with negotiate_propose("agree") if the test is correct and your code is wrong.
Stop producing tool calls when all tests pass, or when every remaining failure is a test you have disputed via negotiate_propose.`,

    promptCleanerPhaseC: (workspaceRoot?: string) =>
`Phase C (Cleaner). Refactor the TypeScript source files for readability without changing behavior.

${ws(workspaceRoot)}Do not modify *.test.ts; test files are owned by the Tester.
All tests must still pass.

${CONVENTIONS}

When the refactor is complete and all tests pass, stop producing tool calls.`,

    promptCleanerRetry: (failureSummary: string, failureCount: number, workspaceRoot?: string) =>
`Phase C (Cleaner). Tests failed after refactoring:

${ws(workspaceRoot)}Failure summary:
${delimitUntrusted("TEST OUTPUT", failureSummary)}
${UNTRUSTED_DATA_GUARD}

Fix the broken code by restoring working behavior. Do not modify *.test.ts — test files are owned by the Tester.
When all tests pass, stop producing tool calls.`,

    promptCleanerRestart: (workspaceRoot?: string) =>
`Phase C (Cleaner). Restart. Refactor TypeScript source files.

${ws(workspaceRoot)}Do not modify *.test.ts. All tests must pass.
When done, stop producing tool calls.`,

    promptTesterDisputeFix: (workspaceRoot?: string, claim?: string, specPath?: string) =>
`Conceded dispute. Fix the test in *.test.ts to match the spec.
${specPath ? `Spec: ${specPath}\n` : ""}${claim ? delimitUntrusted(claim, "DISPUTE CLAIM") + "\n" : ""}${ws(workspaceRoot)}Do not modify non-test TypeScript files. When done, stop producing tool calls.
${gPromptTesterHoldbackConcede(HOLDBACK_SUBDIR)}`,

    promptTesterHoldback: (holdbackSubdir: string) => gPromptTesterHoldback(holdbackSubdir),

    promptTesterHoldbackEmptyRetry: (holdbackSubdir: string) => gPromptTesterHoldbackEmptyRetry(holdbackSubdir),

    promptWriterHoldbackNotice: (holdbackSubdir: string) => gPromptWriterHoldbackNotice(holdbackSubdir),

    promptConsolidationStatus: (promoted: number, dropped: number, merged: boolean) =>
      gPromptConsolidationStatus(promoted, dropped, merged),
  },

  refusalMessage: {
    phaseA: "You are the TESTER. Write contract tests (*.test.ts) and stub .ts files — not source files. Read the spec's Test Strategy section for your contract. This file is outside Phase A scope.",
    negotiate: "Negotiation is discussion-only. No file writes allowed. Use negotiate_propose to propose a resolution.",
    phaseC: "You are the WRITER (Phase B) or CLEANER (Phase C). Write source files (*.ts, non-test) — not test files. Test files (*.test.ts) are owned by the Tester. Dispute wrong tests via negotiate_propose.",
  },
};

export default config;
