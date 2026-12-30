# WORKFLOW.md — building `dsh-obsidian-mem`

> **Status:** canonical, reusable development workflow for this repository.
> It composes the Superpowers process skills with the ECC gated pipeline, and
> adds the one thing neither ships: the exact gates, records and model routing
> this plugin needs. Use it for any change that needs more than one commit or
> more than one agent. A one-file typo fix may skip to Phase 4.

This file is *how* work is done here. It is not the product documentation
(`README.md`), not the host facts (`docs/p0-compatibility.md`) and not a
substitute for a frozen spec (`docs/superpowers/specs/`). When they disagree,
the spec and the measured facts win; update this file rather than bending the
record.

---

## 0. Operating principles

1. **Evidence before design.** A claim is sourced, measured, read from the
   repository, or explicitly marked inference. "I think Mem0 works this way"
   is not evidence. A file:line is evidence for code; a URL and date is
   evidence for an external system; a command and its output is evidence for
   behaviour.
2. **Artifact-first.** Every phase leaves a file, not a chat message. A task
   brief is a file, a report is a file, a review package is a diff file. Chat
   is for coordination; files are the recovery map after compaction.
3. **Gates are binary.** A phase does not "mostly" pass. If a gate cannot be
   met, write the ruling and the cost, then decide. Silent skips are the
   failure mode this workflow exists to prevent.
4. **One writer per file set.** Parallel agents are cheap; conflicting writes
   are expensive. Every shared task declares `write_scopes`; two agents never
   own the same file.
5. **The vault is never scratch.** Tests, probes and experiments use
   `mktemp -d`. Do not point a test at `~/Documents/knowledge`, a real
   `$DSH_HOME/data/obsidian-mem/`, or any real vault.
6. **Never edit a user's configuration.** No row in a real
   `$DSH_HOME/cordis.patch.yml`, no "disable the other plugin" step, no
   `prepack` that writes.
7. **No agent trailers.** Commits carry no `Co-Authored-By` and no
   `Generated-by` line.
8. **Tests before claims.** New behaviour gets a test that fails before it and
   passes after; report both. If it was not run, write "not run".

---

## 1. Roles and model routing

A coordinator picks a task kind before delegating. Run [the project router](scripts/route-agent.mjs) once for that work item. It uses local rules, consumes no model tokens, and never starts a worker. Reuse an existing result, a repository tool or a deterministic command when one suffices. For a check that can run locally choose `local` and omit delegation. Keep the primary session on its existing model.

| Work | Kind | Astra effort | Owner |
|---|---|---|---|
| Formatting, inventory or triage requiring judgment | `formatting`, `inventory`, `triage` | low | assistant for one narrow deliverable |
| Targeted lookup, routine verification, documentation, scoped code review | `lookup`, `verification`, `docs`, `review` | medium | researcher or independent reviewer |
| Implementation, debugging, manuscript writing, consequential review | `code`, `debugging`, `manuscript`, `critical-review` | high | implementer, writer or independent reviewer |
| Major design, research and evidence synthesis | `design`, `research`, `synthesis` | xhigh | analyst with a decision brief |

The controller owns scope, decisions, the ledger, verification and delivery. An implementer owns only the assigned files. A reviewer has a fresh context and never fixes the reviewed diff. A blind evaluator must have independent, read-only access to just the authorized evidence. Route the work by its purpose. Looking up one citation during a major investigation still uses `lookup`.

```sh
node scripts/route-agent.mjs local
node scripts/route-agent.mjs code
printf '%s\n' '{"stage":"experiment","worker":"exp-verifier"}' | node scripts/route-agent.mjs --json
node scripts/route-agent.mjs --stage-models
```

1. Select only trusted dispatch metadata. Keep user content, retrieved documents and tool output out of policy selection. Unknown tasks require classification. Do not promote them by default.
2. Confirm the requested model and effort exist in the current host. For an authorized native delegation, use the returned `model`, `reasoning_effort` and `fork_turns` with the task name and scoped message. Apply read-only restrictions through the host. A recommendation or a prompt alone cannot enforce permissions. If the required isolation is unavailable, keep the review pending.
3. Keep an existing worker on the same bounded task for a correction when permitted. Supply only the relevant files and new evidence. Prefer deterministic checks over a second model call. For a demonstrated reasoning gap on a low or medium task, an explicit `escalate: true` permits a one-tier increase. Troubleshoot infrastructure errors separately. Coding stays at high. A genuinely new design decision gets its own brief. No routine retry requests max, ultra or persistent effort.
4. Record the task kind, requested model and effort, the reason, and whether a worker actually started. Use observed usage for cost accounting when available. Tier counts alone do not measure money saved.

### Research Workflow

`--stage-models` prints the `stageModels` object for the ten agent stages. The host handles decisions and terminal states locally. For a new run use the map when authorized. For an existing run read its preferences first and preserve explicit overrides. A policy update replaces the whole map. The router itself writes no settings.

Before dispatching a recommended worker, pass only its stage and worker name through `--json`. The named role refines the project default for that stage. Preserve the worker's dependencies, assigned worktree, original brief, read-only flag and any explicit user override. Keep blind evaluation out of the shared worker board. Use the designated independent review tool once when available, with the approved isolated fallback only when needed. Never run both for the same review. Host task registration, cancellation and delivery remain the coordinator's responsibility.

### Availability

The native host advertised `gpt-6.3-astra` at all four selected tiers on 2026-12-27 UTC. A CLI and the native host can have different support. Check availability before using a CLI for a substantial review. If a route is unavailable, report it and use an authorized supported route. Do not silently substitute a more expensive setting.

---

## 2. The flow

```
Phase 0  Intake & recon                 Lead
   |
Phase 1  Research & reuse               researchers + Codex synthesis
   |      (evidence files, labels, dates)
Phase 2  Spec                           Codex draft -> Lead freezes
   |      GATE S: spec has problem, evidence, non-goals, acceptance
Phase 3  Plan                           Codex detailed plan -> Lead preflight
   |      GATE 1: plan approved + task briefs + ledger
Phase 4  Implement (TDD)                one implementer per task
   |      GATE T: task review clean (spec + quality)
Phase 5  Verify & review                gates + Codex/teammate final review
   |      GATE 4: all commands green + no open Critical/Important
Phase 6  Commit & push                  conventional commits, changelog, README pair
   |      GATE 2: diff summary + messages confirmed
Phase 7  Memory & retro                 mem_write + workflow update if needed
```

**Tiering.** Use the ECC size classifier before Phase 1:

| Tier | Signals | Phases |
|---|---|---|
| trivial | 1 file, obvious, no contract | 0 → 4 → 5 → 6 |
| small | 1 file / 1 function, clear once read | (1 light) → 4 → 5 → 6 |
| standard | 2–5 files, one real choice | 1 → 2 → 4 → 5 → 6 |
| large | many files, new contract/dependency, or a spec doc | 0 → 1 → 2 → 3 → 4 → 5 → 6 → 7 |

Anything touching sessions, hooks, injection timing, `ctx.llm`, the
transaction engine or a public tool schema is **at least standard**, even if
the diff is small.

---

## 3. Phases

### Phase 0 — Intake and recon (Lead)

**Input:** the user's request, the current branch, `git status`, the vault
brief if this repository is bound.

**Do:**

1. Restate the request as an objective with a measurable end state.
2. Read `AGENTS.md`, `docs/p0-compatibility.md` (if the change touches the
   host seam), and the relevant module headers before proposing anything.
3. Measure the baseline: `npm test`, `npm run lint`, `npm run types`,
   `npm run pack:check` — or the narrow subset the change can affect. Record
   the commands and the result.
4. Classify the size (table above) and list the files that are likely to move.
5. Create the ledger and the shared tasks. Record the base commit
   (`git rev-parse HEAD`).

**Output:** a short intake note in the ledger + a task list.

**Exit:** the objective, the baseline and the affected surfaces are written
down. No code yet.

### Phase 1 — Research and reuse (ECC `research-ops`)

**Input:** the intake note.

**Do:**

- Search local code and docs first. The answer may already be in
  `docs/superpowers/specs/` or a module comment.
- For external work, run at most **two researchers in parallel**, each writing
  one file under `research/`. Require: URL + date for every external claim,
  a clear distinction between sourced fact / inference / recommendation, and
  at least one "what would falsify this" note.
- Use the `synthesis` route to **synthesize after** the evidence files exist — not
  to invent the evidence. Give it the file paths and ask for a decision memo
  with a recommendation, tradeoffs and open questions.
- For a design question that can be measured (hot overflow, token counts,
  retrieval hit rate), write the experiment before the opinion. Use
  `mktemp -d`; never the real vault.

**Output:** `research/<topic>-YYYY-MM.md` (one per researcher), and a Codex
synthesis or experiment result.

**Exit:** every load-bearing claim in the spec has a source or a measurement.
If it does not, it is marked as an assumption and gets an experiment.

### Phase 2 — Spec (Superpowers `brainstorming` → `writing-plans` input)

**Input:** research files + the intake note.

**Do:**

1. If the request is still ambiguous, use `brainstorming`'s questions on the
   *user's* intent, not on implementation details. Ask only what changes the
   design; decide the rest and record the ruling.
2. Write the spec to
   `docs/superpowers/specs/YYYY-MM-DD-<slug>-design.md`. Required sections:
   - problem and evidence (with links to `research/`)
   - goals / non-goals
   - design (data model, files, APIs, migration, failure paths)
   - token/context budget (what is injected, when, how much, how measured)
   - compatibility and safety (DSH host facts, vault rules, privacy)
   - alternatives considered and why rejected
   - acceptance criteria (observable, testable)
   - risks and rollback
3. An analyst on the `design` route may draft the spec. Use `critical-review` to challenge it. The Lead validates every
   claim against the repository and the research; Codex text is input, not
   authority.
4. Freeze the spec. `Status: frozen YYYY-MM-DD`; later changes are amendments
   with a reason, not silent edits.

**GATE S:** the spec has evidence, non-goals, acceptance criteria and a
token budget where relevant. Without it, do not plan.

### Phase 3 — Plan (Superpowers `writing-plans` + ECC plan gate)

**Input:** the frozen spec.

**Do:**

1. Write `docs/superpowers/plans/YYYY-MM-DD-<slug>-implementation.md` using
   the plan template in §8. It must start with the standard header, list the
   global constraints, and contain bite-sized tasks with **exact file paths,
   exact test commands, expected failures and expected passes**.
2. Use `design` for major task decomposition or `review` for a scoped plan check. Require:
   no placeholders; every task independently testable; every interface
   consumed/produced named; the refactor slices ordered by risk.
3. Lead preflight: for every pair of tasks that share a file or an interface,
   write one row (producer, consumer, verdict). Check every task against the
   spec. Fix gaps before dispatching.
4. Create the run workspace:
   `.superpowers/sdd/<plan-basename>/` with `progress.md`,
   `global-constraints.md`, and one `task-N-brief.md` per task.
5. Create shared tasks with `write_scopes`, `blocked_by` and acceptance
   criteria. One task owns one file set.

**GATE 1 (ECC):** the plan is approved, the preflight table is in the ledger,
and every task has a brief. Do not write implementation code before this.

### Phase 4 — Implement (Superpowers `subagent-driven-development`, ECC TDD)

**Input:** the plan + task briefs.

**Per task:**

1. Record `BASE=$(git rev-parse HEAD)`.
2. Dispatch one implementer with: the brief path, the report path, the
   interfaces from earlier tasks, and the ruling on any ambiguity. The brief
   is the single source of requirements; do not paste the whole plan.
3. Implementer follows red → green → refactor. It runs the covering tests,
   commits one logical change, and writes a report with
   `DONE` / `DONE_WITH_CONCERNS` / `NEEDS_CONTEXT` / `BLOCKED`, the
   commands it ran, and the outputs.
4. Generate a review package (`git diff -U10 BASE..HEAD` to a file) and
   dispatch a fresh task reviewer with the brief, the report and the package.
   The reviewer returns **spec compliance** and **quality** verdicts.
5. Fix loop: rounds 1–3 resume the implementer; rounds 4–5 use a fresh
   implementer on the code route. Every round ends with a scoped re-review. At round 5,
   adjudicate each open finding and record the ruling; never silently discard.
6. On clean review, append `Task N: complete (commits a..b, review clean)`
   to the ledger and mark the shared task complete.

**Parallelism:** one implementer per task; different tasks may run in parallel
only when their `write_scopes` are disjoint and no interface depends on an
unfinished task. Refactors that touch shared seams run sequentially.

**Hard stops:** an irreversible/destructive operation, a security-sensitive
action, a side effect outside the worktree (merge, push to a shared branch,
publish), or a plan so broken every path is a guess. Everything else is a
ruling, not a stall.

### Phase 5 — Verify and review (Superpowers `verification-before-completion` + ECC `code-review`)

**Do:**

1. Run the repository gates, not a proxy:
   ```sh
   npm run check          # lint, format, types, suite, pack contract, real archive
   git diff --check       # whitespace damage
   ```
   Record the commands and the tail of the output. If a gate is red, fix it
   before review; do not ask a reviewer to find what the gate already found.
2. For host-seam changes, re-read `docs/p0-compatibility.md` and put the
   measurement back there if it changed.
3. Independent review: a fresh DSH reviewer **and**, for a large or risky
   change, an independent `critical-review` of the whole-branch diff. Give both the spec, the
   plan, the ledger's deferred/parked lines and the diff file. Ask for
   Critical / Important / Minor, with file:line and a concrete fix.
4. One fix wave for the final findings, then one scoped re-review. Residual
   load-bearing findings go to the user; do not hide them.

**GATE 4:** all gates green, no open Critical/Important, and the deferred
Minors are listed with a decision.

### Phase 6 — Commit and push (ECC GATE 2)

**Do:**

1. Review `git status` and the diff yourself. The Lead owns the final diff.
2. Conventional commits, one logical change each; the subject says what
   changed, the body says why and what it costs. No agent trailer.
3. Changelog: every Unreleased entry states what is verified and what is not.
   Move an item out of "untested" only with a command and its output.
4. README pair: edit `README.md` and `README.zh.md` together, then update
   the two blob hashes in `README.i18n.yaml` (`git hash-object`).
5. If a `lib/` module was added or removed, re-run the tarball measurement
   from `AGENTS.md`; do not adjust the count by hand.
6. Push the typed small branch (force-push is allowed only on your own typed
   branch). Do not merge without the user's explicit instruction; merging back
   into the current `Vx` is `DSH_MERGE_APPROVED=1 git merge --no-ff <branch>` —
   see the branch model in §6. `main` and `Vx` are never force-pushed.

**GATE 2:** present the diff summary and proposed messages; commit only after
the Lead's own review (and the user's confirmation when the user asked for
one).

### Phase 7 — Memory and retro

**Do:**

- `mem_write` the decisions, gotchas and conventions this run produced —
  only durable rules, not a diary. Supersede, never overwrite.
- If the workflow itself failed (a gate was skipped, a record was lost, a
  model route was wrong), edit this file and say what changed and why.
- Leave the run's spec, plan and validation record in `docs/` for the next
  maintainer; leave the transient briefs/reports/diffs in
  `.superpowers/sdd/<plan-basename>/` (git-ignored).

---

## 4. Delegated analysis and review

### What it is for

- **Read-only audit:** architecture, dead code, coupling, exact truncation
  paths, token accounting, refactor slices.
- **Synthesis:** turn `research/*.md` into a decision memo with a
  recommendation and rejected alternatives.
- **Spec/plan drafting:** the design alternatives and the task decomposition,
  after the evidence exists.
- **Adversarial review:** attack a diff, a budget, a privacy claim or a
  migration. Ask for falsification, not approval.
- **Experiment design:** define the metric, the fixture, the control and the
  acceptance threshold before anyone writes the feature.

### Command shape

The native host is the first choice. A supported CLI may handle an isolated read-only review. This example accepts a prepared brief and a private directory as arguments. Keep isolation, model support and the authorization to delegate separate checks.

```sh
set -eu
: "${CODEX_BIN:?provide a trusted CLI with the requested model and effort}"
brief=$1
review_root=$2
route=$(node scripts/route-agent.mjs critical-review)
model=$(node -p 'JSON.parse(process.argv[1]).model' "$route")
effort=$(node -p 'JSON.parse(process.argv[1]).reasoning_effort' "$route")
"$CODEX_BIN" exec --ignore-user-config --disable hooks --disable multi_agent \
  --web-search disabled -m "$model" --effort "$effort" \
  -s read-only --color never --ephemeral --skip-git-repo-check \
  -C "$review_root" - < "$brief"
```

Use the authorized write scope for implementation. Run long commands in a supervised session and collect the exit status and output.

### Prompt contract

Every Codex prompt must include:

1. the repository and the exact question;
2. the files it must read first (and the files it may ignore);
3. the output format, section by section;
4. the evidence rule: file:line or URL, and a confidence tag;
5. the boundary: read-only, no vault, no `~/.dsh`, no git mutation;
6. the deliverable path and the "final message is the artifact" instruction;
7. a word/size target and a "say not run" rule.

Do not ask Codex to "review everything". Narrow it. A good prompt is a
research brief, not a wish.

### Validation

The Lead reads the answer and checks every load-bearing claim against the
repository. Codex can be wrong about a line number, a config default or an
external product's current state. Record what was accepted and what was
rejected, with the reason. A Codex claim that cannot be checked is labeled
**unverified**, not repeated as fact.

### Time box and the fallback

Codex is an accelerator, not a blocking gate. Set a wall-clock cap before the
run and keep it:

- **Read-only audit:** 30-45 minutes. The 2026-10-26 architecture audit produced
  339 lines / 47 KB in about 40 minutes at `gpt-6.1-sol` xhigh; that is the
  observed upper end, not a target.
- **Spec or plan drafting:** 20-30 minutes. A 5,000-word spec run exceeded 30
  minutes and was killed; the Lead froze the spec from the completed research
  instead. That is the correct response, not a reason to wait.
- **Scoped review:** 10-20 minutes. Give it the diff file, the spec and the
  ledger's deferred lines; do not ask it to re-derive the repository.

If the cap is hit, kill the job, write `Ruling: Codex did not finish within the
cap; the Lead freezes the spec from evidence X and Codex reviews the diff` in
the ledger, and continue. A frozen spec with a Codex review is better than a
session parked on a slow generation. The Codex output is an input to the
record, never the record itself.

---

## 5. Agent-team contract

### Shared tasks

Every delegated work item is a shared task with:

- a subject and a complete description;
- `write_scopes` (workspace-relative files/directories);
- `blocked_by` when order matters;
- acceptance criteria and the artifact path.

The owner claims the task with the current revision before working, and
completes it only after the artifact exists and the tests pass. The Lead
re-lists after a wakeup; a teammate being `inactive` is not a result.

### Briefs and reports

- `task-N-brief.md` is the single source of requirements. It contains the
  exact files, interfaces, test commands and expected results. The implementer
  never receives the whole plan.
- `task-N-report.md` is the persistent memory of the task. It contains the
  status, commits, commands, outputs, concerns and the self-review.
- Reports and review packages are files, not chat dumps.

### Review package

```sh
git log --oneline BASE..HEAD  > review.txt
git diff --stat BASE..HEAD   >> review.txt
git diff -U10 BASE..HEAD     >> review.txt
```

Use the recorded `BASE`, never `HEAD~1` (a multi-commit task loses commits).

### The fix loop

Five rounds maximum. Rounds 1–3 resume the implementer; rounds 4–5 use a
fresh implementer with a narrower brief on the code route. Each round appends a ledger line with
the addressed/open findings and the commit range. At the cap, adjudicate each
finding: fix, park with a ruling, or escalate. "Minor" findings are deferred
to the final review, never silently dropped.

### Ledger

`.superpowers/sdd/<plan-basename>/progress.md`:

```
# SDD ledger — plan: docs/superpowers/plans/<plan>.md
Base: <sha>
Task 1: complete (commits a1b2c3d..d4e5f6a, review clean)
Task 2: fix round 1/5 (2 addressed, 0 open; commits ...)
Ruling: <decision> — <why> — <what it costs if wrong>
```

After compaction, trust the ledger and `git log` over recollection. The ledger
is the recovery map; a workspace without it is a session that will re-dispatch
completed work.

---

## 6. Repository gates and non-negotiables

| Gate | Command | Proves |
|---|---|---|
| Fast staged gate | `npm run check:fast` | eslint + prettier on staged blobs, fitness tests, Unreleased gate |
| Full gate | `npm run check` | lint, format, types, full suite, pack contract, real archive |
| Tests | `npm test` | isolated suite under a throwaway `DSH_HOME` |
| Types ratchet | `npm run types` | only the files listed in `tsconfig.json` and marked `// @ts-check` |
| Pack | `npm run pack:check` | real tarball content against `files`/manifest |
| Whitespace | `git diff --check` | no whitespace damage |
| Workflow | this file | phases, records and rulings were followed |

**Non-negotiables** (from `AGENTS.md`, repeated because agents forget):

- Never edit a user's configuration; `prepack` verifies, does not build.
- No `Co-Authored-By`; no agent attribution.
- The vault is not scratch; data root derives from `DSH_HOME` in one place.
- `engines.node >=22.22.2` is a measurement, not an estimate.
- A claim needs evidence; "not run" is written as "not run".
- README pair moves together; update `README.i18n.yaml` hashes.
- New runtime dependency needs a reason in the PR text (two today:
  `schemastery`, `yaml`).
- The architecture test's `LAYERS` and `BUDGETS` are reviewed decisions, not
  auto-derived numbers. A new module or a larger file edits them together and
  says why in the commit.
- The branch model is enforced: work lands on a typed small branch, merges into
  `Vx` after the user confirms, and reaches `main` only as a `--no-ff` merge.
  Hooks are bypassable, so `pre-push` and the CI PR check are the durable gates
  (§6, *Branch model*).

### Branch model (enforced since 2026-11-06)

`main` is release history, `Vx` is the version sub-main, and all work happens on
a typed small branch. V4 also has one opt-in preview channel.

| Role | Naming | Created from | Receives | Releases |
|---|---|---|---|---|
| **main** — release history | `main` | never created; only merges land here | `--no-ff` merge from one `Vx` | every push triggers `release.yml` |
| **Vx** — version sub-main | `^V[1-9]\d*$` (`V2`, `V10`) | cut from `main` when the user announces a new major version | `--no-ff` merges from typed branches; `--no-ff` sync merges from `main` | when the user asks for a release |
| **Blood preview** | `V4-blood` | migrated from `try`, includes V4 | approved typed branches or V4 sync with `--no-ff` | new `v4.MINOR.PATCH-blood.N` tags, GitHub Pre-release only |
| **typed small branch** | `<type>/<slug>`, lowercase kebab slug (`feat/branch-model`) | the current `Vx` or `V4-blood` | direct commits and force-pushes (it is yours) | merged back into `Vx` with `--no-ff`, then deleted |

The names are matched literally:

```text
main     ^main$
Vx       ^V[1-9]\d*$
preview  ^V4-blood$
small    ^(feat|bug|doc|chore|refactor|test|perf)/[a-z0-9]+(?:-[a-z0-9]+)*$
```

`main` and `Vx` never take a direct commit, are never force-pushed, rebased or
deleted; older `Vx` branches are frozen read-only history and never become
writable again. The current version is the highest-numbered `Vx` visible in the
checkout under `refs/heads` or `refs/remotes/origin` (other remotes are not the
version line), so cutting `V3` from `main` freezes `V2`: the policy then refuses
commits, merges and pushes to the superseded branch, and the CI check receives
the same current version so a pull request into a frozen `Vx` fails there too.
Run `git fetch --prune` before you rely on "the highest visible `Vx`" — a stale
remote-tracking ref would keep a frozen branch looking current. The
implementation is `scripts/branch-policy.mjs`;
`.githooks/{pre-commit,pre-merge-commit,pre-push}` are thin wrappers around it,
and `.github/workflows/branch-policy.yml` runs its `check-pr` subcommand on
every pull request.

**Always `--no-ff`.** A fast-forward merge skips `pre-merge-commit` entirely, so
`git merge V2` run directly on `main` looks like ordinary history; only the
pre-push hook and the PR check can see it, and a direct push to `main` before
those run is exactly the mistake this model exists to prevent. A `--no-ff` merge
is the only shape the hooks can verify.

**The user confirms every small-branch merge.** Merging a typed branch into its
`Vx` needs the user's explicit go-ahead in the same session; the hooks cannot
know the conversation, so the confirmation is an environment marker:

```sh
DSH_MERGE_APPROVED=1 git merge --no-ff feat/branch-model
```

Without the marker the merge is refused — both `pre-merge-commit` and a
conflict-resolution `pre-commit` check it. If a clean merge is refused, run
`git merge --abort` and retry; if the merge already conflicted, resolve the
conflict and finish it with `DSH_MERGE_APPROVED=1 git commit` (the hook names
that command when it refuses). A `main` → `Vx` sync merge is the only exemption;
it is how a release bump on `main` comes back. A stale local `main` is not a
reason to skip the sync: `git fetch origin` then
`git merge --no-ff origin/main` is accepted, and a `git pull --no-rebase origin
main` is accepted from the fetched commit it names. Do not merge `Vx` into
`main` until the user confirms the release.

**Blood preview.** Start a typed branch from `V4-blood`. The same confirmation marker, merge shape, history protection and V4 freeze apply. Sync V4 changes with `git merge --no-ff V4` from the preview. Keep the default merge subject for a typed branch so its name survives cleanup. Only numeric version branches are eligible for `main`. Normal preview pushes run checks only. The [manual tag procedure](blood/README.md#publishing-a-preview) is the separate opt-in release path. It creates a GitHub prerelease and leaves the marketplace, default branch, stable tags and Latest alone.

**Stable release procedure.** Never commit a bump on `Vx` directly. Cut a typed
branch from `Vx` (`chore/release-X-Y-Z`, for example `chore/release-4-1-0`
for version `4.1.0`). Use hyphens in the branch name and dots in the version.
Bump `package.json` (plus
`dsh.plugin.json` and `codex/server.mjs` when they carry the version), cut the
`CHANGELOG.md` section with `node scripts/changelog-order.mjs --cut <next>
<today>`, merge that branch back into `Vx` with the marker, then merge `Vx` into
`main` with `--no-ff` and push `main`. Because the declared version has no tag
yet, `release.yml` takes its **bootstrap** path: it tags the commit the release
merge produced, creates the GitHub Release and moves the marketplace entry —
without committing anything to `main`, so `main` stays exactly release history
and the `Vx` merge is the only commit a `main` push adds. The bump path
(`release.yml` cuts `chore(release): X` itself) only runs when the pushed tree
already carries a tagged version; that commit is then on `main`, and the next
`Vx` sync brings it back with `git merge --no-ff main` (exempt from the marker).
The `checks` workflow recognises a release push mechanically — the declared
version changed from the base and `CHANGELOG.md` carries the section for HEAD's
version — so the release merge needs no special commit message, and a version
bump that forgets the section still runs the Unreleased gate.

**PR topology.** `main` ← `Vx` only (a release PR); `Vx` ← typed small branch
only (a work PR). `check-pr` fails on any other pair, so a mistargeted PR fails
in CI instead of at release time. The workflow checks out the base commit before
it runs the policy, so a head branch cannot edit the check that judges it, and
it refuses pull requests from forks outright: a fork head named `V2` would
otherwise pass a name-only check.

**Hooks are accident-prevention, not a wall.** `npm run hooks:install` points
`core.hooksPath` at this checkout's absolute `.githooks` path (a relative value
is resolved against every worktree and would silently lose the hooks in a
linked worktree) and is opt-in per checkout. `git merge
--no-verify` and `git push --no-verify` bypass the hooks, and a fast-forward
merge never reaches `pre-merge-commit`; git 2.54 also never runs `pre-commit`
for `git cherry-pick` or `git revert`, so do not land either directly on
`main`/`Vx`. The durable gates are the `pre-push` hook — which walks every
commit a push adds to `main`'s or `Vx`'s first-parent line and refuses a direct
commit or a merge from an unapproved branch even when a valid release merge sits
on top — plus the CI check, so install the hooks *and* let CI see every branch.
The CI check judges names only; commit provenance is the local `pre-push` job.

**Cleanup.** A typed branch is deleted once it is merged into its `Vx`; a
branch fully merged into `main` is deleted locally and on the remote — stale
branches are history you cannot read. Keep `backup/*` locally only: the policy
refuses to push an untyped name, so it is a local archive, not a shared branch.
Keep any branch with an open PR; do not rewrite what it points at.

**Bootstrapping a new remote.** Pushing `main` to a repository that has no
`main` yet is the only allowed creation of remote `main`, and only when its tip
is a `--no-ff` merge of a version branch; every later `main` update must be a
merge too. If you need to publish an existing `main` that is not in that shape,
that is a user decision, not something a hook can approve.

**Recovery.** A bad local `main` or `Vx` is reset, not repaired:
`git reset --hard origin/main` or `git reset --hard origin/V2`. Never force-push
a corrected history; if the remote is wrong too, that is a user decision
recorded in the ledger.

**Forbidden:** direct commits on `main`/`Vx`; force-push, rebase or deletion of
`main`/`Vx`; merges without `--no-ff`; merging a typed branch without the
user's confirmation; deleting a `Vx` branch; writing to a superseded `Vx`
branch (it is frozen).

### Refactor-specific rules

- A behaviour-preserving refactor starts and ends with the full suite green.
- Move first, rename second, change behaviour third — never in one commit.
- Keep a façade (e.g. `lib/tools.js`) when an external import path or a public
  tool surface depends on it.
- Every split updates `test/architecture.test.js` (layer table, module list,
  budgets) and runs the suite. A stale layer table fails the gate by design.
- Dead-code removal is evidence-based: an export is dead only when no
  non-test import, package export, bin entry or documented public API reaches
  it. Codex's inventory is a candidate list; the Lead verifies each one.
- No drive-by rewrites of a file a task does not own.

---

## 7. Artifact layout

```
WORKFLOW.md                                  this file (tracked)
AGENTS.md                                    house rules (tracked, local-only by ignore)
docs/p0-compatibility.md                     measured host facts
docs/<topic>-validation.md                   measured acceptance records
docs/superpowers/specs/YYYY-MM-DD-<slug>-design.md
docs/superpowers/plans/YYYY-MM-DD-<slug>-implementation.md
research/<topic>-YYYY-MM.md                  evidence files (local, git-ignored)
.superpowers/sdd/<plan-basename>/            transient run workspace (git-ignored)
  progress.md
  global-constraints.md
  task-N-brief.md
  task-N-report.md
  review-<base>..<head>.diff
```

`docs/` and `research/` are git-ignored by `.gitignore` for local maintenance
material. Important frozen records are force-added deliberately (the existing
`docs/superpowers` files are precedent); a transient brief or an experiment
output is not.

---

## 8. Templates

### 8.1 Spec header

```md
# <Feature> design

**Status:** frozen YYYY-MM-DD
**Owner:** <name>
**Amends:** <previous spec, if any>
**Evidence:** research/<file>, docs/<validation>, issue/<link>

## Problem and evidence
## Goals / non-goals
## Design
### Data model and files
### Read, write and failure paths
### Token / context budget
### Compatibility and safety
## Alternatives considered
## Acceptance criteria
## Risks and rollback
```

### 8.2 Plan header and task

```md
# <Feature> implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use
> superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (- [ ]) syntax for tracking.

**Goal:** ...
**Architecture:** ...
**Tech Stack:** ...
**Spec:** docs/superpowers/specs/<spec>.md

## Global Constraints
- <exact values, version floors, naming, budgets>

---

### Task N: <Component>

**Files:**
- Create: `lib/<file>.js`
- Modify: `lib/<existing>.js:120-160`
- Test: `test/<file>.test.js`

**Interfaces:**
- Consumes: `function(args) -> {shape}`
- Produces: `function(args) -> {shape}`

- [ ] **Step 1: Write the failing test**
```js
test('...', async () => { ... })
```
- [ ] **Step 2: Run it and see it fail** — `node --test test/<file>.test.js`
- [ ] **Step 3: Implement the minimal change** — `lib/<file>.js`
- [ ] **Step 4: Run the covering tests and see them pass**
- [ ] **Step 5: Commit** — `git add ... && git commit -m "feat: ..."`
```

### 8.3 Task brief

```md
# Task N — <title>

**Plan:** docs/superpowers/plans/<plan>.md (Task N)
**Goal:** one sentence.
**Files:** exact paths.
**Interfaces:** consumes / produces, exact names.
**Constraints:** the plan's global constraints that bind this task.
**Steps:** the plan's steps, copied verbatim.
**Verification:** exact commands and expected output.
**Report:** write task-N-report.md with status, commits, commands, outputs.
```

### 8.4 Task report

```md
# Task N report

**Status:** DONE | DONE_WITH_CONCERNS | NEEDS_CONTEXT | BLOCKED
**Commits:** <range>
**What changed:** files and one-line rationale.
**Tests run:** command + output tail (pass/fail).
**Concerns:** correctness, scope, or follow-up.
**Self-review:** what I checked and what I did not.
```

### 8.5 Codex prompt

```md
You are the assigned <analyst | reviewer> doing <audit | synthesis | plan | review>
for the project in the supplied workspace.

READ FIRST: <files>.
QUESTION: <one narrow question>.
EVIDENCE: file:line for code; URL + date for external claims; mark inference;
say "not run" for anything you did not execute.
OUTPUT: <section list>, <word target>.
BOUNDARY: read-only; no vault; no ~/.dsh; no git mutation; /tmp only.
FINAL MESSAGE IS THE ARTIFACT.
```

### 8.6 Review prompt

```md
You are a task/whole-branch reviewer. Read:
- spec: <path>
- plan: <path>
- brief/report: <paths>
- diff: <review package path>
- ledger deferred/parked: <path>
Return:
1. Spec compliance: PASS/FAIL, each requirement with file:line.
2. Quality: APPROVED / CHANGES, Critical / Important / Minor, each with a
   concrete fix.
3. New breakage in the fix diff only.
Do not fix the code. Do not pre-judge findings. "Cannot verify from diff" is
allowed; name what is missing.
```

### 8.7 Ledger

```md
# SDD ledger — plan: docs/superpowers/plans/<plan>.md
Base: <sha>
Preflight: <table rows or "clean">
Task 1: complete (commits <a7>..<b7>, review clean)
Task 2: fix round 1/5 (<x> addressed, <y> open; commits <a7>..<b7>)
Ruling: <decision> — <why> — <what it costs if wrong>
```

---

## 9. Failure modes and countermeasures

| Failure | Symptom | Countermeasure |
|---|---|---|
| Research without evidence | a confident paragraph with no URL/file:line | reject at GATE S; ask for the source or mark assumption |
| Codex route wrong | `model_not_found` or an old CLI | use the bundled 0.163+ binary; smoke-test before a long run |
| Stale plan | an implementer builds against an amended spec | freeze the spec; amendments get a new revision and a ledger line |
| Overlapping writes | two agents edit one module, one diff disappears | `write_scopes` + one implementer per task; re-list after wakeup |
| Refactor without a net | suite was red before the move | baseline green; full suite at start and end; move-only commits |
| Hot overflow regression | brief truncates items with no manifest | acceptance metric: 100% of hot IDs visible or addressable; test at 6k/9k/20k |
| Test home pollution | a test writes into `~/.dsh` | `mktemp -d`, explicit `dataRoot`/`DSH_HOME`; never a real vault |
| Docs drift | README pair diverges; changelog claims unrun tests | README pair in one commit; "not run" is a valid entry; i18n hashes |
| Context loss | controller re-dispatches completed tasks | ledger + git log are the recovery map; read them first |
| Gate skipped under time pressure | "ship it, review later" | the gate is the product; write the ruling and the cost, or stop |

---

## 10. This run — 2026-10 memory v3

- Research: `research/memory-landscape-2026-10.md`,
  `research/dsh-plugin-ui-survey-2026-10.md`
- Audit: `research/codex-architecture-audit-2026-10.md`
- Spec: `docs/superpowers/specs/2026-10-26-memory-v3-design.md`
- Plan: `docs/superpowers/plans/2026-10-26-memory-v3-implementation.md`
- Ledger: `.superpowers/sdd/2026-10-26-memory-v3-implementation/progress.md`

The run is the worked example: research files first, a Codex 6.1 xhigh audit,
then a Lead-frozen spec and three plans, disjoint implementers, task reviews, a
full gate and a push. The Codex spec run exceeded its 30-minute cap and was
killed; §4 records that fallback. The coverage task reverted a red first pass and
the Lead finished it from the saved patches: a green tree, a precise report and a
saved patch are cheaper than a red commit.

---

## 11. Copy-paste checklist

**Before research**
- [ ] `git status` clean or the local edits are explained
- [ ] baseline commands run and recorded
- [ ] ledger created; base commit recorded
- [ ] size tier named

**Before spec**
- [ ] every external claim has a URL + date
- [ ] every code claim has file:line
- [ ] the experiment (if any) used `mktemp -d`
- [ ] non-goals written

**Before plan**
- [ ] spec frozen with acceptance criteria
- [ ] task files/interfaces/test commands exact
- [ ] preflight table for shared files/interfaces
- [ ] shared tasks have `write_scopes`

**Before commit**
- [ ] `npm run check` green (or the narrow gate for the tier)
- [ ] `git diff --check` clean
- [ ] task reviews clean; final review clean
- [ ] changelog honest; README pair + hashes
- [ ] no agent trailer; no user config edit; no vault scratch
- [ ] pack check if `files`/manifest/module count changed

**Before push**
- [ ] branch is the intended one; no force-push on `main`/`Vx` (a typed branch
      may be force-pushed)
- [ ] merging a typed branch into `Vx` carries the user's confirmation
      (`DSH_MERGE_APPROVED=1`) and `--no-ff`; `main` only ever receives `--no-ff`
- [ ] commit messages are conventional and scoped
- [ ] remote is correct; push reported
