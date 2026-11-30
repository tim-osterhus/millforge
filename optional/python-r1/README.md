# Optional Millforge Python sidecars

Select the exact sidecar that matches the profile and admission manifest.
This archive, `millforge-python-r2-0.2.2.tar.gz`, supplies the profile-v6 query bridge for Millforge 0.2.2.
Select a custodian and restricted run actor before preparing the environment.
The admitted route is a scripted keyless loopback peer on Linux x86-64
with CPython 3.12.14.

| Profile | Admission schema | Bridge protocol | Bridge source |
| --- | --- | --- | --- |
| `millforge-profile/v4` | `millforge-python-admission/v1` | Inline | `millforge-python-r1-0.2.1.tar.gz` (0.2.1 release) |
| `millforge-profile/v5` | `millforge-python-admission/v2` | `context-preload/v1` | `millforge-python-context-0.2.2.tar.gz` |
| `millforge-profile/v6` | `millforge-python-admission/v3` | `context-query/v1` | `millforge-python-r2-0.2.2.tar.gz` |

`python_exec` runs one cell at a time in one kernel per invocation. The kernel retains variables between calls. A later invocation starts with an empty namespace. Python uses the run actor's operating-system permissions for files, processes and network access.

## Prepare the environment after approval

1. Use Linux x86-64 with glibc 2.26 or later and CPython 3.12.14 with the `cp312` ABI. Record the interpreter build and executable digest.
2. Check that `python-dependencies.json` has SHA-256 `97164d2432cf902dfa7a6b3fb6394d5729ca2cb1d9ddf204b59e12f5b9fc3750`. The manifest pins all 29 wheels, including their public artifact URLs and SHA-256 digests.
3. Download those wheels into an owned staging directory. Match each wheel's name, size and digest to the manifest before installing it.
4. The custodian creates an isolated virtual environment with copied executables, for example `/approved/cpython/bin/python3.12 -m venv --copies --without-pip /protected/python-r1/venv`.
5. Install only the verified local wheel files using the selected installer and the recorded interpreter. For example, use `uv pip install --python /protected/python-r1/venv/bin/python3.12 --offline --no-index --no-deps` followed by the exact wheel paths.
6. Bind the interpreter build, import roots and installed wheel files and versions in the reviewed environment inventory. Check `sys.prefix`, the ABI and imports using the recorded interpreter with `-I -B`.
7. Place `bridge.py` and `nano_output.py` in the protected sidecar directory. Keep their paths, the interpreter and the admission manifest under custodian control.

The run actor must be non-root and distinct from UID 1000 and the Codemode operator. Verify that the actor cannot write or replace the admitted files or their ancestors. Verify that the actor cannot change their permissions. Use a disposable workspace, zero credentials and egress limited to the controlled loopback peer.

## Admit the invocation

The custodian creates a private JSON manifest with the schema and protocol from the table. The v2 and v3 manifests have keys `schema`, `bridge_protocol`, `interpreter`, `bridge`, `collector`, `environment_sha256` and `lock_sha256`. Each file field is an object with `path` and `sha256`. Paths must be canonical absolute paths to regular files. `environment_sha256` identifies the reviewed inventory. `lock_sha256` is the digest of `python-dependencies.json` above. Record the manifest digest in the operator's admission receipt.

For v3, use `bridge.py` with SHA-256 `bb654d9776534d27b80e9f2e0341e053169a92f6e9d0ea100cbe6f00e3301ee1` and `nano_output.py` with SHA-256 `c70d24ccbcdebca437391c510d0569277cf2748aa8517a99b3afb0d0a75b242b`. Bind the exact installed Millforge package, sidecar and manifest in the qualification receipt.

Use `millforge profile create PROFILE_DIR --from profile.query.example.json` for the v6 query profile. For v5, select the context archive listed above and follow its README. Set the example endpoint port and operator model metadata to match the scripted peer before creating the profile. Validate with `millforge profile validate PROFILE_DIR`.

Set `MILLFORGE_PYTHON_R1_MANIFEST` to the manifest's absolute path for the selected run actor. Supply the profile's digest and disposable workspace in the `millforge-request/v1` file. Run `millforge run --profile PROFILE_DIR --request REQUEST_JSON --output-dir NEW_RUN_DIR` after the operator admits the environment. Inspect saved records with `millforge inspect --run NEW_RUN_DIR`.

All entries in `request.context` go to the selected kernel as UTF-8 bytes.
The first model request carries the task and an inventory of indices, byte
lengths and SHA-256 digests. The host preloads the bytes when it receives the
first authorized cell. Use `millforge_context_slice(index, start, end)` in
`python_exec` to return exact bytes. Indices and offsets start at zero, and
the end offset is exclusive. A slice can contain up to 16,384 bytes.

The request accepts up to 64 entries and 1,048,576 total context bytes.
Effective input limits charge the task and every context byte. The saved
`request.json` retains the full request. Capture records the inventory before
any model request. The trace records observed kernel delivery. Cell output
may include context bytes the cell chooses to print.

With the v6 profile, the running cell can call `millforge_query(prompt)` once per
invocation. The prompt accepts 1–1,024 UTF-8 bytes of nonblank text. On success,
the helper returns up to 2,048 bytes of nonblank text from a single text-only
request to the scripted peer. The host reserves one final root request and
checks time and output headroom before admitting the child. The final request
can produce only a terminal response. Child prompts and replies are retained
as hashes and sizes in the query records. As with context data, cell source
and collector output may contain text the cell supplies directly.

Keep the Apache-2.0 license, Nano RLM MIT license and notice with the sidecar.
Store wheels, Python binaries, the environment inventory and the private
admission manifest in the operator's installation area.
