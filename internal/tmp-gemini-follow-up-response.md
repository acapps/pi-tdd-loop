To enforce file ownership and test integrity in a **single working directory with unrestricted shell/edit tools**, your harness cannot trust the agent to report what it touched or obey prompt rules. Instead, treat the **orchestrator** as the state authority:

1. **Before a turn**, record a baseline of the working tree (and optionally back up protected files outside the working tree in a harness scratch/state dir).
2. **During a turn**, let the agent run freely in the working directory.
3. **After a turn**, inspect the actual filesystem delta (`git` state + checksums/hashes), **filter/revert unauthorized changes**, and emit structured violation telemetry back to the orchestrator and/or agent.

Here is a concrete, buildable hook architecture you can implement in Python/Node/Bash around your agent runner.

---

### 1. Role-to-Path Policy & Harness State

Define explicit path ownership rules per role in your orchestrator config:

* **`tester`**: allowed to create/edit/delete test files (e.g., `tests/**`, `*_test.py`, `*.spec.ts`) and stub/interface contracts if you allow that; **forbidden** from editing implementation files (`src/**`).
* **`writer`**: allowed to create/edit/delete implementation files (`src/**`); **forbidden** from editing test files (`tests/**`, `*_test.*`, `*.spec.*`) or holdback files.
* **`cleaner`**: allowed to refactor implementation files (`src/**`); **forbidden** from changing test files or altering observable behavior/test assertions.

Keep two things **outside** the working directory (e.g., in `/tmp/harness_state/<run_id>/turn_<n>/`):

* A **snapshot/backup** of protected files prior to the turn.
* An **append-only audit log** (`audit.jsonl`) recording turn ID, role, pre/post hashes, violations, and remediation actions.

---

### 2. Pre-Turn Hook (`pre_turn`)

Runs **before** invoking the agent for turn `N` with `role` (`tester` | `writer` | `cleaner`).

1. **Require a clean (or checkpointed) baseline:**
* If working inside a Git repo, check `git status --porcelain`. Either require a clean tree before starting a turn, or create a harness checkpoint commit/stash/snapshot in the external state directory so you can compute an exact diff of *this turn only*.


2. **Capture protected-path snapshot & hashes:**
* Compute SHA-256 hashes (and save copies to `/tmp/harness_state/.../before/`) for all files matching **protected patterns** for the current role (for `writer` and `cleaner`, all test files and holdback files; for `tester`, all `src/**` files).


3. **Write a turn manifest (`turn_manifest.json`) in the harness state dir:**
* Records `turn_id`, `role`, `allowed_globs`, `protected_globs`, `baseline_ref`, and `timestamp_start`.



---

### 3. Post-Turn Hook (`post_turn`)

Runs **immediately after** the agent process/turn exits—**before** running any compile/test gate or handing control to the next role.

1. **Detect all modified, added, deleted, and untracked paths:**
* Compare current working tree state against the pre-turn baseline (`git status --porcelain` + `git diff --name-status` + hash check on protected files).
* Using **both** `git` and SHA-256 hashes catches edge cases like `chmod`, untracked files, or tools that bypass normal diffing.


2. **Classify every changed path as `ALLOWED` or `VIOLATION`:**
* Any changed path matching `protected_globs` (or outside `allowed_globs` if you use an allowlist) is flagged as a **scope violation**.


3. **Remediate automatically (don't leave poisoned state on disk):**
* **For `writer` touching tests:** Restore every violated test/holdback file from the pre-turn backup (or `git checkout -- <path>` / delete newly created test files). If the agent deleted a test file, restore it from the pre-turn snapshot.
* **For `tester` touching `src/`:** Revert any changes to `src/**` back to pre-turn state.
* **For `cleaner` touching tests:** Revert any changes to test files back to pre-turn state.


4. **Verify post-remediation integrity:**
* Re-hash all protected files and confirm their SHA-256 digests match the pre-turn baseline. If anything still differs (e.g., a symlink trick or nested repo), abort the run/turn with a hard harness error.


5. **Return a structured `TurnEnforcementResult` to the orchestrator:**
* `status`: `"clean"` | `"remediated_violations"` | `"hard_error"`
* `violations`: list of `{path, change_type, action_taken}`
* `allowed_changes`: list of kept files



---

### 4. Wiring Into the Loop & Test Gate

How the orchestrator uses `TurnEnforcementResult`:

* **Gate ordering:** Always run `post_turn` **before** the compile/test gate. Never let the test gate evaluate a turn whose test files were tampered with before reverting them.
* **Handling violations:**
* If `writer` edited tests and the hook reverted them: mark the turn as having a **scope violation**. You can either fail the turn immediately with a concise system message (*"Test files are read-only for Writer; your edits to `tests/test_auth.py` were reverted. Implement the fix in `src/` only."*) or let the gate run against the restored tests so the Writer sees the real failures on the *reverted* contract. Failing/re-prompting on scope violations is usually cleaner so the Writer doesn't waste reasoning on edits that were wiped.


* **Holdback integrity check:** Even if a holdback file lives in the repo (say `tests/holdback/...`), hashing it in `pre_turn` and verifying/restoring it in `post_turn` guarantees that even if a `writer` or `cleaner` inspects or edits it, **no unauthorized modification survives the turn**. (Note: this still doesn't hide its contents from `cat`, which matches your constraint—it guarantees *write integrity*.)

---

### 5. Reference Implementation Sketch (Python)

Here is a self-contained skeleton showing the core pre/post hook mechanics using `hashlib` and `subprocess` (`git`):

```python
from dataclasses import dataclass
from fnmatch import fnmatch
from pathlib import Path
import hashlib
import json
import shutil
import subprocess
from typing import Literal

Role = Literal["tester", "writer", "cleaner"]

ROLE_RULES: dict[Role, dict[str, list[str]]] = {
    "tester": {
        "allowed": ["tests/**", "*_test.py", "*.spec.ts"],
        "protected": ["src/**"],
    },
    "writer": {
        "allowed": ["src/**"],
        "protected": ["tests/**", "*_test.py", "*.spec.ts", "holdback/**"],
    },
    "cleaner": {
        "allowed": ["src/**"],
        "protected": ["tests/**", "*_test.py", "*.spec.ts", "holdback/**"],
    },
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def matches_any(rel_path: str, patterns: list[str]) -> bool:
    norm = rel_path.replace("\\", "/")
    return any(fnmatch(norm, pat) for pat in patterns)


def list_repo_files(repo_root: Path) -> list[str]:
    out = subprocess.check_output(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard"],
        cwd=repo_root,
        text=True,
    )
    return [line.strip() for line in out.splitlines() if line.strip()]


@dataclass
class TurnContext:
    repo_root: Path
    state_dir: Path
    role: Role
    protected_hashes: dict[str, str]
    protected_files: list[str]


def pre_turn(repo_root: Path, state_dir: Path, role: Role, turn_id: int) -> TurnContext:
    turn_dir = state_dir / f"turn_{turn_id}"
    backup_dir = turn_dir / "backup"
    backup_dir.mkdir(parents=True, exist_ok=True)

    protected_globs = ROLE_RULES[role]["protected"]
    protected_files: list[str] = []
    protected_hashes: dict[str, str] = {}

    for rel in list_repo_files(repo_root):
        if matches_any(rel, protected_globs):
            src = repo_root / rel
            if src.is_file():
                protected_files.append(rel)
                protected_hashes[rel] = sha256_file(src)
                dst = backup_dir / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dst)

    ctx = TurnContext(
        repo_root=repo_root,
        state_dir=turn_dir,
        role=role,
        protected_hashes=protected_hashes,
        protected_files=protected_files,
    )
    (turn_dir / "manifest.json").write_text(
        json.dumps({"turn_id": turn_id, "role": role, "protected_files": protected_files}, indent=2)
    )
    return ctx


def post_turn(ctx: TurnContext) -> dict:
    backup_dir = ctx.state_dir / "backup"
    allowed_globs = ROLE_RULES[ctx.role]["allowed"]
    protected_globs = ROLE_RULES[ctx.role]["protected"]

    current_files = set(list_repo_files(ctx.repo_root))
    previous_protected = set(ctx.protected_files)

    violations: list[dict] = []
    allowed_changes: list[str] = []

    # Check previously tracked protected files for modification or deletion
    for rel in ctx.protected_files:
        target = ctx.repo_root / rel
        backup = backup_dir / rel
        if not target.exists():
            backup_copy = backup_dir / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(backup_copy, target)
            violations.append({"path": rel, "change": "deleted", "action": "restored_from_backup"})
        elif sha256_file(target) != ctx.protected_hashes[rel]:
            shutil.copy2(backup, target)
            violations.append({"path": rel, "change": "modified", "action": "restored_from_backup"})

    # Check any new/current files matching protected globs or outside allowed globs
    for rel in sorted(current_files):
        is_prot = matches_any(rel, protected_globs)
        is_allowed = matches_any(rel, allowed_globs)
        if is_prot and rel not in previous_protected:
            target = ctx.repo_root / rel
            if target.exists():
                target.unlink()
            violations.append({"path": rel, "change": "created_in_protected", "action": "removed"})
        elif not is_allowed and not is_prot:
            violations.append({"path": rel, "change": "outside_allowed_scope", "action": "flagged"})
        elif is_allowed:
            allowed_changes.append(rel)

    # Final integrity check on protected files
    for rel, expected_hash in ctx.protected_hashes.items():
        target = ctx.repo_root / rel
        if not target.exists() or sha256_file(target) != expected_hash:
            raise RuntimeError(f"Integrity verification failed after remediation for {rel}")

    result = {
        "role": ctx.role,
        "status": "clean" if not violations else "remediated_violations",
        "violations": violations,
        "allowed_changes": allowed_changes,
    }
    (ctx.state_dir / "post_turn_result.json").write_text(json.dumps(result, indent=2))
    return result

```

---

### 6. Edge Cases to Watch For in a Single Working Directory

* **Agent-created git commits or stashes:** If an agent runs `git commit` or `git stash` inside its shell, normal file-level diffing can get messy. Either disallow/flag `.git` mutations in `post_turn` or run turns on a fresh snapshot/reset mechanism controlled by the orchestrator.
* **Subprocess / background daemons or build artifacts:** Compilers and test runners create build/cache directories (`__pycache__`, `dist/`, `target/`, `.pytest_cache/`). Exclude standard build/cache paths from `allowed_changes` and `violations` so test runs don't trigger false scope alerts.
* **Symlinks:** Check `path.is_symlink()` in `post_turn` and unlink/restore symlinks rather than following them—a clever shell agent could otherwise symlink a protected file to something else.

This gives you **enforced role ownership and automatic test-file integrity** inside a single shared working directory, without pretending you can hide files from a shell-capable agent.
