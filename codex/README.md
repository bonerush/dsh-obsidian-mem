# Running this memory layer under Codex

`dsh-obsidian-mem` is a **DSH host plugin**: its six tools are Cordis tool
registrations, its automation hangs off DSH events (`agent/session-start`,
`agent/turn-stopping`, the pre-step injection), and it is installed with
`dsh plugin add`. None of that exists in Codex, so the plugin itself cannot be
installed there. Its layers travel unevenly:

| Layer | Under Codex | How |
|---|---|---|
| **Protocol** — the vault layout, the `.obsidian-mem` pointer, the note frontmatter, routing, evidence/supersede rules | available by explicit selection | `codex plugin add dsh-obsidian-mem@dsh-obsidian-mem-local` |
| **Adapter** — the six `mem_*` tools over the same `lib/` | ships as an MCP server in the same plugin | the plugin's `.mcp.json` |
| **Recall injection** — the startup procedure or compatibility brief | ships as a `SessionStart` hook in the same plugin | the plugin's `hooks/hooks.json`, approved once — see *Install* |
| **Relevant notes** | `UserPromptSubmit` can offer relevant titles, paths and short excerpts | the same approved `hooks/hooks.json` |
| **Same-turn reminders** | `PostToolUse` can deliver a local convention or a pitfall excerpt | requires a trusted prompt hook and tool hook |
| **Usage feedback** | `Stop` can initiate a completion check. The current agent can report applied guidance via MCP | local checks only, no separate model |
| **Distillation** | `Stop` captures completed turns and wakes the shared queue worker | configure an HTTP model in Settings and approve the hook |
| **Memory panel** | shared Overview, Graph, Search, Health and Settings components | `node codex/panel.mjs` |

There is exactly **one copy of the memory layer**. The MCP server is
`codex/server.mjs` and the hooks are `codex/session-start.mjs`,
`codex/prompt-submit.mjs`, `codex/post-tool-use.mjs` and `codex/stop.mjs`. They import `lib/` from this
checkout. In automatic mode the first hook can inject `brief.text` from `lib/brief.js`.
The second uses `lib/prompt-recall.js`, also used by DSH. A fix in `lib/` reaches
both harnesses.

## Use a shared vault in nested folders

Open the [unified memory preview](../README.md#unified-memory-preview) in **Settings → Memory scope**. Enable it once for an existing vault. Opening an ordinary folder, a nested repository or a subdirectory then requires no new pointer. The panel shows the selected folder and how the plugin recognized it. Recall across projects asks once per vault and local settings store. Capture in new folders remains an independent opt-in.

The working directory supplied to the hooks and the root advertised to MCP should identify the same folder. Use `mem_admin(action="bind", mode="show")` to inspect the tool's area. The prompt hook can verify the launch directory or disambiguate multiple roots when the host provides matching session and turn metadata. It stores one digest per session under the private `codex-turns` directory, including in autonomous mode. The digest cannot name a path. A terminal changing directories does not by itself update a running MCP server. If verification fails, check the plugin's hook trust in Codex, supply a single active root or set `OBSIDIAN_MEM_CWD` for this server. Hooks marked modified need review before automatic features can use them.

If a prompt hook was missed, Codex Desktop can confirm that the active turn, session and launch directory match. An older digest must refer to a preceding turn in the same directory and vault.

- With only a verified launch directory and no host-selected root or fixed directory, the additional check can admit `mem_search`, `mem_read`, `mem_brief` and read-only `mem_admin` operations for the binding, projects or hot status.
- Desktop can also declare one root in the active session’s `runtime_workspace_roots`. If that root is the launch directory, the verified project is already registered and its hub matches, `mem_write` and `mem_log` can proceed without the prompt digest. The adapter rechecks the current turn under the write lock. This path cannot select a child, register a project, bind a folder, or run administrative changes. The host does not have to enable a hook for these explicit tool calls.
- If the host or a fixed setting already selects the same single directory, the check can clear a stale digest for any of the six tools. It cannot select among roots, override a directory or expand write permissions.
- Desktop may create a new rollout when a conversation resumes. The adapter checks existing dates under `CODEX_HOME/sessions` from the current day back to the start of the thread. A file from a previous day can still be active. It stops when the current evidence is complete. Each check considers up to 32,768 directory entries, with at most 8,192 in one day and 128 matching files. Repeated context records for one turn during compaction do not create a new prompt proof. It opens only records for the same session. Only the newest matching file can confirm an active turn. Up to three prior files can corroborate an older hook digest. The adapter checks up to 2 MiB per control record and normally reads the last 64 MiB in chunks of up to 1 MiB. If a large response displaced the current turn or previous proof, it can expand the window once to 256 MiB. Tool output is skipped. The adapter rechecks before delivery and can wait up to 240 ms per check for a pending record. A matching prompt digest that arrives during discovery can complete the same request without repeating it. A missing, ambiguous, moved or unreadable record can still leave the folder unverified.
- If memory is unavailable right after updating the plugin, reconnect the memory server so it loads the new code. Continue independent work without memory. Leave the vault, index and pending writes in place.
- If the initial request for host roots times out or fails during startup, the server can retry discovery once after initialization. It never replays a memory operation.

In a temporary Codex CLI 0.177.4 run, the client launched MCP in the active folder without advertising roots. A plain folder in this configuration needs a trusted UserPromptSubmit hook or a fixed directory. The MCP-only variant cannot always verify a plain folder. Run `node scripts/check-context-codex.mjs` only in a trusted checkout on a test machine. This optional test uses a disposable Codex home, a loopback response fixture and the commands from this checkout with per-invocation hook trust bypass. It never installs the plugin.

For ordinary queries, omit scope. To review known child folders, ask for `mem_brief(section="workspace")`. Cross-project examples never establish current rules. Turn off **Recall across projects** to stop suggestions while retaining exclusions and private-note checks. Legacy mode and older clients cannot enforce those checks.

## Agent-initiated notes

The agent can call `mem_write` for a confirmed decision, a verified pitfall or a preference the user explicitly states for future work. Check existing evidence before writing. Use `agent:v1:` keys only for these proactive, create-only calls. The agent skips a save when memory or saving is refused. `autoCapture: false` blocks this path and leaves explicit user requests available. See [the portable protocol](../skills/obsidian-mem/references/protocol.md#32-agent-initiated-memory) for the evidence rules.

## Choose the recall path

The standard installation retains six MCP tools and four hooks. Codex supplies the model name to each read hook. Under `auto`, the exact name `gpt-6.3-astra` selects agent-initiated reads. It skips automatic prompt search while leaving trusted same-turn tool reminders available. An unrecognized or missing model name retains the existing automatic behavior. This policy does not infer abilities from a name containing “astra” or from the embedding or distillation model.

The installer adds the short rule to the current Codex profile's global `AGENTS.md`. Preview it with `node codex/prepare.mjs --guide`. A trusted startup hook can supply the rule for a bound project when neither global nor project instructions contain it. Hooks never edit instructions. The check is a local duplicate filter, limited to 32 KiB of regular files on the working directory chain within the bound repository. An override file takes priority. Codex may omit or truncate an instruction despite its presence on disk. The first prompt hook cannot verify delivery through the transcript. A resume skips the short fallback. A new start, clear or compaction may restore it.

Codex's [Skill invocation policy](https://developers.openai.com/codex/skills) leaves the full Skill available by explicit selection. For binding, writing, recovery and review, select `$dsh-obsidian-mem:obsidian-mem` and follow its full protocol. The Codex policy is static for all models in this distribution. It does not change DSH's portable Skill. Tool permissions remain a separate control. In a non-interactive client, `approval_policy="never"` can reject even a listed read. Verify that the host permits the intended tools. The plugin never grants that permission.

Use `OBSIDIAN_MEM_RECALL_MODE` in the host environment for a manual override.

| Value | Startup history | Prompt and failure recall |
| --- | --- | --- |
| `auto` | Follows the current host and model | Re-evaluated at each supported event |
| `autonomous` | None | None. The agent can use authorized tools |
| `assisted` | None | Prompt assistance and supported failure events |
| `automatic` | Existing brief, subject to settings | Existing host behavior |

An invalid value uses `auto`. A model change affects future events. Earlier context stays in the conversation. Automatic lookup filters are best effort. Use tool permissions when a strict boundary is required. The modes above leave configured maintenance and capture independent. A trusted `Stop` can still collect completed turns when HTTP distillation and capture are enabled.

### Check the active environment

From the project directory run `node /path/to/checkout/scripts/check-codex-recall.mjs --probe [codex-binary]` if you need an inspection. It starts one ephemeral, read-only Codex app-server thread and its configured MCP servers, with native memory and apps disabled. It sends no user turn or tool call. This is an explicit check. No hook starts it. It reports the new thread's model, available readers, selected project files containing the rule, discovered Skill, and individual hook states. It does not inspect an existing conversation or confirm model use, authorization, capture settings or full instruction delivery.

`expected` describes what the hook can infer. `withKnownCapabilities` describes the route available to a client with that inventory. For example, if readers are filtered out, the host can select `automatic` when trusted recall hooks are available. A hook cannot see that filter by itself. A tool denial must be respected. Review host permissions or the hook list when the report indicates a gap.

### Fixed on-demand installation

For a project already bound to a vault and a model that reliably calls tools, the following alternative omits the prompt, startup and live tool hooks. Without a prompt witness this variant cannot issue use references or attribute recovery. Choose a fresh directory with an existing parent. Install one variant at a time because both use the same MCP server name.

```sh
node scripts/prepare-codex-on-demand.mjs "$HOME/project-recall-market"
codex plugin marketplace add "$HOME/project-recall-market"
codex plugin add project-recall@project-recall-local
```

The generated marketplace has two visible readers, a copy of `AGENTS.example.md` outside the installed plugin, and **the Stop hook by default**. Only this fixed variant also accepts `--no-stop` at generation time for a no-hook installation. The project rule is the user's choice. The fixed profile has no automatic fallback for a missing rule, no startup curation, no model switch handling and no packaged Skill. Use the full installation for manual writes and maintenance. Host tool filters do not restrict direct access to the underlying server. Reading can update private cache and activity records. A new destination is required after moving the checkout.

## Install or update

From a checkout with Node >= 22.22.2, run the same commands for a new install or after updating the checkout.

```sh
npm ci
node codex/install.mjs
```

The installer prepares the local marketplace, registers it, refreshes Codex's cached plugin and checks the installed MCP declaration. It then adds one marked block to `$CODEX_HOME/AGENTS.md` (default `~/.codex/AGENTS.md`). Start a new session to load it. The instruction applies across projects. `AGENTS.override.md` can shadow the base file. The installer leaves overrides and project files alone, preserves a matching handwritten rule and refuses to replace an edited block, a linked file or invalid UTF-8. It uses an exclusive setup lock and checks the original contents before replacement. Avoid editing the file simultaneously.

- Select a particular CLI with `node codex/install.mjs --codex /absolute/path/to/codex`.
- To skip global instructions for this run, use `node codex/install.mjs --no-guide`. To remove only the intact managed block, run `node codex/install.mjs --remove-guide`. Use that cleanup when uninstalling. Codex's own plugin removal does not run it.
- The standalone `node codex/prepare.mjs` only generates the declarations with absolute paths. Codex's raw `plugin add` copies the marketplace files without running this installer. Run the installer after a manual installation or a checkout move. Neither `npm ci` nor opening a session edits global instructions.
- Run `node scripts/check-codex-recall.mjs --probe` to inspect the selected global or project rule, the plugin's switches and the available readers. The probe cannot prove a model executed a tool.

**Then approve the hooks.** Start a session and Codex opens its startup hooks
review — a hook it has not seen before reads *"hooks are new or changed"* and
*"hooks need review before they can run"*, listed by source. Approve
`dsh-obsidian-mem`'s and recall can run from then on. Until you do, an
untrusted hook is skipped **in silence**: no error and no context. This is
measured, not assumed — a trusted run leaves an index under a fresh `DSH_HOME`
and an untrusted one leaves the directory empty (`test/codex-hooks.test.js`
carries the script half of that pair; `CHANGELOG.md` carries the transcript).

If you would rather not be asked — for automation that already vets what it runs —
`codex --dangerously-bypass-hook-trust …` runs enabled hooks without the review,
and Codex prints a warning item into the session saying so.

### The lighter variant: MCP only

If you want the tools without the skill, skip the marketplace entirely:

```sh
codex mcp add obsidian-mem --env DSH_HOME="$HOME/.dsh" -- node "$PWD/codex/server.mjs"
```

This variant has **no hooks**: they belong to a plugin, so the agent must call
`mem_brief` and `mem_search` itself.

## Open the memory panel

Run `node codex/panel.mjs` from this checkout and open the printed URL in the
Codex browser or a system browser. To open another project's memory, pass its
working directory as the first argument. The panel serves the existing DSH views
and binds to local loopback for the lifetime of the command.

**Settings** opens with the vault path, automatic recall and automatic capture. Turn off **Automatic recall** for manual search only. With trusted hooks and automatic retrieval, an explicit “continue” can now pick up an unresolved failure without extra configuration. Unified hybrid search uses an already enabled loopback provider unless disabled under **Advanced settings → Retrieval**. Read the [data boundaries](../README.md#optional-local-search-and-feedback) before using a model service.

In **Settings → Codex hooks**, the main switch pauses all four handlers and keeps individual choices. SessionStart controls startup guidance, the brief and maintenance. UserPromptSubmit controls automatic prompt lookup, turn identity and eligibility for live reminders and reports. PostToolUse controls only same-turn tool reminders. Stop controls background capture and retry confirmation. Older settings inherit the previous prompt switch for PostToolUse. Review and trust new hook commands in the host after updating. Changes save immediately under `$DSH_HOME/data/obsidian-mem/codex/hooks.json` and apply from the next event. They do not cancel queued work, clear existing context, change host trust or prevent Codex from launching a registered hook process. MCP and global instructions stay available. The switches are shared by Codex profiles using the same DSH home.

Other settings are stored in `$DSH_HOME/data/obsidian-mem/codex/settings.json`. The
panel, MCP and hooks read that file, which uses the same fields as the DSH
settings. Environment overrides for the vault and binding hint still take
precedence. Configure retrieval under **Settings → Advanced settings → Retrieval**. An authenticated
MCP embedding route can use `OBSIDIAN_MEM_EMBED_API_KEY` as its `apiKeyEnv`.

By default the current agent uses `mem_write` for durable facts and the
feedback action for applied guidance. No HTTP service is needed for either.
Codex hook metadata identifies the model but provides no callable session model.
The tested CLI did not advertise [MCP sampling](https://modelcontextprotocol.io/specification/2025-11-25/client/sampling).
The adapter never relaunches Codex to impersonate the conversation.

For optional background distillation, set `distill.transport` to `http` and set the provider,
model and base URL. Choose `egress: remote` for a remote endpoint. Set
`apiKeyEnv` to the environment variable name if the service requires a key.
With the approved `Stop` hook, finished root turns are projected to user text
and the final answer and queued locally. The worker calls the configured model
outside the hook and writes validated candidates through the same transaction
path as DSH. **Health** shows the Codex queue and its failures.

For an existing local installation, rerun `node codex/install.mjs`
to refresh the materialized files. Open a new Codex chat and review the changed hooks.

## The `SessionStart` hook

The hook uses `lib/recall-policy.js` before reading the transcript. The autonomous route avoids building a history brief. The usual startup worker and due curation check are independent. The following source and resume rules apply when the compatibility brief is selected.

- **`source: "startup"` and `"clear"`** — the two that open a conversation with no
  project context in it — inject.
- **`"compact"` injects**, and it is the one source here that changed for a measured
  reason rather than a preference. A rollout records what compaction leaves the model
  with in the `compacted` record's `replacement_history`, and the brief is not in it:
  in `~/.codex/sessions/2026/10/04/rollout-…01a106b0…jsonl` (4.0 MB, 813 lines) the
  injection is at line 9 as a `hooks.additional_context` developer message, and the
  `compacted` record at line 400 replaces the context with 102 KB that contains no
  `obsidian-mem:brief` — while the AGENTS.md developer message survives. Compaction
  therefore drops the brief, and a session that continues after one has no memory
  until something pays for it again.
- **`"resume"` is decided per session from the rollout.** A resumed conversation
  normally still carries its injection, and paying for the brief twice is the one cost
  this hook can avoid for nothing — so it injects only when the rollout shows the
  brief is *not* in the current window. `resumeVerdict()` reads at most 8 MiB of the
  `transcript_path` and answers three ways: `present` (the injection is the latest of
  the two records and the file was read whole), `absent` (no injection at all — the
  plugin was installed mid-thread, or the rollout was imported from another agent — or
  a compaction after it), `unknown` (unreadable, not a rollout, or bigger than the
  cap). Only `absent` injects; `unknown` keeps the behaviour this hook had before the
  scan existed. The scan matches the *serialized* injection
  (`"text":"<!-- obsidian-mem:brief mode=`) rather than the bare string, because the
  bare string also appears in this repository's own AGENTS.md and in any rollout that
  grepped it. Both the compact and the spaced JSON spellings are accepted, because the
  two misses are not symmetric: missing an injection costs a duplicate brief, while
  missing a compaction would read as "the brief is still there" and leave the session
  without memory. Every rollout on this machine writes the compact form.
  **Measured with the real binary** (`docs/codex-hook-validation.md`): `codex exec`
  delivers `source: "startup"` with a populated `transcript_path`, and
  `codex exec resume --last` delivers `source: "resume"` with the *same existing*
  rollout path, readable when the hook runs. The three answers were then driven end to
  end through real runs: one injection at startup, none on a resume whose rollout still
  carries it, a new one after a compaction record, and a new one for a rollout that
  never had a brief (the plugin installed mid-thread, which is also how an imported
  rollout looks). The scan stays defensive anyway — it speaks only about a file whose
  first line parses as a `session_meta` record — and `unknown` still falls back to the
  old behaviour.
- **In legacy mode, a directory that resolves to no usable project** gets the same one-shot notice
  DSH injects, from the same module (`lib/init-hint.js`): this directory is not
  bound — or its recorded directory no longer exists — here is why, and, when
  binding is the fix, the call that answers it, `mem_admin(action="bind",
  mode="local")`. The session is asked rather than left to discover the plugin by
  accident. A refusal with no wording injects nothing, `OBSIDIAN_MEM_BIND_HINT=0`
  turns the notice off, and no automatic curation pass runs, because there is no
  project to curate. The notice is the same text DSH sends, including its one-line
  fallback for a session whose `briefBudgetChars` cannot carry the full wording.

Two measured details are worth knowing before you debug it, both from codex-cli
0.146.0. The hook's `matcher` is left as `"*"` — on this event Codex matches the
session's `source`, not a tool name, so a matcher would be a second place to state
the rule above. And `timeout` is 15 seconds: a vault that hangs costs a session
fifteen seconds and then is dropped, never its start.

**It cannot break a session.** Every path writes one JSON object and exits 0 —
unreadable stdin, an unbound directory, a vault that refuses to open. Failures go
to stderr, where they belong, and only when something actually went wrong; set
`OBSIDIAN_MEM_HOOK_DEBUG=1` to also hear the reasons for the quiet paths. To turn off automatic reads without disabling Stop, use the autonomous override.

## The `UserPromptSubmit` hook

With on-demand reading the hook skips prompt searches. A trusted hook can still verify the active workspace and turn. In assisted or automatic mode, `codex/prompt-submit.mjs` searches
that project's current notes. It uses the shared recall budget and offers up
to three relevant paths with titles and bounded excerpts. Use `mem_read` for
the full note. Paths already offered in this session are skipped.

Codex runs the hook in a new process for each prompt. A private, bounded file
under `$DSH_HOME/data/obsidian-mem/prompt-recall/` tracks delivered paths,
cooldowns, the turn budget and digests of the evidence. A separate
`codex-usage/` record holds a reporting grant or veto. It cannot select a
workspace. These records contain no prompt, command output or note body.

## Live reminders and reporting

The trusted `PostToolUse` handler accepts only Bash and `apply_patch`. It
checks the current root, the host's structured command or file result and
the original prompt permission. Three matching failures or a verified
single-file change can trigger one local excerpt, up to 200 code points
inside the normal three-item, 900-code-point default limit. Explicit
`OBSIDIAN_MEM_RECALL_MODE=autonomous` turns these reminders off. When prompt
search is enabled, “continue” can recover an unresolved failure from the
last completed turn. A delivered reminder suppresses its immediate duplicate.

Only a delivered pitfall excerpt can earn a recovery association. The host
must record the hook message, a later matching successful retry and normal
completion. `Stop` can arrive before completion. A short-lived local process
checks for the completion record, with about two seconds of scheduled delays.
No resident service runs. Missing records, unsupported output, changes to
the note or permission and stale turns can all cause a missed observation.
Code Mode can also show reminders. A single literal shell invocation can
earn credit when the complete cell matches the host arguments and the
sampling order proves the retry followed delivery. Dynamic invocations
remain ambiguous. A closed multi-command cell interrupts the failure run
without suppressing all later reminders.

For decisions and preferences, the agent can report `useRef` or a specific
profile line from `useRefs` via `mem_admin(action="feedback", used=[useRef])`.
A read alone earns no credit. The plugin checks native turn metadata and the
prompt witness independently of workspace access. A desktop workspace fallback
by itself is insufficient. See [the shared protocol](../skills/obsidian-mem/references/protocol.md#33-reporting-use)
and [scoped counts and clearing](../README.md#optional-local-search-and-feedback).

Run `node scripts/check-codex-feedback.mjs` in a trusted development checkout
for scripted CLI cases. The command uses temporary profiles, a loopback
Responses fixture and a per-invocation trust bypass for this checkout only.
Set `CODEX_BIN` to test another CLI. The test does not evaluate model judgment.

The payload fields and `hookSpecificOutput.additionalContext` follow the
[Codex hook contract](https://developers.openai.com/codex/hooks). This checkout
was discovered as `userPromptSubmit` by codex-cli 0.146.0 in an isolated
`CODEX_HOME`; the hook was untrusted there, so that probe established discovery
and schema, not delivery to a live model.

## Verify

```sh
node codex/prepare.mjs --check          # 6 tools, skill and both generated files
node --test test/codex-mcp.test.js      # a real handshake, write and search over stdio
node --test test/codex-hooks.test.js test/codex-experience.test.js
```

Both test files drive the real thing as a subprocess — the server over stdio, the
hooks through `SessionStart` and `UserPromptSubmit` payloads on stdin — with a throwaway `DSH_HOME`,
vault, home directory and git repository, so they never touch your vault, your
`~/.dsh` or `~/.codex`.

**What is verified, and what is not.** Verified on this machine, against
codex-cli 0.146.0: the marketplace and the plugin install (`codex plugin list`
reports `installed, enabled`), the plugin materialises with its skill, `.mcp.json`
and `hooks/hooks.json` intact, `codex mcp list` shows the `obsidian-mem` server
`enabled`, and the server's protocol, tool surface and a real write-then-search
round-trip pass over stdio. The hook is verified further than the tools are:
`hooks/list` reports it with `source: "plugin"` and this plugin's id, a session
start with the hook trusted runs it (a fresh `DSH_HOME` gains the index it built)
where an untrusted one does not, and the brief lands in the session's own rollout
as a `developer` message — Codex's role for hook context, where DSH uses a
`user` message with a plugin source. Same text, each harness's own convention.

**Not verified: that a live Codex turn then *acts* on any of it.** A turn needs a
model this account can run, and this machine's Codex CLI rejects both the
configured `gpt-6-sol` and `gpt-5-codex` with `not supported when using Codex
with a ChatGPT account` before a tool is ever reached. Discovery, the trust gate,
injection into the session and the tool protocol are all proven with the real
binary; what a model does with the context is not.

## Where the data goes

| What | Default | Override |
|---|---|---|
| Vault | `~/Documents/dsh-memory` (the plugin's own default) | `OBSIDIAN_MEM_VAULT`, or `vaultPath` in the DSH row |
| Index, locks, receipts | `$DSH_HOME/data/obsidian-mem` — shared with DSH | `DSH_HOME` |
| Codex settings and pending jobs | `$DSH_HOME/data/obsidian-mem/codex/` | `DSH_HOME` |
| Legacy binding pointer | `<repository>/.obsidian-mem`, committed | — |
| Legacy working directory | the first client root, then the server process working directory | `OBSIDIAN_MEM_CWD` |
| Legacy unbound-session notice (the `SessionStart` hook's "this project has no memory" message) | on | `OBSIDIAN_MEM_BIND_HINT=0`, or `bindHint` in the DSH row for DSH sessions |

Sharing the data root is deliberate: one lock, one receipt set, one index for one
vault whichever harness is writing.

## What behaves differently

- Automatic recall and capture depend on trusted hooks. Capture also requires a
  configured HTTP model. Manual memory writes are available through MCP.
- **Project selection depends on the client.** The generated MCP declaration
  uses an absolute path to the server and lets Codex supply the working directory.
  In legacy mode the server prefers `OBSIDIAN_MEM_CWD` if set, then the first `roots/list` entry
  it receives. It falls back to the process working directory. Check the returned
  project before relying on it. A client using a different directory may need an
  explicit override. Rerun preparation and refresh an older installation if its
  cached MCP declaration pins the checkout directory.
- **Two harnesses can write the same vault.** They serialize through the same
  vault lock; cross-process contention is the least-tested part of the plugin
  (see the repository README's *Honest limits*).
- **A note written by Codex is foreign to the DSH side.** Ownership is proven by a
  receipt, and a hand-written note has none, so the plugin will not modify it —
  it reports the conflict instead. That is the designed behaviour, not a bug.

## Uninstall

```sh
codex plugin remove dsh-obsidian-mem@dsh-obsidian-mem-local
codex plugin marketplace remove dsh-obsidian-mem-local   # optional
codex mcp remove obsidian-mem                            # if you used the lighter variant
```

Removing the plugin deletes Codex's copy in `~/.codex/plugins/cache/` — which
takes its hooks with it, so the next session injects nothing. The
vault and `$DSH_HOME/data/obsidian-mem` are untouched — that is the point of
keeping memory in plain Markdown.
