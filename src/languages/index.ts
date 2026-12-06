// --- Language registry ---

import type { LanguageKey, BuildTool, Phase } from "../types";
import { existsSync } from "node:fs";
import { join } from "node:path";
import goConfig from "./go";
import javaConfig from "./java";
import tsConfig from "./typescript";

// --- Types ---

export interface LanguageConfig {
  key: LanguageKey;
  sourceFilePattern: string;
  testFilePattern: string;
  /**
   * Subdir of the canonical test tree that holds the withheld (holdback) tier.
   * Inside the runner's test root so the normal gate executes those tests.
   */
  holdbackSubdir: string;
  isTestFile: (path: string) => boolean;
  isPhaseAAllowed: (path: string) => boolean;
  prompts: LanguagePrompts;
  refusalMessage: RefusalMessages;
}

interface RefusalMessages {
  phaseA: string;
  negotiate: string;
  phaseC: string;
}

interface LanguagePrompts {
  promptTesterPhaseA: (specPath: string, buildTool: string, workspaceRoot?: string) => string;
  promptTesterPhaseARestart: (specPath: string, buildTool: string, workspaceRoot?: string) => string;
  promptTesterCompileRetry: (compileError: string) => string;
  promptTesterZeroTestRetry: () => string;
  promptNegotiateAutoAdvance: (negotiateResolution: string, workspaceRoot?: string) => string;
  promptWriterPhaseB: (workspaceRoot?: string) => string;
  promptWriterPhaseBContinue: (failureSummary: string, failureCount: number, workspaceRoot?: string) => string;
  promptCleanerPhaseC: (workspaceRoot?: string) => string;
  promptCleanerRetry: (failureSummary: string, failureCount: number, workspaceRoot?: string) => string;
  promptCleanerRestart: (workspaceRoot?: string) => string;
  promptTesterDisputeFix: (workspaceRoot?: string, claim?: string, specPath?: string) => string;
  // Two-tier contract (holdback): Phase A writes the withheld tier here; B/C
  // the Writer is told never to read/modify it; settle reports what folded.
  promptTesterHoldback: (holdbackSubdir: string) => string;
  // Empty-tier gate (wire-holdback-tier-accountability U2): Phase A retry when
  // the Inventory declares no [holdback] rows.
  promptTesterHoldbackEmptyRetry: (holdbackSubdir: string) => string;
  promptWriterHoldbackNotice: (holdbackSubdir: string) => string;
  promptConsolidationStatus: (promoted: number, dropped: number, merged: boolean) => string;
}

// --- Registry ---

const registry = new Map<LanguageKey, LanguageConfig>();

function register(key: LanguageKey, config: LanguageConfig): void {
  registry.set(key, config);
}

// Eagerly register all language modules
register("go", goConfig);
register("java", javaConfig);
register("typescript", tsConfig);

// --- Public API ---

export function getLanguageConfig(key: LanguageKey): LanguageConfig {
  if (registry.has(key)) return registry.get(key)!;
  throw new Error(`Language not available: ${key}`);
}

/** Check whether a string is a valid language key (for early CLI validation). */
export function isValidLanguage(key: string): key is LanguageKey {
  return registry.has(key as LanguageKey);
}

export interface DetectedProject {
  language: LanguageKey;
  buildTool: BuildTool;
}

/**
 * The build tool a language falls back to when the project gives no
 * signal. Only Java reads buildTool in the gates (maven vs gradle);
 * for go/typescript the value is display-only (the gate commands
 * dispatch on language). src/commands/loop.ts uses this when
 * detectProject comes back without a buildTool.
 */
export function defaultBuildToolFor(language: LanguageKey): BuildTool {
  switch (language) {
    case "go": return "go";
    case "java": return "maven";
    case "typescript": return "maven";
  }
}

export function detectProject(cwd: string): DetectedProject | null {
  // Go
  if (existsSync(join(cwd, "go.mod"))) return { language: "go", buildTool: "go" };

  // Java (Maven)
  if (existsSync(join(cwd, "pom.xml"))) return { language: "java", buildTool: "maven" };

  // Java (Gradle)
  if (existsSync(join(cwd, "build.gradle")) || existsSync(join(cwd, "build.gradle.kts"))) {
    return { language: "java", buildTool: "gradle" };
  }

  // TypeScript
  if (existsSync(join(cwd, "tsconfig.json"))) return { language: "typescript", buildTool: defaultBuildToolFor("typescript") };

  return null;
}
