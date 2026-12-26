# Millforge: portable profiles and finite Pi runs

Millforge 0.2.3 supports native profiles, opt-in Pi Codemode and
optional Python execution. Native reasoning choices and public Luna OAuth
retain their existing contracts. The M3 Luna OAuth proof covers its exact Linux artifact and route.
Automatic in-run OAuth refresh remains unqualified.

## Install

The npm package requires Node 22.19.0 or newer and pins both Pi packages to
1.4.0. To run it with another Pi version, see [Use another Pi version](#use-another-pi-version). The historical `millforge` Python package is distributed separately on
PyPI.

Install Millforge 0.2.3 from npm.

```sh
prefix="$HOME/.local/millforge"
npm install --prefix "$prefix" @millrace-ai/millforge@0.2.3
"$prefix/node_modules/.bin/millforge" profile validate "$prefix/node_modules/@millrace-ai/millforge/profiles/generate"
```

To verify a staged 0.2.3 tarball, install it into a separate prefix.

```sh
prefix="$HOME/.local/millforge-candidate"
npm install --prefix "$prefix" /absolute/path/millrace-ai-millforge-0.2.3.tgz
"$prefix/node_modules/.bin/millforge" profile validate "$prefix/node_modules/@millrace-ai/millforge/profiles/generate"
```

From a built source tree, use `node /absolute/millforge/dist/node/src/cli.js`. Pure commands do not load Pi. Owned run and auth-command children load public Pi only after their environments exist.

## Use another Pi version

Millforge installs Pi 1.4.0 by default. That installation needs no setup, and
each launch compares its Pi files with the digests in this release.

To use another version, create a separate npm project for it. Millforge starts
there only after you have reviewed a recipe, run the offline checks and selected
the result. Your default installation stays as it is.

1. Create an empty project that installs the same Millforge archive. Add an
   exact root override for every `@earendil-works` package. This example shows two:

   ```json
   {
     "private": true,
     "dependencies": {"@millrace-ai/millforge": "file:millrace-ai-millforge-0.2.3.tgz"},
     "overrides": {"@earendil-works/pi-ai": "X.Y.Z", "@earendil-works/pi-coding-agent": "X.Y.Z"}
   }
   ```

2. Create and review `package-lock.json`, then run
   `npm ci --ignore-scripts --omit=dev`. Keep the npm cache for the next steps.
3. Get `conformance/pi-runtime.mjs` from the source tag of your Millforge version.
   It is a separate file and not part of the npm package. Draft the recipe:

   ```sh
   mkdir /absolute/project/millforge-runtime
   node pi-runtime.mjs facts --project /absolute/project --artifact ARCHIVE --cache NPM_CACHE \
     --source-commit PI_COMMIT --capabilities generate,agent,openai-completions > recipe.json
   ```

   Compare it with the Pi release you meant to install, then save it as
   `millforge-runtime/recipe.json` in the project.
4. Run the checks with the SHA-256 of the recipe you reviewed. They use a scripted
   loopback peer and a synthetic key. They need `rg` on `PATH`, and `tui` also
   needs the `script` command:

   ```sh
   node pi-runtime.mjs check --project /absolute/project --artifact ARCHIVE --cache NPM_CACHE \
     --recipe-sha256 RECIPE_SHA256
   ```

5. Read `conformance.json`. If you accept it, select the capabilities you want:

   ```sh
   node pi-runtime.mjs select --project /absolute/project --artifact ARCHIVE \
     --recipe-sha256 RECIPE_SHA256 --conformance-sha256 REPORT_SHA256 \
     --capabilities generate,agent,openai-completions
   ```

Run the new installation by its absolute path,
`/absolute/project/node_modules/.bin/millforge`. To go back, use the earlier
path again. A running session keeps the installation it started with. Leave both
directories unchanged until their sessions have closed.

These capabilities can be selected: `generate`, `agent`, `openai-completions`,
`anthropic-messages`, `pinned-catalog` and `tui`. All of them need the ordinary
checks. OAuth, Responses, Codemode, Python and the optimizer run only on the
default installation.

Another Pi version runs only [portable profiles](#profile-v7-portable-profiles).
Every launch checks the approval, the package graph and the metadata of every
installed file, and compares the Pi files and the lock with the recipe, before it
loads Pi. Copying or restoring the project changes the metadata. If the contents
are the same, run `select` again. After any other change, including a new Node
version, start again with `facts`.

| Code | Meaning | What to do |
| --- | --- | --- |
| `RUNTIME_UNAPPROVED` | An approval file is missing, invalid or does not cover a required check. | Follow the steps above, or use the default. |
| `RUNTIME_DRIFT` | Files, versions or the environment differ from what was approved. | See the paragraph above. For the default, reinstall Millforge. |
| `CATALOG_DRIFT` | The installed model catalog differs from the profile's snapshot. | Review the change with `profile recatalog`. |

`auth` and `optimize` commands also refuse when the default Pi files have changed.
`inspect` does not need Pi and always works.

A trial and an approval are different things:

- A **trial** lets the checker exercise an installation before anyone has approved
  it. `MILLFORGE_RUNTIME_TRIAL` names a loopback address. Every model request goes
  there, and real credentials are refused. Its runs are recorded as `trial`. With
  another Pi version, a trial still needs a recipe that matches the installation.
  A recipe allows trials and nothing else. A `trial` record is not an approval.
- An **approval** is the operator's decision. It exists only after `check` has
  saved a report and `select` has recorded the reviewed recipe, that report and the
  chosen capabilities in `selection.json`. Only then can another Pi version run
  without a trial, with your endpoint and credentials. Its runs are recorded as
  `approved`. A capability cannot be selected if one of its checks failed. The
  default Pi needs no approval, and its runs are recorded as `default`.

`check` saves a report either way, unless you interrupt it. The terminal check
follows every process that the TUI starts. If one outlives the TUI, the check
fails and the checker ends that process. The checker looks several times a second,
so it can miss a process that detaches and loses its parent between two looks.

The approval protects against accidental changes. A user who can write to the
project can also replace its approval files.

## Terminal UI

Launch Millforge from a Linux or macOS terminal with `millforge` or
`millforge tui`. Both standard input and output must be terminals. Use
`millforge tui --profile DIR` to select a directory for that session. Otherwise,
the launcher uses the saved selection. With no selection, Millforge prints the
command to select the installed agent example. Configure its endpoint before
relaunching.

Pi provides the editor, transcript, streaming and turn controls. The launcher
admits ordinary profile-v1, profile-v2 and profile-v7 agents with no
authentication or a named environment credential. Interactive OAuth is unavailable. Use finite
`millforge run` for OAuth and profile-v3 Codemode. The TUI refuses Python R1
profiles.

| Command | What it does |
| --- | --- |
| `/millforge profile` | Shows the Pi version and its installation, the profile, model and tools of this session. |
| `/millforge select [DIR]` | Shows another profile and saves it as the one for new sessions, like `millforge profile select`. |
| `/millforge harness2 [CAMPAIGN]` | Prepares, starts, cancels, compares and decides a Harness² campaign. |

The open session always keeps its profile and its Pi version. A new selection, or
a change of the installation, takes effect the next time you start `millforge`.

### Harness² campaigns in the terminal UI

`/millforge harness2` is a menu over `millforge optimize`. It needs the
[optional optimizer](#optional-optimizer). If the optimizer is missing or does not
match, the menu says so and accepts the path of another one for this session.
Campaigns need the default Pi installation, so a session on another one does not offer them.

1. **Prepare.** Name your campaign file, choose the profile to improve and name a new
   directory. The view then shows the profile, target, task, allowed changes and budget.
   The profile can be the one of the campaign file, the one of this session or another
   profile v2 with the same model, endpoint and sign-in. A campaign with another profile
   needs a new name, and drops the bindings of the campaign file. Its own campaign file is
   saved beside the new directory as `DIR.campaign.json`.
2. **Start.** Approve the shown budget by typing the campaign's name, or name an
   approval file from its owner. Either approves only the campaign that is shown. It is
   saved in `CAMPAIGN-approvals/`, beside the campaign.
3. **Follow.** You can go on working. The status line shows that the campaign is
   running and for how long. The optimizer reports no finer progress. One campaign can
   run in each session.
4. **Compare.** When it has ended, open the campaign again. You see the checks,
   requests, tool calls and time of each candidate, the recommendation, and every
   change from your profile.
5. **Decide.** Adopt the recommended candidate, or decline. The prompt shows the
   destination, the evidence and the changes. Either decision is recorded in a new
   directory, and nothing is adopted without this step. You can then use the adopted
   profile for new sessions. Only a completed search can be decided.

The optimizer checks each step and keeps the records. A campaign starts once. If it
was cancelled or interrupted, you can read it but not start it again. If a decision was
interrupted, the menu finishes that same decision and offers no other.

A campaign belongs to its terminal. Leaving the UI or losing the terminal cancels the
campaign and waits up to 30 seconds for its processes to end. Ctrl-C ends that wait. The
launcher says so if a process is still stopping or its end could not be confirmed. It then
exits with 3, unless a signal ended the session. Use `millforge optimize run` for a campaign that should outlive the session.

The menu starts and decides only campaigns for profile v2. Codemode campaigns can be
read here, and need the command line for everything else. Running a campaign needs
the Linux containment that its qualification names, also where the UI itself runs on
macOS. `optimize candidate`, `optimize assess` and library entries stay on the command
line.

The TUI keeps session history in memory and produces no finite invocation
records. Finite run budgets and settlement apply to `millforge run`. Installed
terminal proofs with scripted loopback endpoints cover the session, choosing a profile,
resizing, interruption and exit on Linux and macOS. On Linux they also cover the campaign
menus, with the optimizer's test peers in place of containers. No campaign has run in
deployed containment from the UI.

## Profile v2: reasoning and Luna OAuth

Use v2 for the amended runtime. The shipped `profiles/generate` and `profiles/agent` directories remain legacy v1 examples with their original fixed-off semantics. Profile v2 produces only coordinated v3 records; old saved records retain their meaning.

Save this manifest as `/absolute/luna-profile.json`, then use `profile create /absolute/luna --from /absolute/luna-profile.json`:

```json
{
  "schema": "millforge-profile/v2",
  "profile_id": "luna",
  "revision": 1,
  "mode": "generate",
  "runtime": {
    "pi_version": "1.4.0",
    "binding_version": 2
  },
  "model": {
    "provider": "openai",
    "api": "openai-responses",
    "id": "gpt-6-luna",
    "base_url": "https://api.openai.com/v1",
    "auth": {
      "kind": "oauth",
      "provider": "openai"
    },
    "context_tokens": 272000,
    "max_output_tokens": null,
    "metadata": {
      "source": "pinned-catalog",
      "overrides": {}
    },
    "compat": {}
  },
  "instructions": "Complete the supplied task and return its requested result.",
  "sampling": {
    "temperature": null,
    "top_p": null
  },
  "tools": [],
  "assets": [],
  "capabilities": {
    "extensions": [],
    "packages": []
  },
  "limits": {
    "model_requests": 1,
    "tool_calls": 0,
    "elapsed_seconds": 300,
    "model_timeout_seconds": 295,
    "tool_timeout_seconds": 30,
    "input_bytes": 1048576,
    "context_bytes": 16777216,
    "output_bytes": 1048576,
    "tool_output_bytes": 1048576,
    "trace_bytes": 16777216
  },
  "terminal": {
    "format": "text",
    "required_keys": [],
    "outcome_key": null,
    "outcomes": []
  }
}
```

These finite budgets are example operator choices. Omitted `reasoning` selects Millforge's pinned medium mirror of Pi 1.4.0, clamped through its public capability API. Direct Luna supports explicit `off`, `low`, `medium`, `high`, `xhigh` and `max`; explicit `minimal` refuses. Off is optional. Capture separates authored absence, resolved choice, mapped effort and later wire observations; none attests backend-effective effort. Native thinking/signatures/encrypted continuation stay private in memory, separate from saved public projections.

Null sampling and token ceiling are required on this sign-in route because the pinned adapter drops those fields. No server output-token cap is claimed. Actual count/time/byte guards remain. `context_tokens` is a reported-input stop threshold, unknown when native usage is absent. Omitted cache preference retains native short hints; explicit `none` suppresses supported hints. OAuth `long` refuses. No warming inference is added.

Prefix these commands with the absolute Millforge CLI path.

```text
auth login --provider openai --auth-home /absolute/millforge-auth
auth status --provider openai --auth-home /absolute/millforge-auth
auth refresh --provider openai --auth-home /absolute/millforge-auth --min-validity-seconds 600
run --profile /absolute/luna --request /absolute/request.json --output-dir /absolute/new-run --auth-home /absolute/millforge-auth
auth logout --provider openai --auth-home /absolute/millforge-auth
```

Bind the digest from `profile show` in ordinary request v1. Auth defaults to `$XDG_CONFIG_HOME/millforge/auth`, falling back to `$HOME/.config/millforge/auth`, resolved before the owned environment changes HOME. Foreign stores, symlinks and API-key entries refuse. There is no key/token literal, Codex credential extraction or Platform-billing fallback. Pure profile/inspect commands never open the home.

Login presents the public browser URL interactively and listens on exactly `127.0.0.1:1455`. Product receipts save no URL/state/callback/token values. A port conflict refuses. Remote sign-in needs an operator-arranged loopback SSH forward; the product adds no proxy or browser dependency. Keep same-home auth commands and runs sequential. Existing connections are not silently registered again; recovery needing a fresh registration requires the user's later choice.

First worker admission needs a stored lease covering the full original run plus Pi's five-minute refresh threshold. Check status/refresh deliberately first. The worker uses a selected read-only memory snapshot; automatic in-run refresh remains unqualified. Auth cancellation waits for a started SDK operation/persistence. The SDK's 15-second timeout bounds its refresh token exchange, not the login code exchange or whole command/persistence. Potential registration or unfinished persistence yields uncertainty, never false closure.

Auth receipts use a new exclusive 0600 file, default `auth-home/receipts/<UUID>.json`; `--receipt FILE` selects another new path. Status is completed/failed/cancelled/uncertain. Net snapshot changes count store mutations; unobservable refresh starts are null. Pre-capture capability/auth refusal exits 2 and leaves only owned Pi/temp directories plus `diagnostic.json`, without completed-run records.

## Profile v7: portable profiles

Profile v7 is profile v2 without a fixed Pi version. Convert an existing v2
profile into a new directory:

```text
profile convert /absolute/v2-profile /absolute/v7-profile --id NEW_ID
```

The command prints the differences and leaves the source unchanged. Only two
parts change:

- `runtime` is `{"binding_version":3,"requires":[...]}`. `requires` lists what the
  profile needs from Pi, such as `agent` and `openai-completions`. It must match
  the rest of the profile. `--pi-version X.Y.Z` adds an exact `pi_version` pin.
- `pinned-catalog` metadata gains a `snapshot` with the digests of the catalog file
  and the model entry. If the installed catalog differs, the run stops with
  `CATALOG_DRIFT`. `profile recatalog SOURCE DEST --id NEW_ID` makes a new profile
  with the current entry and shows what changed.

Other profile versions keep their fixed Pi 1.4.0 and cannot be converted.

Runs write capture, trace and result v8. The capture's `runtime` field records the
Pi packages and digests measured at launch, and any approval that was used.
`inspect` reads these records without Pi.

## Profile v8: selected Pi extensions

Profile v8 is a profile v7 agent that also selects reviewed Pi extensions. It names
each one in `capabilities.extensions`, adds that extension's own field, and lists
its capability in `runtime.requires`. Millforge refuses unknown names, missing or
extra fields, packages and combinations that it has not reviewed.

An extension is code with the same access as Millforge itself. Selecting it is a
decision to trust it, not a sandbox. Millforge loads only the factories below, checks what each one registered, and never searches your home
directory or project for others.

| Extension | Field | Capability | What it adds |
| --- | --- | --- | --- |
| `millforge-reviewer/v1` | `reviewer` | `reviewer` | Lets the model ask a separate read-only run to check something. |
| `millforge-tool-observer/v1` | `tool_observer` | `tool-observer` | Records when tool calls keep failing in the same way. |
| `pi-compaction/v1` | `compaction` | `compaction` | Lets Pi summarize older messages when the context fills up. |
| `pi-mcp-stdio/v1` | `mcp` | `mcp-stdio` | Adds one read-only tool of one local MCP server. |
| `pi-tool-search/v1` | `tool_search` | `tool-search` | Declares some tools only after the model searches for them. |

Version 8 runs only with the default Pi, through `millforge run`, with the
`openai-completions` or `anthropic-messages` API. Trials, other Pi versions, the
terminal UI and the optimizer refuse it. An Anthropic OAuth token (`sk-ant-oat…`) as
the key is refused with `INCOMPATIBLE_ROUTE`, because Pi then adds its own system
text and renames native tools. Codemode stays in profile v3. A Codemode
script can call a deferred tool before any search, so the two cannot be combined.

### Tool search

```json
{
  "schema": "millforge-profile/v8",
  "runtime": {"binding_version": 3, "requires": ["agent", "openai-completions", "tool-search"]},
  "tools": ["read"],
  "capabilities": {"extensions": ["pi-tool-search/v1"], "packages": []},
  "tool_search": {"deferred": ["grep", "write"]}
}
```

This shows only the fields that differ from profile v7. `tools` are declared from the
first request. `deferred` names further native tools, which must not also be in
`tools`. The model sees neither their names nor their schemas until it calls
`tool_search`. The search ranks deferred tools by how well their name, description
and schema match the words of the query, and can load several. The next request
declares them, and they stay declared until the run ends. Every run starts again
without them.

- A search counts as a tool call.
- A call to a deferred tool that has not been declared fails and has no effect. The
  model can search and try again.
- A call to a tool outside the profile ends the run with `TOOL_ERROR`.
- A model whose `compat` declares new tools inside messages is refused with
  `UNSUPPORTED_CAPABILITY`, because Millforge cannot check those requests.
- If a request declares anything other than the exposed tools, it is not sent and
  the run ends with `INCOMPATIBLE_ROUTE`.

Deferring saves space in the early requests and costs one more request when a tool
is needed. In the scripted lookup task, six tools took 4,354 bytes in the first
request and 1,333 bytes with five of them deferred. The whole task took one more
request, and both runs sent about the same number of bytes. Defer tools that most
runs do not need.

Runs write capture, trace and result v9. The capture lists the extensions and the
deferred tools with the digests of their schemas and descriptions. Each
`provider_payload` record has the declared tool names, their size and the digest of
the system prompt, which gets a few lines for each found tool. `tools_exposed` names
what a search added. `inspect` checks that these agree.

### Tool observer

```json
"capabilities": {"extensions": ["millforge-tool-observer/v1"], "packages": []},
"tool_observer": {"repeated_failures": 3}
```

The observer looks at each finished tool call, including invalid and blocked ones.
It counts failures in a row of the same tool with the same first 4,096 characters
of output, and flags a call when the count reaches `repeated_failures` (2 to 16).
It is advice for you, not for the model: it cannot change a tool result, stop the
run or cause another model request.

The trace has one `tool_observation` after each call. `inspect` repeats the count
from the saved calls, refuses a record that differs, and lists the flagged calls
under `advisories`. If the observer fails or takes longer than 250 ms, the
observation has the status `failed` with `ERROR` or `TIMEOUT`, the count starts
again and the run continues. A call that was stopped is recorded as `CANCELLED`.

### Compaction

```json
"capabilities": {"extensions": ["pi-compaction/v1"], "packages": []},
"compaction": {"reserve_tokens": 16000, "keep_recent_tokens": 20000, "summary_requests": 4}
```

Compaction is off unless a profile selects it. When the next request would leave
fewer than `reserve_tokens` free in `model.context_tokens`, Pi asks the model to
summarize the older messages and continues with that summary. Token counts are Pi's
estimates. Set `reserve_tokens` above `max_output_tokens`.

- The system prompt stays as it is. Every later request also has the original task
  word for word. About `keep_recent_tokens` of recent messages stay, and tool calls
  stay with their results. Everything else is only as good as the summary.
- A summary is a normal model request. It counts against `model_requests` and its
  text against `output_bytes`. All summaries of a run together can use at most
  `summary_requests`.
- Pi can need two requests for one summary. Millforge knows the number before the
  first is sent, and skips the compaction if they would not leave a request for the
  answer.
- There are no retries. If the provider fails, cuts off a summary or returns an empty
  one, the run ends with that error. Cancelling also stops a summary.
- Only this trigger is used. A length stop or a context overflow ends the run as it
  does without compaction, and nothing is summarized after the final answer.

The trace has `compaction_start` and `compaction_end` around the summary requests,
or `compaction_skipped` with the reason: `FINAL_RESERVE`, `SUMMARY_LIMIT`,
`FINISHED`, or `TRIGGER` if Pi ever asks for another kind of compaction. The full tool
results stay in the trace. `inspect` checks the budget and the number of requests
again. It cannot compute the digest of a summary again, or notice that a
`compaction_skipped` record was removed.

In a scripted task with an 8,000-token window, the run without compaction failed.
With it, the run finished and still used a fact from the first file. It made 13
requests instead of the 10 needed with a large window. No real model has been
tested, so check how well yours summarizes before you rely on it.

### One MCP tool

A profile can add one read-only tool of one local MCP server that speaks over stdio.
The profile names the server and pins the tool. A separate file says which program
that is on this machine, so the profile stays portable.

```json
"capabilities": {"extensions": ["pi-mcp-stdio/v1"], "packages": []},
"mcp": {"server": "parts", "tool": "lookup_part", "tool_sha256": "<digest>", "result_bytes": 4096}
```

```json
{
  "schema": "millforge-mcp-binding/v1",
  "server": "parts",
  "command": {"path": "/usr/bin/node", "sha256": "<digest>"},
  "args": ["/opt/parts/server.mjs"],
  "files": [{"path": "/opt/parts/server.mjs", "sha256": "<digest>"}],
  "environment": []
}
```

```sh
millforge run --profile PROFILE --request REQUEST --output-dir NEW_DIR --mcp-binding BINDING
```

Use `shasum -a 256 FILE` for the file digests. An argument that is the absolute path
of a file must be listed in `files`. List the other files that the server loads too,
because Millforge checks only what is listed. For `tool_sha256`, run once with 64
zeros. The run stops before any model request, and `diagnostic.json` in the output
directory has the digest that the server's tool has now. Read the tool's description
and schema before you pin it, because the model will see both. The digest covers
the whole tool as the server lists it.

**What the server gets.** Millforge starts the program itself, without a shell. The
server gets `PATH=/usr/bin:/bin`, `LANG`, and an empty directory of the run as its
working directory, `HOME` and `TMPDIR`. Name further variables in `environment` to
pass them from your shell. The capture has only their names. Values of 8 or more
characters are replaced with `[redacted]` in results and errors of calls, and in the
server's name and version. A tool list cannot be redacted, because the tool is pinned.
The run stops before the model or a record gets one if it has such a value in the
selected tool or in the name of another, and names the variable. This also happens
with an ordinary word, such as `production` in a description. A value that reaches
the model another way, such as from a file, is not hidden. The server is not told the
workspace path. No other MCP configuration is read.

This limits what Millforge hands over, not what the program can do. A server runs
with your rights and can read your files and use the network. `readOnlyHint` is
required, but it is only the server's own statement.

**What the model gets.** One tool, named `mcp__SERVER__TOOL`. The server may offer
others. They are listed in the capture and cannot be called.

- Only plain text reaches the model. Other content, or more than `result_bytes` (at
  most 20,480), becomes a failed call with the reason. Structured content, server
  instructions, log messages and error output are dropped.
- If the server stops or sends something that is not valid, the call fails and is
  not repeated. The next call starts the server again, at most four times in a run.
- Before each start, Millforge checks the pinned files again. If they differ, or if
  the server changes any of its tools during the run, the run ends with
  `UNSUPPORTED_CAPABILITY`.
- A call that takes longer than `tool_timeout_seconds` ends the run with `TIMEOUT`.
  The same limit applies to the start of the server.

At the end, Millforge closes the server's input. It ends the server and its process
group if they are still there after half a second, and reports `CLOSURE_UNCERTAIN`
if they stay. It does the same if its own worker process is lost. A process that the
server moves to another group is not followed.

The capture has the server's name and version, the names of its tools, and the full
local paths and digests of the pinned program and files. It has a digest in place of
the arguments. The trace has `mcp_connection`
when a connection ends early, and for each later start, whether it worked or failed.
`inspect` checks the order. It cannot notice that the last or all of these records
were removed.

MCP can be combined with the observer and compaction, but not with tool search.
HTTP servers, sign-in, resources and prompts are not supported.

### Reviewer

```json
"tools": ["read", "grep", "edit"],
"capabilities": {"extensions": ["millforge-reviewer/v1"], "packages": []},
"reviewer": {
  "instructions": "Check the named files against the rules. Name each problem and its file.",
  "tools": ["read", "grep"],
  "reviews": 2,
  "limits": {"model_requests": 6, "tool_calls": 10, "elapsed_seconds": 120, "result_bytes": 8000}
}
```

The model gets one more tool, `review`, with a `task` text. Each call starts a
separate run in the same workspace, waits for it and returns its answer. The reviewer
uses the same model, route and key. It sees its own instructions and the task, and
nothing else: not the conversation, the profile's instructions or its assets.

- `tools` can name `read`, `grep`, `find` and `ls`, and only those that are also in the
  profile's `tools`. Like the same tools in the parent, they can read outside the
  workspace. A reviewer has no extensions, so it cannot start another review.
- `reviews` is the most reviews in one run, 1 to 4. They run one at a time.
- `model_requests` and `tool_calls` are reserved from the run's own limits before a
  review starts, and one model request is always kept for the answer. Afterwards only
  what the review used is counted. If a review saved no records, the whole
  reservation is counted. The byte limits apply to each review separately, with the
  same values as the run.
- `elapsed_seconds` includes starting the reviewer, which takes some seconds, and
  five seconds for its cleanup. It must be at least five seconds less than
  `tool_timeout_seconds`.

If the budget or the time does not allow a review, the call fails with the reason and
nothing is started. It also fails if the task has more than 8,000 bytes, or if the
review fails, runs out of its limits or answers with more than `result_bytes`. The
model can go on in each of these cases. As with any tool, a call with more than
16,384 bytes of arguments ends the run. If Millforge cannot confirm that a review's
processes have ended, the run ends with `CLOSURE_UNCERTAIN`. Cancelling the run also
cancels the review, and the run closes only after the review has ended.

Each review has its own complete records in `reviews/1`, `reviews/2` and so on, which
`inspect` also reads as runs of their own. The parent's trace has `review_start` with
the reservation and `review_end` with the outcome, the digest of the result and the
charge. `inspect` checks all of them together and lists the reviews with their
requests, tool calls and token usage. `counts` in the parent's result covers only the
parent's own work, so add the two for the total. Usage is `null` when it is unknown.

In a scripted task with a known mistake in a file, the run with a reviewer found it
and the run without one did not. It cost five model requests instead of one. The
script decided both outcomes, so this shows that the parts work together, not that a
real model reviews well. No real model has been tested.

A reviewer can be combined with the observer only.

### Adding another extension

There is no general plugin interface. Each extension is reviewed and added to the
table in `src/contracts-v9.ts` with a fixed factory, fixed options and the exact
tools and handlers it may register:

- **Tool search** uses Pi's factory and one new kind of evidence, the exposed tools.
- **The tool observer** is Millforge's own factory with one handler and no tools.
- **Compaction** turns on Pi's own setting, with a Millforge factory that guards it.
- **The reviewer** is Millforge's own factory with one tool. The process that started
  the run also starts each review, as an ordinary run of its own.
- **MCP** uses Pi's factory with Millforge's own transport, which starts the server
  and checks each message. The profile has the portable part of the selection, and a
  binding file has the part that belongs to one machine.
- **Codemode** uses Pi's factory in profile v3. Its nested calls need their own
  budgets and records, so it is not one more row in this table.

## Notes from earlier runs

A run starts without any memory of earlier ones. To give it saved notes, choose one
snapshot file yourself and attach it to the request:

```text
{"schema":"millforge-memory/v1","owner":"build-team","scope":"acme/queue","created_at":"2026-12-26T10:00:00Z","provenance":[{"source":"design run 14","sha256":"<digest>"}]}
Decision: the queue uses SQLite in WAL mode.
```

```sh
millforge memory attach --request REQUEST --snapshot FILE \
  --owner build-team --scope acme/queue --sha256 DIGEST --output NEW_REQUEST
```

The first line of the file is JSON and the rest is plain text, at most 256 KiB
together. `provenance` has 1 to 16 sources, each with a digest or `null`. `DIGEST`
covers the whole file, as in `shasum -a 256 FILE`. Nothing is written if the digest,
the owner or the scope differ from what you name.

The new request has the exact bytes of the file as its first context entry, after one
line that calls them information and not instructions. Its `correlation` has their
digest as `millforge_memory_sha256`. Run it like any other request. This works with
every profile except v5 and v6, which give the context to Python as data.

- The notes count against `input_bytes`, including the header. The supplied profiles
  allow 256 KiB for the whole input, so the largest snapshot does not fit in them.
- `run` checks the notes and their digest again before it creates anything. It refuses
  notes that were changed, moved or lost their digest. The rest of the request is
  yours to change. Only `attach` compares the owner and the scope with your choice.
- `inspect` shows the owner, scope, sources, digest and size under `memory`, also
  after the original file has changed or is gone.
- A request without a snapshot gets no notes and no warning.
- Notes go only to the run itself, not to its reviewer.

Millforge does not write, search, merge or expire notes, and does not check whether
they are true or whose they are. The owner, scope and sources are what the file
states. Whoever accepts a snapshot decides that. A model can also follow notes as if
they were instructions, so attach only what you would put in the task yourself.

## Profile v3: optional codemode

To select codemode, retain all required v2 manifest fields and use this capability-specific portion:

```json
{
  "schema": "millforge-profile/v3",
  "mode": "agent",
  "tools": ["read", "write"],
  "capabilities": {"extensions": ["pi-codemode/v1"], "packages": []}
}
```

The complete profile retains runtime `{ "pi_version":"1.4.0", "binding_version":2 }` and the existing native model/auth, sampling, reasoning, cache, assets, terminal and limits rules. Tools are a nonempty subset of the seven native names. Select codemode through capabilities. Do not add it to `tools`. Profile commands and run/inspect use their existing CLI forms.

Millforge calls only the public `createCodemodeExtension({models:false,mode:'on',inlineBudget:3000})`. Millforge fixes these options. Scripts have no `models` namespace, classifier or image-model access. Their callable tools contain exactly the selected native subset. Search and description helpers cannot restore removed tools. 

The host adds one handler-only guard. A public `DefaultResourceLoader` materializes those two named inline factories over empty owned discovery roots with `projectTrusted:false`.

The active registry contains selected natives plus codemode. Capture v4 hashes each actual post-loadout description and parameter schema separately. It also records callable order, codemode constrained-sampling metadata, fixed options, loader assertions and pinned VM/output/store constants. Provider observations save only the API-specific grammar or schema digest. They must agree with the serialized request. No raw declaration, message, credential or request body is saved.

Only one top-level tool phase runs at a time. Each codemode parent and each admitted nested native call consumes the same tool-call budget. Nested IDs append `/1`, `/2` and subsequent decimal integers to the exact parent ID. Responses parent IDs remain opaque.

Each recorded codemode parent end has one `nested_join` immediately before it. Recorded child counts and observed unrecorded calls drain separately.

Refused end records leave an honestly unfinished failed trace. Refused records do not keep physically ended calls in the drain sets. Join and parent-end budget admission uses their exact serialized bytes together, so a budget refusal cannot leave a dangling join. A later hook failure cannot replace the first diagnostic. Uncertain actual closure takes precedence.

The parent deadline is the earlier of the original run work deadline and its captured tool timeout. Worker acquisition and queued nested calls consume that deadline. Scripts may omit their timeout. A shorter script timeout can fail one tool while the session continues to a normal final response. Unawaited calls, cancellation and worker-thread failure use the same drain path. Effects that already occurred remain visible.

The host sets `PI_CODEMODE_MAX_WORKERS=1` before Pi import. Pi's pinned VM memory ceiling is 256 MiB. Its VM output ceilings are 16 Mi characters and 100,000 items. Its worker wait ceiling is 60 seconds. The original host deadline still applies.

The store permits 256 Ki characters per value and 1 Mi characters total. Capture records these pinned behavior facts. Profiles cannot change them.

Retained parent and child text, full truncated-output spills and image spills share `tool_output_bytes`. Codemode truncation follows its actual `details.fullOutputPath`. Image artifacts use `application/octet-stream`. Text spills retain their text metadata. 

Final spill accounting occurs after execution and does not bound peak disk use. Profiles do not enforce hard CPU or process-memory quotas. Native tools retain their host access.

Store/load works across scripts in the one in-memory Pi session. A fresh invocation starts empty. The launcher establishes worker/process-group exit before final publication and removes the owned Pi tree. Saved inspection never resumes a store or a worker.

### Codemode wire admission

Completions and Responses admit Pi's public grammar declaration or JSON-schema fallback. Messages admits its actual JSON-schema conversion. Each request must contain exactly one supported codemode declaration in top-level `tools`. Missing, duplicated or unsupported shapes refuse `INCOMPATIBLE_ROUTE` before HTTP.

For a v3 Responses profile, select the existing public compatibility values `supportsAdditionalTools:false` and `supportsToolSearch:false` to keep declarations in top-level `tools`. Choose `supportsOpenAIGrammarTools` explicitly when selecting grammar or fallback. Pi's catalog-default transcript/additional-tools transport is outside this packet and refuses. Native v2 compatibility defaults remain unchanged. These selections have only offline fake-peer coverage here.

Profile v1 keeps records v1/v2. Profile v2 keeps records v3. Profile v3 uses only capture/trace/result v4, with `parent_call_id`, `nested_join`, the provider declaration projection and `counts.nested_tool_calls`. Crossed families refuse `UNSUPPORTED_VERSION`. Older nonempty capability manifests still refuse. No saved records migrate.

Offline Linux tests use actual Pi and QuickJS with synthetic credentials or
scripted loopback peers. Native providers and performance require separate
evidence. See [protected optimizer deployment](#protected-codemode-deployment)
for the scripted baseline scope.

## Optional optimizer

Millforge 0.2.3 includes `bundles/millrace-ai-millforge-optimization-0.1.3.tgz`.
Installing Millforge leaves that archive inert. The optimizer has no runtime
npm dependencies. Install it into a separate prefix to use `millforge optimize`.

Set `prefix` to the installed base prefix. On Linux, set `optimizer_sha256`
to the bundled optimizer archive digest in the release checksums.

```sh
optimizer_prefix="${HOME:?Set HOME to your home directory}/.local/millforge-optimizer-candidate"
optimizer_archive="$prefix/node_modules/@millrace-ai/millforge/bundles/millrace-ai-millforge-optimization-0.1.3.tgz"
optimizer_bin="$optimizer_prefix/node_modules/.bin/millforge-optimize"
printf '%s  %s\n' "${optimizer_sha256:?Set the verified optimizer archive digest}" "$optimizer_archive" |
  sha256sum --check --strict - &&
  npm install --prefix "$optimizer_prefix" --offline --ignore-scripts --no-audit --no-fund "$optimizer_archive" &&
  "$optimizer_bin" protocol
```

Use the base CLI with `millforge optimize COMMAND --optimizer-bin "$optimizer_bin"`
to select the installation explicitly. Omit `--optimizer-bin` to select
`millforge-optimize` from `PATH`. The base checks protocol compatibility before
delegating. The `protocol` command checks the add-on identity only.

### Protected Codemode deployment

Base 0.2.3 and optimizer 0.1.3 admit `prepare` and `run` for the bounded
scripted Codemode baseline. The operator supplies the protected layout,
matching installed package identities, campaign authority and qualification
for that deployment. Deployed Codemode `candidate` and `adopt` remain disabled.
Offline `inspect` and `assess` verify records against their captured identities.

The released base 0.2.1 and optimizer 0.1.1 passed one protected scripted
baseline in a Debian 13 Linux guest on Hyper-V. The proof covered refusal of
unauthorized and duplicate runs, offline inspection and assessment, accounting,
and owned cleanup. Protected optimizer readback requires the original captured
base, optimizer entry and deployment layout. The archived export preserves the
original projection. See the [0.2.1 deployment guide](https://github.com/tim-osterhus/millforge/blob/v0.2.1/docs/pi-runtime.md#protected-codemode-deployment)
for that pair's installation and authority requirements.

## Profile v4: optional Python R1

Profile v4 selects agent mode, `tools: ["python_exec"]` and
`capabilities: {"extensions":["python-exec/v1"],"packages":[]}`. Profile
validation requires operator model metadata and a keyless
`openai-completions` route at `http://127.0.0.1:PORT/v1`. The v5 contract
defines Python capture, trace and result records.

The selected execution contract calls for one lazy kernel per finite invocation.
Cells in that invocation share variables. Each subsequent invocation starts
with an empty kernel. The tool returns bounded text and exposes no model subcall
API. Python code runs with the run actor's OS permissions.

Execution requires a separately admitted Linux x86-64 environment with
CPython 3.12.14 and a restricted run actor who cannot modify it. The runtime
checks admission before model or cell effects. The installed proof exercised
state reuse, fresh invocation isolation, output limits, cancellation and owned
process closure with a scripted loopback peer. Ordinary base runs require no
Python installation.

Download `millforge-python-r1-0.2.1.tar.gz` and `SHA256SUMS` from the
[GitHub release](https://github.com/tim-osterhus/millforge/releases/tag/v0.2.1).
Verify the archive against the checksum list and follow its `README.md` to
install the pinned wheels and admit the interpreter and bridge.

## Profile v5 and context delivery

Profile v5 selects agent mode, `tools: ["python_exec"]` and
`capabilities: {"extensions":["python-exec/v1","python-context/v1"],"packages":[]}`.
It requires the same restricted actor and keyless loopback route as profile v4.
Use the separate 0.2.2 context sidecar. Its files have not changed since that release. The custodian supplies a
`millforge-python-admission/v2` manifest with bridge protocol
`context-preload/v1`. The historical inline profile uses its v1 manifest
and the released 0.2.1 bridge.

Select context by writing the desired items in order into `request.context`.
The first user message carries the task and an inventory with each item's
index, UTF-8 byte length and SHA-256. The kernel receives the data before the
first authorized cell. Read a window with
`millforge_context_slice(index, start, end)`. It returns exact bytes, uses
zero-based indices and excludes the end offset. The helper caps each slice
at 16,384 bytes. The route admits up to 64 entries and 1,048,576 total context
bytes. Input accounting still charges the full task and context.

Context captures, traces and results use v6. The capture declares the
inventory and the trace records confirmed delivery or its observed failure.
`request.json` retains the full request. Any selected data printed by a cell
can appear in its bounded tool observation. This profile selection works in
finite `run` only.

## Profile v6 and one Python model query

R2 extends the context profile for finite agent
runs. Select `tools: ["python_exec"]` and the exact extension tuple
`["python-exec/v1","python-context/v1","python-query/v1"]` with `packages: []`.
The custodian supplies a matching `millforge-python-admission/v3` manifest
with bridge protocol `context-query/v1` and the pinned bridge and collector.
Use the same restricted Linux actor and keyless loopback route as profile v5.

An active cell may call `millforge_query(prompt)` once per invocation. The
helper accepts 1–1,024 UTF-8 bytes of nonblank text. The host sends a single
user message and returns up to 2,048 UTF-8 bytes of nonblank child text to the
pending cell. The child request carries no tools or parent history. The host
sends it without retries.

The host reserves one model request and 2,048 bytes of visible output for the
final root turn. It sends that request after the cell settles. A tool-bearing
final root response fails before another cell starts. Refused queries and
child failures end the invocation.

Capture, trace and result use v7. `inspect` checks attempt counts, byte totals,
settlement order and reply delivery offline. Query records retain prompt and
reply sizes and hashes. The root receives what the cell emits as its ordinary
tool observation.

The host counts its own requests. Python keeps the network permissions of
the run actor, so the endpoint may observe additional traffic. Use this profile
only for private offline qualification with a scripted peer. A real route
requires separately admitted endpoint controls.

The remaining sections preserve legacy record details and M2 evidence.
Canonical specification section 9 defines exact v2/v3 schemas and boundaries.

## Profile commands

Profiles are ordinary directories with `profile.json`, explicit text resources and optional `.history/<revision>/`. Commands are:

```text
profile create DIR --from MANIFEST.json
profile clone SOURCE DEST --id ID
profile convert SOURCE DEST --id ID [--pi-version X.Y.Z]
profile recatalog SOURCE DEST --id ID
profile select DIR
profile show DIR
profile validate DIR
profile edit DIR --from MANIFEST.json
profile diff LEFT RIGHT
profile export SOURCE DEST
profile import SOURCE DEST
profile restore DIR --revision N
inspect --run DIR
```

`show` emits `{profile,digest}` so the validated authored document and its digest are separate. `validate` emits `{valid:true,digest}`. Diff emits sorted `changes` entries with JSON pointer, before/after values and explicit presence flags, plus sorted `assets` entries with before/after hashes. Pure commands resolve no provider credentials and invoke no editor, shell, model, package installer or optional product.

Create, copy and import destinations must be new. Clone changes only the profile ID and revision (to 1). Import/export copy selected active resources only and exclude history and selection; active symlinks, special files and executable files refuse. Text assets use `.md`, `.txt` or `.json`, strict UTF-8 and no executable mode bits. Every selected skill support file must belong beneath a declared skill `SKILL.md`. The limit is 128 assets and 4 MiB total authored manifest/assets bytes. Unselected ordinary files are not adopted into copies or digests.

Selection saves only `{path:absolute_profile_directory}` in `$XDG_CONFIG_HOME/millforge/selection.json`, falling back to `$HOME/.config/millforge/selection.json`. Explicit profile resolution wins over selection; it does not read a selected path first. `run` resolves the explicit profile or saved selection once before capture.

Edit requires the supplied current revision and ID, validates replacement assets before publication, captures complete prior manifest/resources in `.history/<old_revision>/`, then publishes the next increasing revision. Restore validates a complete history snapshot and copies its resources into a new increasing revision. It never resets a revision or overwrites history. A short exclusive `.millforge-write.lock` reservation serializes supported writers; a preexisting reservation refuses and is never silently broken. Exact current manifest bytes are compared again before publication. This is cooperative local conflict detection, not protection from hostile same-user mutation. Restore preflights every destination before retaining history or changing assets: existing unselected files (even identical bytes), non-directory parents, symlinks, special files and executable targets refuse. An edit can select an existing ordinary asset after validating it; that does not authorize restore to overwrite unselected bytes. A complete byte-identical history snapshot may be reused after an interrupted publication; incomplete, different or extra history content refuses and stays preserved.

A handled failure before manifest replacement attempts to restore overwritten selected bytes, remove new asset files written by that call and remove its empty new directories. Rollback checks that each current asset still matches this call's write; a competing change is retained. An incomplete rollback reports a manual-recovery error with the complete prior snapshot retained in history. Manifest replacement is the commit point. This is bounded recovery for errors caught by the live process, not a transaction service, crash atomicity or power-loss durability. A crash can leave partial owned state or a reservation requiring manual recovery. History is never deleted to make a retry succeed.

The digest is SHA-256 of compact recursively key-sorted UTF-8 JSON:

```json
{"assets":[{"path":"assets/context.md","sha256":"<lowercase hex>","size":123}],"profile_sha256":"<SHA-256 of raw active profile.json>"}
```

Asset entries and object keys sort by JavaScript UTF-16 code-unit ordering, without locale collation or Unicode normalization. Strings, keys and numbers use JavaScript `JSON.stringify` escaping/serialization; object keys are recursively sorted, arrays preserve their order, and the compact digest input has no trailing newline. The resulting string is encoded as UTF-8 before SHA-256. Asset entries sort by path. Authored asset order still controls captured resource order. History, selection, timestamps and unselected files do not contribute. The request binds exact profile ID, digest and mode; its limits may only tighten the complete profile limits. Tightening `elapsed_seconds` must leave both call timeouts at most `elapsed_seconds-5`; tighten those timeouts too when necessary. No timeout is silently clipped by the data validator.

Profile base URL spellings are admitted exactly as authored. Raw ASCII whitespace/control characters, DEL, backslash and `@` refuse before URL parsing, as do non-HTTP(S), userinfo, query and fragment forms. Admitted spelling is retained rather than normalized. Asset first components matching `profile.json`, `.history` or `.millforge-write.lock` after case folding are reserved; this check does not qualify a platform or volume.

## Strict public record data

Profile/request/result/trace top-level and nested keys follow the runtime specification. Unsupported versions, duplicate JSON keys at any depth, unknown fields, invalid UTF-8, non-finite numbers, boolean numeric fields, unsafe paths and unsupported capabilities refuse. No missing bound is invented. RFC3339 timestamps use UTC `Z`; counts are nonnegative safe integers and unknown usage/backend work/cost stay null.

The source contract names capture facts without fixing all nested serialization. Both capture versions use these exact top-level keys:

- `schema`, `request_id`, `profile_digest`, `limits`, `cwd`, `resources`, `system_prompt`, `tool_names`, `tool_schemas`, `binding`, `credential_env`, `versions`, `external_tools`.
- Each resource is `{path,sha256,kind,size}` in authored order. Each tool schema is `{name,sha256}` in exact captured tool order.
- Legacy v1 `binding` is `{api,version,provider_id,base_url,source_pin,compat,options}`. Version is 1 and source pin is Pi `4a080252f06caf63a525d7873c5d94d3c23887e0`. Options are exactly `{temperature,top_p,thinking,max_retries}`, matching the profile with thinking `off` and retries 0.
- `versions` is `{millforge,pi,node,platform}`. New runs write Millforge `0.2.3` and the Pi version that was measured at launch, which is `1.4.0` for every profile except v7. Inspection also accepts `0.2.0`, `0.2.1` and `0.2.2` for ordinary and Codemode record families. The historical inline Python family begins at `0.2.1`. Context-as-data records begin at `0.2.2`. Portable v8 records begin at `0.2.3`. Inspection preserves the producer saved in each record and refuses unknown versions.
- External executable entries are `{name,path,sha256,size,stat}`; stat is `{dev,ino,mode,mtime_ms}`. Entries match only selected find/fd and grep/rg; no filesystem probe occurs during inspect.

Compatibility data accepts only fields and nested types from the pinned public Pi OpenAICompletionsCompat or AnthropicMessagesCompat declarations. OpenAI authored controls remain required and must match. This validates explicitly supplied compatibility data; it does not resolve defaults. Pi's actual `getCompat`/`detectCompat` are private at this pin. That private resolved object cannot be observed through the pinned public seams. The selected v2 amendment below instead records authored intent, bounded public observations and explicit unknown internal resolution. M1 imports neither private Pi modules nor a copied compatibility resolver. Offline fixtures deliberately use fake provider/schema facts and are not runtime evidence.

Saved request/capture/result reads allow up to 32 MiB of encoded JSON, covering worst-case six-byte escaping of admitted text and bounded metadata. Decoded profile/request/context/output limits remain unchanged. This larger encoded bound applies only to structured request/capture/result records; profile resources, trace and retained tool artifacts keep their original limits, and retained extra artifacts plus traced tool output share the tool-output ceiling. Immutable publication links a fully written same-directory temporary file into a new final name without overwriting an existing record, then removes the temporary name.

Trace payload keys are fixed per kind in the specification. `tool_end.status` uses `completed|failed|cancelled|timeout`. Traces start with one capture event, use contiguous sequence numbers and monotonic elapsed values, pair sequential model attempts and tool calls, then end with terminal followed by closure. A completed result needs normal finish, no unfinished traced model/tool and closed owned resources with no observed detached effect. The existing record schema requires `cancelled` to carry `CANCELLED`, `timeout` to carry `TIMEOUT`, and completion to carry no diagnostic. A `failed` record can also carry `CANCELLED` or `TIMEOUT`. The structural trace validator permits `cancel` or `limit` before a completed terminal; this preserves existing saved records and is not permission for a worker to ignore a stop condition.

For a JSON terminal, an unsupported outcome returns `INVALID_TERMINAL` and names the profile’s outcome key in the diagnostic. The result has null output and domain outcome. Use `inspect` to read the saved diagnostic. Millforge makes no extra request to repair a terminal response.

The M2 producer makes completion a single cutoff after a validated normal response, session settlement and required closure. A cancellation, deadline or enforced limit accepted before that cutoff stops admission and prevents completion. Signals or late callbacks after the final immutable result must not change it, reopen admission or produce a second terminal. The M1 supplied offline records remain data fixtures and prove no runtime timing or cutoff behavior.

Saved declarations are consistency evidence, not independent proof of actual execution, process closure, remote inference cessation or sandboxing.

## Producer and inspect boundary

`createCapture` accepts an explicitly validated loaded profile, request and supplied effective-data object. It exclusively creates an owned directory and snapshots profile/resources, request and capture; it launches nothing. `writeTrace` publishes one complete bounded trace. `artifactManifest` hashes only an explicit list of owned paths. `publishResult` validates all identities, counters, terminal shape, closure, trace consistency and artifacts before publishing one final immutable result. M2 splits exclusive tree preparation from immutable actual capture. Its bounded trace writer reserves 16 KiB for terminal and closure records.

`inspect` reads only saved profile/resources/request/capture/result/trace and the result's declared artifacts. It rejects missing, truncated, conflicting, identity-mismatched, hash-mismatched, symlink and unowned records. Directory enumeration rejects unowned bytes; it never adopts them. The result does not hash itself. Inspect does not resolve environment secrets, recheck current workspaces/executables, relaunch, repair or probe a provider. A later profile edit cannot change an earlier capture.

Pure command success exits 0; invalid/unsupported command data or file preflight exits 2. Runtime statuses map to exits completed 0, failed 3, timeout 124 and cancelled 130. A killed worker or pre-capture refusal can leave no final result and exits through a typed infrastructure/preflight diagnostic. No profile/tool setting supplies OS containment.

## Prior M2 source-fit disposition — 2026-11-04

This bounded review does not implement or qualify M2. At the pinned Pi 1.4.0 source, public payload/response hooks expose request parameters or the original model, not the provider's fully resolved internal compatibility object. The private `getCompat`/`detectCompat` helpers are not an admitted seam. The original contract required full effective compatibility capture. Tim subsequently selected the v2 public-evidence amendment below. Authored-only or inferred compatibility still must not be presented as observed effective settings. Independent Phase A approval precedes any bounded M2 implementation.

The pinned coding-agent root exports `createBashToolDefinition`, `createLocalBashOperations`, `BashOperations`, `BashToolOptions` and `BashSpawnHook`. `createAgentSession` accepts `customTools`, which can replace a same-name builtin. A later wrapper can reserve bytes before forwarding `onData` into Pi's accumulator and abort through a signal. It must set owned `TMPDIR`/`TMP`/`TEMP` before import, await spill closure and inventory all owned temp entries, including failure paths. Display truncation alone does not bound spill storage. Their existence is source-fit evidence, not runtime settlement, cancellation, output-limit or cleanup evidence. No private Pi imports, copied compatibility resolver, worker, provider call or optimizer is added here. Exact evidence and remaining decisions are in `lab/tasks/millforge-closeout-sourcefit/2026-11-04/source-fit/findings.md` and its hashed source manifest.


## Selected v2 public evidence — 2026-11-04

New runs use `millforge-capture/v2`, `millforge-result/v2` and `millforge-trace/v2` together. Existing complete v1 runs retain their reader rules. Mixed or unknown versions refuse. Profile/request schemas remain v1. Result v2 keeps the prior fields and requires `counts.backend_requests:null`: client attempts do not establish server-side work. A future nonnull backend count needs a separately selected trustworthy evidence contract.

Capture v2 binding is exactly `{api,version,provider_id,model_id,base_url,request_url,source_pin,compat,requested_options}`. Binding version mirrors `profile.runtime.binding_version` (currently 1); the outer capture/result/trace schemas version their record shapes independently. API, model ID and base URL equal the profile. Provider ID is explicitly selected. `request_url` is one intended endpoint, not an observed request. It obeys the existing raw HTTP(S) spelling rules, with one API-specific fixed-query exception: Anthropic requires exactly `?beta=true`; OpenAI permits no query. Extra, duplicate, changed or percent-encoded query variants refuse. Base URLs remain query-free. It has the base URL's parsed origin and the same path or a path below its slash boundary. Later host tests must prove the pinned public client's endpoint mapping.

`compat` is exactly `{authored_overrides:<profile.model.compat>,internal_resolution:"unknown"}`. Extra overrides, resolved values and observed-resolution labels refuse. `requested_options` contains the existing exact temperature/top_p/thinking/max_retries fields. These match profile sampling, thinking `off` and retries 0. This capture is immutable before dispatch. Its effective loaded resources/tool schemas remain separate from selected intent.

Trace v2 adds two exact payload shapes:

```text
provider_payload: {attempt,source,api,provider_id,model_id,base_url,controls}
http_attempt: {attempt,source,method,url}
controls: {model,stream,temperature,top_p,max_tokens,max_completion_tokens}
```

The payload source is `pi_onPayload`. Identity equals capture's selected dispatch identity. Model equals the selected ID; stream is true. Temperature/top-p match the request. The authored OpenAI token-field choice, or Anthropic max_tokens, carries the actual positive safe-integer ceiling, at most the profile max-output-token value. A lower observed ceiling is retained unchanged; zero, widening and invalid types refuse. The other token field and absent optional top-p use null as an absence sentinel. This sentinel is neither a transmitted JSON null nor an inferred default. No messages, tools, headers, raw body, auth or reasoning fields may be saved in these observations.

The HTTP source is `counted_fetch`, method is `POST`, and URL exactly equals captured `request_url`. Both events belong to the active numbered model attempt. At most one payload precedes at most one HTTP event. Normal/tool-stop model endings require both. Failed pre-network runs may retain a valid prefix without invented observations. Duplicate/orphan/reordered/post-terminal events refuse. Generate still permits only one attempt; all observation bytes consume the existing trace budget.

The later host must observe the final payload after supported public control setting. Missing requested controls refuse before HTTP. Public OpenAI sampling parameters can supply top_p; private Anthropic compatibility can omit temperature even with thinking off. Unsupported settings must refuse. Before HTTP, counted fetch must compare bounded actual outgoing body controls with the accepted hook observation and selected identity. It must also check URL, method, redirect policy, deadlines and remaining attempt budget before recording/counting dispatch. Do not save that body. An onPayload snapshot alone does not prove final wire contents.

These validators establish consistency of supplied records. Provenance labels do not independently attest runtime execution. Internal resolved compatibility remains unknown. No host implementation, private resolver, provider call or qualification is added by Phase A. The frozen specification and `lab/tasks/millforge-capture-m2/2026-11-04/` own the selection and independent approval gate. Existing finite limits, sanitization, native finish, tool settlement, completion cutoff and closure duties remain unchanged.


The fixed Anthropic query matches the pinned SDK 0.129.0 beta messages resource, whose POST target is `/v1/messages?beta=true`. Exact static evidence is `lab/tasks/millforge-capture-m2/2026-11-04/preflight/supplemental/beta-message-resource.json`. This finding proves the selected resource spelling, not an executed request or broader route qualification. Captured and observed request URL spellings must still match exactly.


## M2 worker and evidence scope

```text
node /absolute/millforge/dist/node/src/cli.js run --profile PROFILE --request REQUEST.json --output-dir NEWDIR
node /absolute/millforge/dist/node/src/cli.js inspect --run NEWDIR
```

The launcher validates explicit profile/request data and selected PATH executables before starting a private Node worker. It resolves a configured credential once from the named launch variable. The worker receives that value through private IPC. Its environment excludes provider credential variables.

Null credentials use a nonsecret SDK placeholder with authentication headers explicitly suppressed.

Before Pi import, the worker owns `PI_OFFLINE=1`, a new `pi/bin`, and `TMPDIR`/`TMP`/`TEMP` under the exclusive run tree. Selected fd/rg identities are rechecked before every admitted tool effect. ResourceLoader returns only captured context and skills, literal instructions and empty extension/prompt/theme lists. Literal authored instructions append to Pi's native base prompt, preserving native tool contributions. Pi advertises captured skills only when read or bash is selected. Without either tool, the captured skill file remains in the profile snapshot but Pi omits its prompt advertisement.

Session, settings and credential storage are in memory. Pi still constructs its static builtin model catalog. The selected wrapper fences every dispatched model/API/provider and exposes no fallback.

The actual session prompt, native tool schema hashes and selected binding intent are captured before effects. Agent tool execution is sequential. Native before/after hooks remain chained.

Prompt completion, `agent_settled`, idle state, no queued messages, matched tool IDs and native normal final finish are required for completion. The parent waits for worker exit and checks its owned process group before publishing `result.json`.

Bash retains the native Pi definition with owned process-group operations. Its operations admit output bytes before forwarding them to Pi.

Native spill files and duplicated retained tool text share the tool-output ceiling. Before forwarding Bash bytes, the worker conservatively reserves raw spill bytes, bounded decoded display text and path/status overhead. The reservation covers both byte and line truncation without predicting when Pi creates a spill. It can refuse output before the authored ceiling. This allowance does not widen any limit.

Native spill closure precedes manifest publication. Failed or uncertain closure never produces authoritative output.

One monotonic work deadline reserves five seconds for cleanup. Repeated signals share cleanup without resetting counters or deadlines. Stuck writes remain bounded by the outer worker deadline. Forced worker termination can leave only partial records. `inspect` refuses an incomplete tree rather than inferring success. Closing HTTP does not establish that remote inference stopped.

M2 evidence belongs to `lab/tasks/millforge-capture-m2/2026-11-04/final-acceptance.json`, with the additive OH review at that task's `m2/review/oh-second-opinion/receipt.json`. Its 274 executions apply to the exact accepted candidate hashes and finite localhost fake scenarios. Later qualification is scoped to its own artifact and receipt. No live provider, macOS, installed-prefix, minimum-Node, retained-history or release qualification follows from M2.

Deadlines are cooperative inside the worker. A synchronous native fd/rg version probe can block its event loop until the parent outer deadline kills it, potentially leaving no final result. Identity/bin checks also leave a same-user mutation window; they do not provide containment. Literal known-credential filtering does not promise removal of encoded or transformed secrets. The receipts retain unexecuted orphan/queued/missing-settled/blocked-filesystem injections and the source-only Anthropic strict-fallback reachability conclusion.

M3 acceptance and its exact artifact, journeys and limits are recorded in the Millrace-Dev workspace at `lab/tasks/millforge-m3/2026-11-05/final-acceptance.json`. The receipt covers selected Linux and Luna OAuth evidence, not general provider or platform qualification.

The optional optimizer has separate exact-route evidence. The November 15 closeout supports native operation, containment and accounting for one exact Windows Bonsai route with a Linux host. The original full run failed ordinary grading. Its unchanged report passed four checks under the corrected offline fallback evaluator, with eight regressions passing. The November 15 packet did not rerun the full Bonsai journey with the corrected grader.

The November 18 O2 receipt accepts one full journey for the exact Windows LFM3-1.7B Q4_K_M route and Linux workload. The seven-slot search found no observed improvement and retained the baseline. The retained profile passed four ordinary checks in a base-only run. Reconciled accounting records 21 target requests and three teacher requests. See `lab/tasks/millforge-lfm3-o2/2026-11-18/final-status.json` in the coordination workspace.

The historical codemode source-fit blocked its earlier worker-control contract. The source candidate now implements the bounded successor described above: original deadline abort, fixed Pi behavior and retained-output/spill accounting. Hard process and peak-disk quotas remain outside that implementation.
