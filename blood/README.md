# Blood memory core

The `try` branch runs Blood inside each host’s existing Node process. The runtime file is `lib/blood.wasm`. The compiler, source tree and build scripts are development inputs. The npm package includes the module and its license. Loading the six tools needs no compiler, network request or worker process for Blood.

## Build and verify

Install [Blood](https://github.com/anomalyco/blood) 0.0.27 and read the supplied skill at `~/.blood/default/share/skill/SKILL.md`. Use `wasm-ld` on the path, set `BLOOD_WASM_LD` to the executable, or use the linker bundled with rustup. The development build used macOS arm64, Blood revision `fcb6d629` and LLD 22.1.2. From the repository root run

```sh
npm ci
npm run blood:build
npm run blood:check
npm run blood:parity
npm run check
```

- `blood:build` explicitly builds a size-optimized `wasm32-unknown-unknown` library. Commit the edited source, `blood/build.json` and `lib/blood.wasm` together.
- `blood:check` checks types and ownership, runs native tests and lint, then rebuilds in a temporary directory and compares the bytes. Use `cd blood && blood test --release` for the optimized native run. If bytes differ, compare toolchain and linker versions before updating the receipt.
- `blood:parity` requires Git, tar and two V4 commits in local history. It checks seeded results, input mutations, dashboard styles and host shells against 4.1.0 (`803c401`). It also checks the current panel, graph renderer, worker and screenshots against V4 `b9242db`. It needs no vault or model. Shallow checkouts and source archives can still run the normal test suite.
- `npm run check` uses the shipped module, verifies the source receipt and inspects a real archive. Packaging never installs Blood or rebuilds the binary.

## Host boundary

| Area | Blood | JavaScript |
| --- | --- | --- |
| Calling a tool | Invocation plan, field lists, administrative defaults and agent save policy | DSH registration, MCP schemas, argument validation and execution |
| Writing a note | Destinations, file name budgets, lifecycle links, archive selection and log insertion | Host Unicode normalization, YAML, directory ownership, locking, hashing, atomic publication and recovery |
| Searching and reading | Sparse scores, vector batches, graph propagation, fusion, excerpts, section windows and context ranking | SQLite, tokenization, local permissions, source verification and optional providers |
| Session recall | Selection, eligibility, repeat suppression, prompt and brief budgets, cursor rotation and receipt transitions | Host events, turn identity, language cues, quote verification, session storage and delivery |
| Capture and review | Event windows, merge eligibility, processed intervals, evidence downgrades, repeat failures, duplicate groups, findings and summaries | Event projection, model calls, queue persistence, source rereads and applying approved changes |
| Graph and panel | Directed link deduplication, degree ranking and visible endpoints | Link resolution, locale collation, existing sidebar, settings and D3 worker |

## Extending the engine

`package.blood` sets an empty capability list. The compiled module has no imports. `lib.blood` dispatches pure operations over bounded UTF-8 frames. `cosines` takes rows of doubles directly. `graph_order` exchanges packed 32-bit node indices and directed endpoints with the host. Names and note text stay in JavaScript. The browser runs the shared V4 panel and D3 worker without a second Wasm instance. For Markdown sections the host can send well-formed text directly as UTF-8. The original JSON operation handles ill-formed UTF-16 and remains available for compatibility. The host owns the exchange allocation and copies out results before releasing it. A larger output buffer can repeat a calculation. A tool call or file write must never be retried as part of that mechanism.

Keep private data out of operations that need only a flag, character count or identity. For example, the failure policy receives committed sequence numbers, safe tool names and known failure categories. The guest cannot select a workspace, authorize a different project, open a vault or call a model.

Add a native test for each new decision and exercise it through the public tool or hook. If observable V4 behavior is intentionally changing, record the reason and a focused regression in the changelog. For Desktop recovery use `test/context-roots.test.js` and the [Codex adapter notes](../codex/README.md). Use disposable profiles and vaults for every probe.
