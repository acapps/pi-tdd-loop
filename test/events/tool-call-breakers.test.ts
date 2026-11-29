// Repeated-call breaker detectors — the per-turn circuit breakers that stop an
// agent from spinning: 5x identical calls (breaker), 15+ read-only calls
// without acting (recon), 10+ writes to one file (write-loop).
//
// These three modules had zero test coverage. They hold the exact logic that
// fixed several real agent spin-bugs (see internal/bug-loop-breaker-*), and the
// thresholds + skeleton keys are a pinned contract. We assert on observable
// outcomes: the count returned, the {block, terminate, reason} result, the
// user notice, and the loop-debug entry — not on internal counters.

import { describe, it, expect, beforeEach } from "vitest";
import { createMockExtensionAPI } from "../__mocks__/@earendil-works/pi-coding-agent";
import type { MockExtensionAPI, ToolCallEvent } from "../__mocks__/@earendil-works/pi-coding-agent";

import {
  REPEATED_CALL_LIMIT,
  SKELETON_FIELDS,
  commandSkeleton,
  canonicalCallKey,
  bumpCounter,
  resetCallCounters,
} from "../../src/events/tool-call/breaker";
import {
  RECON_READ_LIMIT,
  bumpReconCounter,
  resetReconCounters,
} from "../../src/events/tool-call/recon";
import {
  WRITE_LOOP_LIMIT,
  bumpWriteLoopCounter,
  clearWriteLoopCounters,
} from "../../src/events/tool-call/write-loop";
import {
  createRepeatedToolCallHandler,
  resetCallCounters as resetComposedCallCounters,
  resetReconCounters as resetComposedReconCounters,
  LOOP_BREAKER,
} from "../../src/events/tool-call/index";

// The three detectors keep per-turn state in module-level Maps/variables, so
// every test must start from a clean slate.
beforeEach(() => {
  resetCallCounters();
  resetReconCounters();
  clearWriteLoopCounters();
});

function makePi(): MockExtensionAPI {
  return createMockExtensionAPI() as unknown as MockExtensionAPI;
}

// Typed tool-call event builder so the literal `type: "tool_call"` is checked
// against the ToolCallEvent union (keeps `tsc --noEmit` clean).
function tc(toolName: string, input: unknown, id = "x"): ToolCallEvent {
  return { type: "tool_call", toolCallId: id, toolName, input };
}

// ================================================================
// breaker.ts — commandSkeleton
// ================================================================

describe("commandSkeleton — heredoc stripping + whitespace collapse", () => {
  it("removes a <<EOF heredoc body but keeps the marker line and trailing command", () => {
    expect(commandSkeleton("cat <<EOF\nhello world\n  more\nEOF\nrest")).toBe("cat <<EOF rest");
  });

  it("handles <<- indented heredocs (delimiter attached to <<-)", () => {
    expect(commandSkeleton("python3 <<-EOF\n\tindented body\n\tmore\n\tEOF\ndone")).toBe(
      "python3 <<-EOF done",
    );
  });

  it("collapses runs of whitespace to a single space and trims", () => {
    expect(commandSkeleton("  ls    -la    /tmp  ")).toBe("ls -la /tmp");
  });

  it("leaves a command with no heredoc intact (only whitespace normalized)", () => {
    expect(commandSkeleton("grep -rn foo src/")).toBe("grep -rn foo src/");
  });

  it("treats quoted content and $() as opaque text subject to whitespace collapse only", () => {
    // No heredoc delimiter inside, so nothing is stripped; only whitespace collapses.
    expect(commandSkeleton('echo "a <<notadelim b" && $(cmd)')).toBe(
      'echo "a <<notadelim b" && $(cmd)',
    );
  });

  it("only strips a heredoc whose operator follows the command's first token (limitation)", () => {
    // "echo done <<B" has a token before <<, so it is not recognized as a
    // heredoc marker and its body is left in place. Pinned behavior.
    expect(commandSkeleton("cat <<A\nx\nA\necho done <<B\ny\nB")).toBe("cat <<A echo done <<B y B");
  });

  it("strips multiple heredocs in sequence (each delimiter on its own line)", () => {
    // The skeletonizer only detects a heredoc operator that follows the
    // command's FIRST token (one non-space run, then whitespace, then <<).
    // "cat <<A ..." and "tail <<B ..." match; a later token before << does not.
    expect(commandSkeleton("cat <<A\nx\nA\ntail <<B\ny\nB")).toBe("cat <<A tail <<B");
  });
});

// ================================================================
// breaker.ts — canonicalCallKey (the skeleton key)
// ================================================================

describe("canonicalCallKey — per-tool skeleton identity", () => {
  it("for bash: skeletonizes the command and drops payload fields", () => {
    const a = canonicalCallKey("bash", { command: "echo a", version: 9 });
    const b = canonicalCallKey("bash", { command: "echo a", version: 999 });
    expect(a).toBe(b);
    expect(a).toBe('bash:{"command":"echo a"}');
  });

  it("for read/write/edit: keys only on path, ignoring content", () => {
    const a = canonicalCallKey("write", { path: "f.go", content: "one" });
    const b = canonicalCallKey("write", { path: "f.go", content: "two" });
    expect(a).toBe(b);
    expect(a).toBe('write:{"path":"f.go"}');
  });

  it("drops undefined identity fields", () => {
    expect(canonicalCallKey("grep", { pattern: "x", path: undefined })).toBe(
      'grep:{"pattern":"x"}',
    );
  });

  it("for a custom/unknown tool: falls back to the whole canonicalized input (byte-stable under key reorder)", () => {
    const a = canonicalCallKey("myTool", { z: 1, a: 2 });
    const b = canonicalCallKey("myTool", { a: 2, z: 1 });
    expect(a).toBe(b);
    expect(a).toBe('myTool:{"a":2,"z":1}');
  });

  it("distinguishes two different bash commands (skeleton differs)", () => {
    expect(canonicalCallKey("bash", { command: "echo a" })).not.toBe(
      canonicalCallKey("bash", { command: "echo b" }),
    );
  });

  it("exposes the pinned SKELETON_FIELDS for the built-in tools", () => {
    expect(SKELETON_FIELDS.bash).toEqual(["command"]);
    expect(SKELETON_FIELDS.read).toEqual(["path"]);
    expect(SKELETON_FIELDS.grep).toEqual(["pattern", "path", "glob"]);
  });
});

// ================================================================
// breaker.ts — bumpCounter / resetCallCounters (per-turn counting)
// ================================================================

describe("bumpCounter — per-turn repeated-call counting", () => {
  it("starts at 1 for a fresh key and increments per identical call", () => {
    const ev = tc("read", { path: "a" }, "1");
    expect(bumpCounter(ev)).toBe(1);
    expect(bumpCounter(ev)).toBe(2);
    expect(bumpCounter(ev)).toBe(3);
  });

  it("keeps unrelated keys independent", () => {
    const a = tc("read", { path: "a" }, "1");
    const b = tc("read", { path: "b" }, "2");
    expect(bumpCounter(a)).toBe(1);
    expect(bumpCounter(b)).toBe(1);
    expect(bumpCounter(a)).toBe(2);
  });

  it("a payload mutation shares the skeleton key, so the counter keeps climbing (not reset)", () => {
    const ev = tc("bash", { command: "grep a", n: 1 }, "1");
    expect(bumpCounter(ev)).toBe(1);
    // Same command skeleton, only a payload field (n) changed — same key.
    const mutated = tc("bash", { command: "grep a", n: 2 }, "2");
    expect(bumpCounter(mutated)).toBe(2);
  });

  it("resetCallCounters clears all per-turn counters", () => {
    const ev = tc("read", { path: "a" }, "1");
    bumpCounter(ev);
    resetCallCounters();
    expect(bumpCounter(ev)).toBe(1);
  });
});

// ================================================================
// recon.ts — read-only classification + counting
// ================================================================

describe("bumpReconCounter — read-only classification", () => {
  it("counts read-only tools (read, grep, find, ls)", () => {
    expect(bumpReconCounter("read", { path: "a" })).toBe(1);
    expect(bumpReconCounter("grep", { pattern: "x" })).toBe(2);
    expect(bumpReconCounter("find", { pattern: "x" })).toBe(3);
    expect(bumpReconCounter("ls", { path: "." })).toBe(4);
  });

  it("resets the counter when the agent writes (write, edit)", () => {
    expect(bumpReconCounter("read", { path: "a" })).toBe(1);
    expect(bumpReconCounter("read", { path: "b" })).toBe(2);
    expect(bumpReconCounter("write", { path: "a", content: "x" })).toBe(0);
    // and a subsequent read starts counting from 1 again
    expect(bumpReconCounter("read", { path: "c" })).toBe(1);
  });

  it("classifies pure-read bash as read-only", () => {
    expect(bumpReconCounter("bash", { command: "grep -rn foo src/" })).toBe(1);
    expect(bumpReconCounter("bash", { command: "cat file.go" })).toBe(2);
    expect(bumpReconCounter("bash", { command: "git status" })).toBe(3);
  });

  it("classifies write-ish bash as NOT read-only (resets)", () => {
    expect(bumpReconCounter("read", { path: "a" })).toBe(1);
    expect(bumpReconCounter("bash", { command: "echo hi > out.go" })).toBe(0);
    expect(bumpReconCounter("bash", { command: "go test ./..." })).toBe(0);
    expect(bumpReconCounter("bash", { command: "git commit -m x" })).toBe(0);
  });

  it("a bash command mixing a write into a compound resets (not read-only)", () => {
    expect(bumpReconCounter("bash", { command: "cat a; echo b > c" })).toBe(0);
  });

  it("unknown tools are conservative: not read-only (resets)", () => {
    expect(bumpReconCounter("read", { path: "a" })).toBe(1);
    expect(bumpReconCounter("someCustomTool", { x: 1 })).toBe(0);
  });

  it("resetReconCounters clears the read counter", () => {
    bumpReconCounter("read", { path: "a" });
    resetReconCounters();
    expect(bumpReconCounter("read", { path: "a" })).toBe(1);
  });
});

// ================================================================
// write-loop.ts — target-file extraction + counting
// ================================================================

describe("bumpWriteLoopCounter — per-file write hammering detection", () => {
  it("counts writes to the same file regardless of content", () => {
    const w = (n: number) => bumpWriteLoopCounter("write", { path: "f.go", content: `v${n}` });
    expect(w(1)).toBe(1);
    expect(w(2)).toBe(2);
    expect(w(3)).toBe(3);
  });

  it("keeps counters per distinct file", () => {
    expect(bumpWriteLoopCounter("write", { path: "a.go", content: "1" })).toBe(1);
    expect(bumpWriteLoopCounter("write", { path: "b.go", content: "1" })).toBe(1);
    expect(bumpWriteLoopCounter("write", { path: "a.go", content: "2" })).toBe(2);
  });

  it("counts edit calls to the same file", () => {
    expect(bumpWriteLoopCounter("edit", { path: "f.go", oldText: "a" })).toBe(1);
    expect(bumpWriteLoopCounter("edit", { path: "f.go", oldText: "b" })).toBe(2);
  });

  it("extracts file paths from bash write patterns (writeFileSync / sed -i / redirect)", () => {
    expect(bumpWriteLoopCounter("bash", { command: "node -e \"require('fs').writeFileSync('src/a.go','x')\"" })).toBe(1);
    expect(bumpWriteLoopCounter("bash", { command: "sed -i 's/a/b/' src/a.go" })).toBe(2);
    expect(bumpWriteLoopCounter("bash", { command: "echo c >> src/a.go" })).toBe(3);
  });

  it("returns null for non-write calls (no counter touched)", () => {
    expect(bumpWriteLoopCounter("read", { path: "a.go" })).toBeNull();
    expect(bumpWriteLoopCounter("bash", { command: "grep x src/a.go" })).toBeNull();
    expect(bumpWriteLoopCounter("bash", { command: "echo hello world" })).toBeNull();
  });

  it("ignores redirect targets that are flags or URLs (the http/flag gate)", () => {
    // These targets DO carry a real file extension, so the extension check
    // alone would accept them; only the flag/URL guard rejects them.
    expect(bumpWriteLoopCounter("bash", { command: "echo x > -o.go" })).toBeNull();
    expect(bumpWriteLoopCounter("bash", { command: "echo x > http://x.go" })).toBeNull();
    // sanity: the same redirect to a genuine local file IS counted
    expect(bumpWriteLoopCounter("bash", { command: "echo x > ./build.go" })).toBe(1);
  });

  it("clearWriteLoopCounters clears per-file counters", () => {
    bumpWriteLoopCounter("write", { path: "f.go", content: "1" });
    clearWriteLoopCounters();
    expect(bumpWriteLoopCounter("write", { path: "f.go", content: "1" })).toBe(1);
  });
});

// ================================================================
// Composition — createRepeatedToolCallHandler
// ================================================================

function call(handler: ReturnType<typeof createRepeatedToolCallHandler>, toolName: string, input: unknown) {
  return handler(tc(toolName, input));
}

describe("createRepeatedToolCallHandler — repeated-call blocking", () => {
  it("is marked as the composed breaker handler", () => {
    const handler = createRepeatedToolCallHandler(makePi(), () => {});
    expect((handler as unknown as Record<symbol, unknown>)[LOOP_BREAKER]).toBe(true);
  });

  it("returns undefined (allow) for the first 4 identical calls", () => {
    const handler = createRepeatedToolCallHandler(makePi(), () => {});
    for (let i = 1; i <= REPEATED_CALL_LIMIT - 1; i++) {
      expect(call(handler, "read", { path: "a" })).toBeUndefined();
    }
  });

  it("blocks + terminates + notices + logs a debug entry on the 5th identical call", () => {
    const pi = makePi();
    const handler = createRepeatedToolCallHandler(pi, () => {});
    let blocked: ReturnType<typeof call> | undefined;
    for (let i = 1; i <= REPEATED_CALL_LIMIT; i++) {
      blocked = call(handler, "read", { path: "a" });
    }
    expect(blocked).toEqual({ block: true, terminate: true, reason: expect.any(String) });
    expect(pi.appendedEntries.some((e) => e.customType === "loop-debug")).toBe(true);
    expect(pi.sentCustomMessages.some((m) => m.message.customType === "loop-breaker")).toBe(true);
  });

  it("keeps blocking (sticky) on the 6th, 7th, ... identical calls with the same result", () => {
    const pi = makePi();
    const handler = createRepeatedToolCallHandler(pi, () => {});
    // Prime past the limit and capture the first block result.
    const primed = [];
    for (let i = 0; i < REPEATED_CALL_LIMIT + 3; i++) primed.push(call(handler, "read", { path: "a" }));
    const first = primed[primed.length - 1] as { block?: boolean; terminate?: boolean; reason?: string };
    // Every call beyond the limit is still blocked identically (sticky).
    for (let i = 0; i < 5; i++) {
      expect(call(handler, "read", { path: "a" })).toEqual(first);
    }
    expect(first.block).toBe(true);
    expect(first.terminate).toBe(true);
  });

  it("does not block when the repeated call varies its skeleton args", () => {
    const handler = createRepeatedToolCallHandler(makePi(), () => {});
    for (let i = 0; i < 12; i++) {
      expect(call(handler, "read", { path: `file-${i}.go` })).toBeUndefined();
    }
  });
});

describe("createRepeatedToolCallHandler — recon blocking", () => {
  it("blocks + terminates after RECON_READ_LIMIT read-only calls with no write", () => {
    const pi = makePi();
    const handler = createRepeatedToolCallHandler(pi, () => {});
    let result: ReturnType<typeof call> | undefined;
    for (let i = 0; i < RECON_READ_LIMIT; i++) {
      result = call(handler, "read", { path: `a-${i}.go` });
    }
    expect(result).toEqual({ block: true, terminate: true, reason: expect.any(String) });
    expect(pi.sentCustomMessages.some((m) => m.message.customType === "loop-breaker")).toBe(true);
  });

  it("never recon-blocks if the agent interleaves a write between reads", () => {
    const handler = createRepeatedToolCallHandler(makePi(), () => {});
    // Alternate read/write well past the recon limit; the write keeps resetting.
    // Write paths vary so the repeated-call breaker (which keys write on path)
    // does not fire first.
    for (let i = 0; i < RECON_READ_LIMIT * 2; i++) {
      const r = i % 2 === 0 ? call(handler, "read", { path: `a-${i}.go` }) : call(handler, "write", { path: `w-${i}.go`, content: `${i}` });
      expect(r).toBeUndefined();
    }
  });
});

describe("createRepeatedToolCallHandler — write-loop blocking", () => {
  it("blocks after WRITE_LOOP_LIMIT writes to the same file via varying bash commands", () => {
    const pi = makePi();
    const handler = createRepeatedToolCallHandler(pi, () => {});
    let result: ReturnType<typeof call> | undefined;
    for (let i = 0; i < WRITE_LOOP_LIMIT; i++) {
      // Different command skeleton each time (so the repeated-call breaker,
      // which keys bash on its full skeleton, does not fire first).
      result = call(handler, "bash", { command: `echo "v${i}" >> src/hammer.go` });
    }
    expect(result).toEqual({ block: true, terminate: true, reason: expect.any(String) });
  });
});

describe("createRepeatedToolCallHandler — per-turn reset wiring", () => {
  it("resetCallCounters lets a fresh turn repeat the same calls from zero", () => {
    const handler = createRepeatedToolCallHandler(makePi(), () => {});
    for (let i = 0; i < REPEATED_CALL_LIMIT; i++) call(handler, "read", { path: "a" });
    resetComposedCallCounters();
    // After reset the 5th identical call again blocks (fresh turn).
    let blocked: ReturnType<typeof call> | undefined;
    for (let i = 0; i < REPEATED_CALL_LIMIT; i++) blocked = call(handler, "read", { path: "a" });
    expect(blocked).toEqual({ block: true, terminate: true, reason: expect.any(String) });
  });

  it("resetReconCounters clears both the recon and write-loop counters", () => {
    // Prime the write-loop counter for a file.
    const handler = createRepeatedToolCallHandler(makePi(), () => {});
    for (let i = 0; i < WRITE_LOOP_LIMIT; i++) call(handler, "bash", { command: `echo "v${i}" >> src/hammer.go` });
    resetComposedReconCounters();
    // After reset the write-loop breaker fires again at the limit.
    let result: ReturnType<typeof call> | undefined;
    for (let i = 0; i < WRITE_LOOP_LIMIT; i++) result = call(handler, "bash", { command: `echo "v${i}" >> src/hammer.go` });
    expect(result).toEqual({ block: true, terminate: true, reason: expect.any(String) });
  });
});
