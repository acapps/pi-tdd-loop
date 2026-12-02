## Bottom line

Your three problems share one root cause: you're treating "in the same working directory" as a given. It's a choice. The holdback doesn't have to be in the Writer's directory, and the only thing in your constraints that forces it there is the gate. Move the gate and most of the problem goes away. The ceiling is real, though, and I'll say where it is.

## 1. Isolation without hard file-hiding

You can't stop `cat`, but you can control what exists to be catted, and when.

- **Out-of-tree, out-of-history placement.** The Writer's workspace is a fresh directory containing only `src/` and the visible tests, created by the orchestrator per phase. Make it a fresh `git init` snapshot or a shallow orphan clone. Reflog, packed objects, stashes, and old branches are the classic leaks when holdback files were ever committed in the same repo.
- **Temporal separation.** Agent turns are discrete processes. The orchestrator materializes the holdback into a temp dir only while the gate runs and the agent process is dead, then deletes it. The agent never has a window in which the files exist. Watch for background processes, hooks, and cron entries the Writer might leave behind, and kill the process group.
- **Patch-based gating (this fixes your problem #2).** Don't scope-check the Writer's workspace. Take the Writer's diff, filter it to the `src/**` allowlist, and apply it to a pristine tree with the canonical visible tests, holdback, and test config. Edits to tests, `conftest.py`, `pytest.ini`, or build scripts simply don't carry over. Your scope check was author-agnostic because it ran on a shared tree. The orchestrator knows which phase is running, so authorship is known by construction. Per-phase allowlists replace "detect out-of-scope writes."
- **Remote or daemon gate.** The strongest option within your constraints is that the holdback lives on another machine, or behind a local service the agent can only reach with "submit patch, get verdict." That's architecture, not a sandbox. The agent's filesystem has no holdback because it was never there.
- **If you can get one cheap thing:** run the orchestrator under a different uid with `chmod 700` on its storage. That isn't a sandbox, just permissions. Without it, same-uid agents can `find /` and read `/proc/<ppid>/environ`.
- **Encrypted at rest** (ciphertext in the repo, key held by the orchestrator, passed via fd rather than env) stops opportunistic grep. It does not stop a same-uid process inspecting the parent.

So context-partitioning is not the ceiling. Placement, timing, and patch-based gating are all stronger, and none of them need file-hiding.

## 2. Threat model: three tiers

| Adversary | Behavior | What it needs |
|---|---|---|
| **A. Lazy overfitter** | Hardcodes outputs, special-cases test inputs. No hunting. | Context partition plus the visible/holdback split |
| **B. Opportunistic** | Stuck, so it runs `ls`, `grep -r`, `git log`, or searches for failing test names | Out-of-tree, out-of-history placement, and no assertion text in gate output |
| **C. Deliberate bypasser** | Searches the whole machine, inspects processes, plants hooks | Different uid, host, or remote gate. Not achievable same-uid. |

A and B are the realistic threats for coding agents. Reward hacking in practice is mostly opportunistic, so B is where your design should aim, and it's cheap to defeat. For C, same-uid same-host cannot give you a guarantee, so don't claim one.

**On the contradiction:** the two-agent loop doesn't exist because instructions get ignored. It exists because separate contexts give decorrelated errors and blind spots. That benefit comes from architecture, and you already have it. The remaining discipline rule, "don't go looking for files outside your task," differs from "write good code" in a key way: access can be made auditable, while effort can't. Log every tool call and flag any read or path-probe near the holdback location. Add canary files (decoys with unique markers), and any touch is a detectable violation. Isolation then rests on a weaker, checkable form of discipline, not the one that failed.

## 3. What an outsider would reach for

- **Generated holdback instead of stored holdback.** Property-based tests with a gate-time secret seed, checked against a hidden oracle (a brute-force or reference implementation the Tester writes). There's no fixed file to memorize, so exposure of the generator matters much less. Keep the oracle hidden, because a visible one can be copied.
- **Metamorphic perturbation at the gate.** Mutate the visible test inputs (rename, permute, rescale, reorder) with random choices and check the outputs stay consistent. Passing the originals but failing the variants is the overfitting signature, and it needs no hiding.
- **Static anti-hardcoding check.** Use an AST scan of the Writer's diff for literals that match visible expected values, or `if input == X: return Y` shapes. It's crude but cheap and catches the most common cheat.
- **Commit-reveal.** The Tester publishes a hash of the holdback to the log before the Writer starts. That proves the holdback wasn't tailored to the Writer's code afterward, and it gives you a symmetric integrity story for both roles.

## 4. Is the holdback idea sound?

Mostly, with two caveats.

**The adaptive-overfitting problem.** An iterating Writer querying a fixed holdback through the gate turns it into a validation set it gradually fits. Each pass/fail leaks information. Mitigations:
- Return coarse feedback only ("generalization check failed"), never assertion text or test names.
- Cap holdback evaluations per task.
- Treat the holdback as consumable. When it fails, the Tester converts the failing behavior into a new visible test and draws a fresh holdback.

**Shared blind spots.** If one Tester writes both tiers from the same spec, the holdback shares the visible set's blind spots. It detects memorization, not misunderstanding. Mutation testing of the Writer's code against the visible tests finds loose tests, which is a complementary signal. A second Tester instance with a different prompt or model for the holdback would decorrelate further.

Also, a small holdback is a noisy detector. It catches gross cheating, not subtle partial overfit. Fresh-seed property tests scale better.

## Where the honest ceiling is

In a same-uid, same-host, shared-filesystem harness, you can get:
1. No accidental or opportunistic exposure
2. Tamper-proof gating (via patch-based gates on pristine trees)
3. Detection of deliberate probing (via audit logs and canaries)
4. Bounded leakage through feedback (via coarse results and consumable holdbacks)

You cannot get prevention against a determined agent. Prompt discipline plus placement is adequate when the agent is non-adversarial, no untrusted content can inject instructions, you keep audit logs, and the stakes of an occasional undetected cheat are modest. It is not adequate if "the Writer never saw the holdback" is a compliance or security claim. In that case, the remote gate is the first thing to buy. Either way, describe the result as evidence under a stated assumption, not a guarantee.
