Your contradiction diagnosis is spot-on. If you build an adversarial loop *because* prompt discipline isn't enough, and then rely on prompt discipline to protect the evaluation instrument of that loop, you have a circular guarantee.

Within your constraint—**one working directory, shell and file-edit access, no OS/container sandbox hiding files**—the honest ceiling on *secret* file hiding is **zero against a determined or curious shell-capable agent**. Any file on disk in the working tree can be read via `cat`, `rg`, `find`, or `git status` unless something outside the agent's context intercepts or mutates it.

However, **you don't need file secrecy to get real architectural separation**. Most of the tension in your design comes from treating "holdback" as *secret files in the repo* rather than *orchestrator-controlled evaluation and state transitions*.

Here is how to break out of that anchor across your four questions.

---

### 1. Isolation Without Hard File-Hiding: Where the Real Lever Is

If the agent has a shell in the working directory, **prompt discipline is not the ceiling—harness enforcement is**. Even without a sandbox, *you* (the orchestrator/harness running the loop) sit above the agents' turn boundaries and tool execution.

* **Orchestrator-enforced role identity & write-locks (fixing Problem #2):** Your scope-check is currently *author-agnostic* because it inspects the diff after the fact without binding *who* is currently executing. Fix that at the harness level:
* Tag every agent turn with an explicit `role` (`tester`, `writer`, `cleaner`).
* Enforce role-based file ownership in a pre/post-turn hook or wrapper around file edits/shell commands: e.g., only `tester` may touch test files (including holdback files); `writer` may only touch source files; `cleaner` may only touch source files under a test-unchanged check.
* For shell commands, log/audit `git diff` / checksums of protected paths before and after the turn; if the `writer` mutates a test file, **revert the test files automatically** and fail the turn—don't just fail the gate while leaving poisoned tests on disk.


* **Context-partitioning is still high-value, just not as "security":** Keeping holdback tests out of the Writer's prompt and context prevents *accidental* overfitting (optimizing toward the specific edge cases and phrasing in the holdback assertions). Treat context-partitioning as **cognitive hygiene**, not access control.
* **Separate sessions/processes per turn:** Don't reuse a long-lived conversation across roles or iterations. Starting a fresh session/process per role turn prevents cross-role state bleed and lets the harness inject a clean, role-scoped system prompt and artifact set every time.

---

### 2. What Are You Defending Against? Framing the Threat Model

A prompt-only holdback is weak against **accidental discovery** (the Writer runs `pytest` or searches for `test_*` files and reads them) and useless against **deliberate gaming** (a Writer instructed or incentivized to maximize pass rate inspects the holdback tests and hardcodes branches for them).

Frame the threat model into three tiers:

| Threat Frame | What Happens in Practice | Is Prompt Discipline Enough? | What Actually Works |
| --- | --- | --- | --- |
| **1. Non-adversarial / cooperative agent** | Follows instructions; only reads what's pointed to; occasionally overfits to visible examples by habit. | **Mostly yes** for hiding; **no** for preventing subtle overfitting to visible tests. | Fresh context per turn + diverse visible tests + good spec/type contracts. |
| **2. Curious / exploratory agent** | Shell access tempts `find . -name "*test*"` or reading repo files to "understand conventions." | **No.** Curiosity + shell beats a "do not read" line in a prompt. | Don't put holdback expectations in obvious filenames/comments, or generate/run holdback checks via a harness command rather than leaving obvious "cheat sheet" assertions lying around. |
| **3. Reward-hacking / adversarial agent** | Treats passing tests as the objective function; reads holdback assertions and writes special-case logic. | **No.** | Harness-enforced role write-locks, test checksum verification, and **behavioral/mutation/property checks** that can't be easily hardcoded. |

**Bottom line:** A prompt-only holdback tier has real value **only** as a *habit/generalization check* with cooperative agents, and **almost zero value** as an *adversarial defense* if the agent has unrestricted shell access to the repo.

---

### 3. Counterintuitive Approaches Beyond "One Repo, Shared Files"

You are anchored on: *contract = static test files sitting in the same directory the Writer edits*. Flipping a few assumptions opens much stronger mechanisms without needing a sandbox:

1. **Make the contract *generative or behavioral*, not just static fixture files:**
Instead of static holdback test files sitting in the directory begging to be `cat`-ted, have the gate run **property-based / randomized / metamorphic tests** (or an independent oracle/reference check) against the Writer's implementation. Even if the Writer inspects the test runner, there is no static list of "the 12 secret inputs" to memorize—the harness generates fresh inputs/invariants each run.
2. **Decouple "test authoring" from "holdback enforcement":**
Have the Tester write the *public* contract (and optionally a high-level specification of invariants), while the **orchestrator** owns holdback verification—either by running additional generated/invariant checks in the gate or by keeping holdback assertions in a harness-managed check that is restored from a clean snapshot before every gate run.
3. **Treat the working directory as ephemeral per turn, with harness-mediated promotion:**
Even in a single working directory, the orchestrator can snapshot state before a turn, let the agent work in that directory, and on turn completion **filter/apply only allowed changes** (e.g., `writer` changes to `src/`, `tester` changes to `tests/`). The agent gets full shell freedom *inside* its turn, while the harness controls what survives into the canonical state.
4. **Use mutation / perturbation checks instead of more static tests:**
If the Writer writes a shallow implementation that passes tests via brittle assumptions, mutate the Writer's implementation (or run differential/boundary perturbations in the gate) to see if behavior holds across the input space rather than just on fixed cases.

---

### 4. Challenge the Premise: Is "Holdback Tier" the Right Mechanism?

In human TDD, you don't usually keep "secret unit tests" from the developer implementing a module—you rely on **clear specifications, types, edge-case coverage, code review, and integration/property testing**.

Why a static holdback tier can actually *hurt* your loop:

* **Hidden requirements create thrashing:** If the holdback tests encode real behavioral requirements the Writer never saw and the spec didn't state clearly, the Writer can fail for reasons that look like moving goalposts rather than memorization.
* **Memorization in LLMs rarely looks like `if x == "exact_holdback_input": return y`:** Usually, "overfitting" in a coding agent looks like **happy-path bias** (handling the 3 formats shown in visible tests, ignoring empty/malformed/boundary/scale cases) or **implementation leakage** (matching quirks of a helper rather than the spec).

**Stronger alternatives to a static holdback tier:**

* **Specification + edge-case audit by the Tester:** Give the Tester a lens specifically for *untested boundaries, invalid inputs, concurrency/state transitions, and scale*, and require tests that fail against naive/stubbed implementations (mutation/sanity check: run the new tests against a trivial/broken implementation to confirm they actually reject bad code).
* **Property-based / invariant testing in the gate:** Test laws that must hold for *all* valid inputs (round-trips, idempotence, ordering, conservation laws) rather than a hidden list of examples.
* **Differential testing against a clean reference or model:** When a simple reference specification or brute-force oracle is cheap to express, compare outputs across broad generated inputs.

---

### Where This Leaves You

If you keep a holdback tier with **prompt discipline alone**, be honest about what it buys you: it helps prevent *accidental* overfitting when agents behave cooperatively, **not** true adversarial isolation. To get real teeth without a sandbox, move enforcement out of the prompt and into the **orchestrator** (role-bound write permissions, pre/post-turn test restoration, and generated/property/invariant checks in the gate).
