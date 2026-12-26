# Changelog

## 0.2.3 - Unreleased

- Name the reason when a terminal response has an unsupported outcome.
- Add portable profile v7 and its v8 records. `profile convert` makes a v7 copy of a v2 profile. `profile recatalog` renews its catalog snapshot.
- Check installed Pi files before loading them. Another Pi version can run ordinary profiles from a separate npm project after offline checks and an explicit selection. Pi 1.4.0 stays the default. Pi 1.11.0 passed these checks on Linux. It is not selected by default.
- Refuse changed or unapproved installations with `RUNTIME_UNAPPROVED`, `RUNTIME_DRIFT` or `CATALOG_DRIFT`.
- Save the real result when a tool times out, is cancelled or exceeds its output limit on macOS. These runs used to end as `CLOSURE_UNCERTAIN` without a result.
- Save the result of a run that ended early while a stopped `find` search was still exiting. Such a run could end as `CLOSURE_UNCERTAIN` without a result.
- Report `LIMIT_EXHAUSTED` when an ordinary agent reaches its tool call limit. A later event of the stopped run could replace it with `TOOL_ERROR: orphan tool result`.
- Add profile v8 and its v9 records for agents that select reviewed Pi extensions. The first is `pi-tool-search/v1`, which declares chosen native tools only after the model searches for them.
- Add `millforge-tool-observer/v1`, which records repeated tool failures without changing a result or a request. `inspect` lists them.
- Add `pi-compaction/v1`, which lets Pi summarize older messages in a finite run. Each summary request counts against the run's limits, and one request is kept for the answer. It is off by default.
- Add `pi-mcp-stdio/v1`, which gives an agent one read-only tool of one local stdio MCP server. The profile pins the tool. A machine-local file, passed with `run --mcp-binding`, pins the program.
- Add `millforge-reviewer/v1`, which gives an agent a `review` tool. Each review is a separate read-only run with its own records. Its requests and tool calls are reserved from the limits of the run that asked for it.
- Add `millforge memory attach`, which puts one saved notes file into a request after checking its digest, owner and scope. `inspect` shows which notes a run had.
- Prepare, start, cancel, compare and decide Harness² campaigns from the terminal UI with `/millforge harness2`. Starting and adopting need the operator's own confirmation. `/millforge select` chooses the profile for new sessions, and `/millforge profile` also shows the Pi version.
- Bundle optimizer 0.1.3, paired with this version. Older records and campaigns remain readable.
- Keep the source of both Python sidecars in the repository, with a script that rebuilds the released 0.2.2 archives. Their files have not changed.

## 0.2.2

- Add Python context-as-data in profile v5 and one host-mediated query in profile v6. On Linux, profile v5 uses the context sidecar with admission v2. Profile v6 uses the R2 query sidecar with admission v3.
- Inspect v6 and v7 capture, trace and result records offline. Preserve readback for earlier profiles and records.
- Bundle optimizer 0.1.2 for explicit install. Protected Codemode admits the bounded scripted baseline with its matching 0.2.2 base and deployment authority.

## 0.2.1 - 2026-11-24

- Write Millforge 0.2.1 in new invocation captures and retain inspection of saved 0.2.0 records.
- Pair the 0.2.1 base with optimizer 0.1.1 for new campaigns. Historical campaign readback retains the original base identity.
- Add a Pi terminal UI for ordinary v1 and v2 agent profiles. The installed PTY proof covers Linux with a scripted loopback endpoint.
- Add profile-v4 and record-v5 contracts for the optional Python R1 sidecar. Installed proof covers the admitted Linux x86-64 kernel and scripted loopback route.
- Bundle the exact optimizer 0.1.1 archive for explicit installation. Ordinary CLI commands require only the base package.
- Admit one authorized scripted Codemode baseline in a protected deployment. Verify scope and authority before dispatch. Offline inspection distinguishes a verified interrupted start from a prepared campaign.

## 0.2.0 - 2026-11-23

- Add optional profile v3 codemode through public Pi 1.4.0 with fixed model access disabled and one worker.
- Add capture, trace and result v4 with effective declaration digests, nested-call ancestry, shared budgets and explicit joins.
- Keep retained-text and trace-limit refusals reader-consistent while draining physically ended calls promptly.
- Preserve older profile/record meanings and direct no-tools generation. Offline fixtures cover actual Pi and QuickJS; native route qualification is unchanged.

## 0.1.1 - 2026-09-11

- Add the `millforge-base.cooperative-local-io.v1` native pause profile for
  Core integration, with actual invocation checkpoints, stock local I/O and
  loopback model-effect reservations, and durable invalidation before
  finalization writes.
- Add deterministic gate, path-scope, and live integration coverage for the
  native control profile.
- Preserve provider-supplied empty and whitespace-only reasoning continuations
  through response normalization and exact tool-call replay.
- Retain the vendored Forge guardrail subset at version 0.7.4.
