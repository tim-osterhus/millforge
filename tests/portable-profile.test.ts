import {mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import * as path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {
  type CaptureV8, type Obj, type ProfileV2, type ProfileV7, type RuntimeEvidence,
  currentRuntimeGuards, sourcePin, validateCapture, validateProfile, validateRequest, validateResult, validateTrace,
} from '../src/contracts.js';
import {convertProfile, recatalogProfile} from '../src/profile-convert.js';
import {copyProfile, createProfile} from '../src/profile.js';
import {defaultPi, millforgeVersion, recordProducers} from '../src/versions.js';

const sha = 'a'.repeat(64), other = 'b'.repeat(64);
const roots: string[] = [];
async function temporary(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'millforge-portable-')));
  roots.push(root);
  return root;
}
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, {recursive: true, force: true}); });

const overrides = {name: 'fixture', input: ['text'], cost: null, reasoning: false, thinkingLevelMap: {}, contextWindow: 32768, maxTokens: 4096};
const v2 = (change: Obj = {}): ProfileV2 => ({
  schema: 'millforge-profile/v2', profile_id: 'ordinary', revision: 3, mode: 'agent', runtime: {pi_version: '1.4.0', binding_version: 2},
  model: {provider: 'fixture', api: 'openai-completions', id: 'model', base_url: 'http://127.0.0.1:1/v1', auth: {kind: 'none'},
    context_tokens: 32768, max_output_tokens: 1024, metadata: {source: 'operator', overrides}, compat: {}, ...change},
  instructions: 'Fixture.', sampling: {temperature: null, top_p: null}, tools: ['read'], assets: [], capabilities: {extensions: [], packages: []},
  limits: {model_requests: 2, tool_calls: 2, elapsed_seconds: 30, model_timeout_seconds: 10, tool_timeout_seconds: 10, input_bytes: 65536,
    context_bytes: 65536, output_bytes: 4096, tool_output_bytes: 4096, trace_bytes: 65536},
  terminal: {format: 'text', required_keys: [], outcome_key: null, outcomes: []}, reasoning: 'off', cache: {retention: 'none'},
}) as unknown as ProfileV2;
const cataloged = {provider: 'openrouter', id: '', base_url: '', metadata: {source: 'pinned-catalog', overrides: {}}};
/** Any chat model of the installed catalog will do. */
async function catalogModel(): Promise<Obj> {
  const data = JSON.parse(await readFile('node_modules/@earendil-works/pi-ai/dist/providers/data/openrouter.json', 'utf8')) as Record<string, Record<string, Obj>>;
  const model = Object.values(data['openai-completions']!).find(item => (item.contextWindow as number) >= 32768 && (item.maxTokens as number) >= 1024)!;
  return {...cataloged, id: model.id!, base_url: model.baseUrl!};
}
async function saved(profile: ProfileV2): Promise<string> {
  const root = await temporary();
  await writeFile(path.join(root, 'v2.json'), JSON.stringify(profile));
  await createProfile(path.join(root, 'v2'), path.join(root, 'v2.json'));
  return root;
}

describe('conversion', () => {
  it('clones a v2 profile without changing it, and survives export and import', async () => {
    const root = await saved(v2()), before = await readFile(path.join(root, 'v2/profile.json'));
    const {loaded, diff} = await convertProfile(path.join(root, 'v2'), path.join(root, 'v7'), 'portable');
    expect(loaded.profile).toEqual({...v2(), schema: 'millforge-profile/v7', profile_id: 'portable', revision: 1,
      runtime: {binding_version: 3, requires: ['agent', 'openai-completions']}});
    expect(JSON.stringify(diff)).toContain('runtime');
    expect(await readFile(path.join(root, 'v2/profile.json'))).toEqual(before);
    await copyProfile(path.join(root, 'v7'), path.join(root, 'bundle'));
    expect((await copyProfile(path.join(root, 'bundle'), path.join(root, 'again'))).digest).toBe(loaded.digest);
    await expect(convertProfile(path.join(root, 'v2'), path.join(root, 'v7'), 'portable')).rejects.toThrow();
  });

  it('adds an exact pin only when asked', async () => {
    const root = await saved(v2());
    const {loaded} = await convertProfile(path.join(root, 'v2'), path.join(root, 'pinned'), 'pinned', '1.11.0');
    expect(loaded.profile.runtime).toMatchObject({pi_version: '1.11.0'});
    for (const range of ['^1.4.0', '1.x', 'latest', '']) {
      await expect(convertProfile(path.join(root, 'v2'), path.join(root, 'bad'), 'bad', range)).rejects.toThrow();
    }
  });

  it('binds a catalog model, and rebinds it only through a new profile', async () => {
    const root = await saved(v2(await catalogModel()));
    const {loaded} = await convertProfile(path.join(root, 'v2'), path.join(root, 'v7'), 'cataloged'), profile = loaded.profile as ProfileV7;
    expect(profile.runtime.requires).toEqual(['agent', 'openai-completions', 'pinned-catalog']);
    const current = profile.model.metadata.snapshot!;
    const stale = {...profile, model: {...profile.model, metadata: {...profile.model.metadata, snapshot: {...current, model_sha256: sha}}}};
    await writeFile(path.join(root, 'stale.json'), JSON.stringify(stale));
    await createProfile(path.join(root, 'stale'), path.join(root, 'stale.json'));
    const renewed = await recatalogProfile(path.join(root, 'stale'), path.join(root, 'renewed'), 'renewed');
    expect((renewed.loaded.profile as ProfileV7).model.metadata.snapshot).toEqual(current);
    expect(JSON.stringify(renewed.diff)).toContain(sha);
  });

  it('refuses every other family and unknown catalog models', async () => {
    const root = await temporary();
    await createProfile(path.join(root, 'v1'), 'profiles/agent/profile.json');
    await createProfile(path.join(root, 'v3'), 'tests/fixtures/codemode/profile.json');
    for (const name of ['v1', 'v3']) {
      await expect(convertProfile(path.join(root, name), path.join(root, 'out'), 'out')).rejects.toMatchObject({code: 'UNSUPPORTED_VERSION'});
    }
    const missing = await saved(v2({...await catalogModel(), id: 'no-such-model'}));
    await expect(convertProfile(path.join(missing, 'v2'), path.join(missing, 'out'), 'out')).rejects.toMatchObject({code: 'UNSUPPORTED_CAPABILITY'});
    const operator = await saved(v2());
    await convertProfile(path.join(operator, 'v2'), path.join(operator, 'v7'), 'portable');
    await expect(recatalogProfile(path.join(operator, 'v7'), path.join(operator, 'out'), 'out')).rejects.toMatchObject({code: 'UNSUPPORTED_CAPABILITY'});
  });
});

const portable = (runtime: Obj = {}, change: Obj = {}): Obj => ({...v2(change), schema: 'millforge-profile/v7', profile_id: 'portable',
  runtime: {binding_version: 3, requires: ['agent', 'openai-completions'], ...runtime}});

describe('the v7 profile', () => {
  it.each<[string, Obj, string]>([
    ['another binding', portable({binding_version: 4}), 'UNSUPPORTED_VERSION'],
    ['an unknown capability', portable({requires: ['agent', 'openai-completions', 'teleport']}), 'UNSUPPORTED_CAPABILITY'],
    ['an understated requirement', portable({requires: ['agent']}), 'INVALID_INPUT'],
    ['an overstated requirement', portable({requires: ['agent', 'generate', 'openai-completions']}), 'INVALID_INPUT'],
    ['a version range', portable({pi_version: '^1.4.0'}), 'INVALID_INPUT'],
    ['an unknown runtime field', portable({sdk_path: '/tmp'}), 'INVALID_INPUT'],
    ['a snapshot on operator metadata', portable({}, {metadata: {source: 'operator', overrides, snapshot: {catalog_sha256: sha, model_sha256: sha}}}), 'INVALID_INPUT'],
    ['a catalog without a snapshot', portable({requires: ['agent', 'openai-completions', 'pinned-catalog']}, {metadata: {source: 'pinned-catalog', overrides: {}}}), 'INVALID_INPUT'],
  ])('refuses %s', (_name, value, code) => {
    let actual: unknown;
    try { validateProfile(value); } catch (error) { actual = error; }
    expect(actual).toMatchObject({code});
  });
  it('accepts an exact pin of any version', () => {
    expect(validateProfile(portable({pi_version: '1.11.0'})).runtime).toMatchObject({pi_version: '1.11.0'});
  });
});

// Records --------------------------------------------------------------------

const alternate = {version: '9.8.7', source_commit: 'c'.repeat(40)};
const approval = {recipe_sha256: sha, conformance_sha256: sha, selection_sha256: sha, lock_sha256: sha, tree_sha256: sha};
function evidence(state: 'default' | 'approved'): RuntimeEvidence {
  const pi = state === 'default' ? {version: '1.4.0', source_commit: sourcePin} : alternate;
  return {state, millforge_sha256: sha, capabilities: ['agent', 'openai-completions'], approval: state === 'default' ? null : approval, catalog: null, trial_origin: null,
    pi: {...pi, packages: Object.entries(defaultPi).map(([name, digest]) => ({name, version: pi.version, sha256: state === 'default' ? digest : sha}))}};
}
function records(state: 'default' | 'approved' = 'approved', runtimeBlock: Obj = {}) {
  const profile = validateProfile(portable(runtimeBlock)) as ProfileV7, runtime = evidence(state);
  const request = validateRequest({schema: 'millforge-request/v1', request_id: 'r1', profile_id: 'portable', profile_digest: sha, expected_mode: 'agent',
    task: 'task', context: [], workspace: '/tmp', limits: {}, correlation: {}}, profile, sha);
  const source_pin = runtime.pi.source_commit;
  const capture: CaptureV8 = {schema: 'millforge-capture/v8', request_id: 'r1', profile_digest: sha, limits: profile.limits, cwd: '/tmp', resources: [],
    system_prompt: 'fixture', tool_names: ['read'], tool_schemas: [{name: 'read', sha256: sha}], runtime_guards: currentRuntimeGuards,
    versions: {millforge: millforgeVersion, pi: runtime.pi.version, node: '26.7.0', platform: 'linux'}, external_tools: [], runtime,
    binding: {api: 'openai-completions', version: 2, provider_id: 'fixture', model_id: 'model', base_url: 'http://127.0.0.1:1/v1',
      request_url: 'http://127.0.0.1:1/v1/chat/completions', source_pin,
      model_metadata: {source: {kind: 'operator', source_pin, catalog_sha256: null, profile_digest: sha}, authored_overrides: overrides,
        selected: {...overrides, promptCache: null, inputLimits: null, samplingParams: null, samplingParamsByThinkingLevel: null}},
      compat: {catalog_values: {}, authored_overrides: {}, internal_resolution: 'unknown'}, auth: {kind: 'none', provider_id: 'fixture', reference: null, lease: null},
      requested_options: {temperature: null, top_p: null, max_output_tokens: 1024, thinking: 'off', cache_retention: 'none', max_retries: 0},
      resolved_options: {thinking: 'off', thinking_source: 'profile', mapped_effort: null, cache_retention: 'none', cache_source: 'profile'}}};
  return {profile, request, capture};
}

describe('v8 records', () => {
  it.each(['default', 'approved'] as const)('accept a measured %s runtime', state => {
    const {profile, request, capture} = records(state);
    expect(validateCapture(capture, profile, request, sha)).toEqual(capture);
  });

  it.each<[string, (value: CaptureV8) => void]>([
    ['a version that was not measured', value => { value.versions.pi = '1.4.0'; }],
    ['a borrowed source commit', value => { value.binding.source_pin = sourcePin; }],
    ['mixed package versions', value => { value.runtime.pi.packages[2]!.version = '1.4.0'; }],
    ['a duplicate package', value => { value.runtime.pi.packages[1]!.name = value.runtime.pi.packages[0]!.name; }],
    ['no packages', value => { value.runtime.pi.packages = []; }],
    ['an approved state without approval', value => { value.runtime.approval = null; }],
    ['a default state on an alternate', value => { value.runtime.state = 'default'; value.runtime.approval = null; }],
    ['a trial with approval', value => { value.runtime.state = 'trial'; value.runtime.trial_origin = 'http://127.0.0.1:1'; }],
    ['a trial without its peer', value => { value.runtime.state = 'trial'; value.runtime.approval = null; }],
    ['a trial peer outside a trial', value => { value.runtime.trial_origin = 'http://127.0.0.1:1'; }],
    ['a capability without checks', value => { value.runtime.capabilities = ['agent', 'oauth', 'openai-completions']; }],
    ['a missing capability', value => { value.runtime.capabilities = ['agent']; }],
    ['a catalog the profile did not bind', value => { value.runtime.catalog = {catalog_sha256: sha, model_sha256: sha}; }],
    ['an older producer', value => { value.versions.millforge = '0.2.2'; }],
    ['a producer list', value => { (value.versions as unknown as Obj).millforge = ['0.2.3']; }],
    ['an unknown producer', value => { value.versions.millforge = '0.2.4'; }],
    ['a crossed family', value => { (value as unknown as Obj).schema = 'millforge-capture/v3'; }],
  ])('refuse %s', (_name, change) => {
    const {profile, request, capture} = records();
    expect(validateCapture(structuredClone(capture), profile, request, sha)).toEqual(capture);
    change(capture);
    expect(() => validateCapture(capture, profile, request, sha)).toThrow();
  });

  it.each<[string, (value: CaptureV8) => void]>([
    ['changed files', value => { value.runtime.pi.packages[0]!.sha256 = sha; }],
    ['a missing package', value => { value.runtime.pi.packages.pop(); }],
    ['an invented package', value => { value.runtime.pi.packages.push({name: '@earendil-works/zzz', version: '1.4.0', sha256: sha}); }],
    ['an approval', value => { value.runtime.state = 'approved'; value.runtime.approval = approval; }],
  ])('refuse the default Pi version with %s', (_name, change) => {
    const {profile, request, capture} = records('default');
    change(capture);
    expect(() => validateCapture(capture, profile, request, sha)).toThrow('runtime state and Pi identity');
  });

  it('refuse a runtime that differs from the profile pin', () => {
    const {profile, request, capture} = records('approved', {pi_version: '1.11.0'});
    expect(() => validateCapture(capture, profile, request, sha)).toThrow('profile pin');
  });

  it('refuse crossed traces and results', () => {
    const {profile, request, capture} = records();
    const trace = {request_id: 'r1', sequence: 1, elapsed_ms: 0, kind: 'capture', payload: {profile_digest: sha}};
    expect(validateTrace({...trace, schema: 'millforge-trace/v8'}, profile, request, capture)).toBeTruthy();
    expect(() => validateTrace({...trace, schema: 'millforge-trace/v3'}, profile, request, capture)).toThrow();
    expect(() => validateTrace({...trace, schema: 'millforge-trace/v8', payload: {profile_digest: other}}, profile, request, capture)).toThrow();
    expect(() => validateResult({schema: 'millforge-result/v3'}, profile, request, capture)).toThrow('family mismatch');
  });

  it('keep every older family on its own producers', () => {
    expect(recordProducers).toEqual({legacy: ['0.2.0', '0.2.1', '0.2.2'], ordinary: ['0.2.0', '0.2.1', '0.2.2', '0.2.3'],
      python: ['0.2.1', '0.2.2', '0.2.3'], pythonContext: ['0.2.2', '0.2.3'], pythonQuery: ['0.2.2', '0.2.3'], portable: ['0.2.3']});
  });
});
