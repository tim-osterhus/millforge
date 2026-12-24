import {afterEach, describe, expect, it} from 'vitest';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  type CaptureV5, type Obj, type ProfileV4, type Result, type Trace,
  canonical, currentRuntimeGuards, object, parseJson, sourcePin, tightenLimits, validateCapture,
  validateProfile, validateRequest, validateResult, validateTrace,
} from '../src/contracts.js';
import {parsePythonArguments, pythonIdentity, pythonLockSha256, pythonToolSchema} from '../src/contracts-v5.js';
import {
  type CaptureV6, contextBridgeProtocol, contextBridgeSha256, contextCollectorSha256,
  contextPrompt, describeContext, validatePreloadDisposition,
} from '../src/contracts-v6.js';
import {queryBridgeProtocol, queryBridgeSha256, requestQuery} from '../src/contracts-v7.js';
import {artifactManifest, createCapture, inspectRun, publishResult, requiredArtifacts, writeTrace} from '../src/artifacts.js';
import {createProfile, hash} from '../src/profile.js';

const sha = 'a'.repeat(64);
const contextCapabilities = {extensions: ['python-exec/v1', 'python-context/v1'], packages: []};
const roots: string[] = [];
afterEach(async () => {for (const root of roots.splice(0)) await rm(root, {recursive: true, force: true});});

async function records() {
  const input = object(parseJson(await readFile(new URL('./fixtures/codemode/profile.json', import.meta.url))));
  const p = validateProfile({...input, schema: 'millforge-profile/v4', profile_id: 'python-r1',
    tools: ['python_exec'], capabilities: {extensions: ['python-exec/v1'], packages: []}}) as ProfileV4;
  const request = validateRequest({schema: 'millforge-request/v1', request_id: 'r1', profile_id: p.profile_id,
    profile_digest: sha, expected_mode: 'agent', task: 'task', context: [], workspace: '/tmp', limits: {}, correlation: {}}, p, sha);
  const capture: CaptureV5 = {
    schema: 'millforge-capture/v5', request_id: 'r1', profile_digest: sha, limits: p.limits, cwd: request.workspace,
    resources: [], system_prompt: 'fixture', tool_names: ['python_exec'],
    tool_schemas: [{name: 'python_exec', sha256: hash(canonical(pythonToolSchema))}],
    runtime_guards: currentRuntimeGuards, versions: {millforge: '0.2.1', pi: '1.4.0', node: '26.7.0', platform: 'linux'},
    external_tools: [], python: {...pythonIdentity, admission_sha256: sha, environment_sha256: sha,
      lock_sha256: pythonLockSha256, interpreter_sha256: sha, bridge_sha256: sha, collector_sha256: sha},
    binding: {
      api: p.model.api, version: 2, provider_id: p.model.provider, model_id: p.model.id, base_url: p.model.base_url,
      request_url: `${p.model.base_url}/chat/completions`, source_pin: sourcePin,
      model_metadata: {source: {kind: 'operator', source_pin: sourcePin, catalog_sha256: null, profile_digest: sha},
        authored_overrides: p.model.metadata.overrides, selected: {...p.model.metadata.overrides, promptCache: null,
          inputLimits: null, samplingParams: null, samplingParamsByThinkingLevel: null}},
      compat: {catalog_values: {}, authored_overrides: p.model.compat, internal_resolution: 'unknown'},
      auth: {kind: 'none', provider_id: p.model.provider, reference: null, lease: null},
      requested_options: {...p.sampling, max_output_tokens: p.model.max_output_tokens,
        thinking: 'off', cache_retention: 'none', max_retries: 0},
      resolved_options: {thinking: 'off', thinking_source: 'profile', mapped_effort: null,
        cache_retention: 'none', cache_source: 'profile'},
    },
  };
  expect(validateCapture(capture, p, request, sha)).toEqual(capture);
  return {p, request, capture};
}

type Records = Awaited<ReturnType<typeof records>>;
const event = (kind: string, payload: Obj): Trace => ({schema: 'millforge-trace/v5', request_id: 'r1',
  sequence: 1, elapsed_ms: 0, kind, payload});
const closure = {worker: 'closed', tools: 'closed', writers: 'closed',
  inference: 'response_returned', detached_effects: 'none_observed'};

function events({p, capture}: Records) {
  function model(attempt: number, stop: 'normal' | 'tool') {
    return [event('model_start', {attempt}), event('provider_payload', {attempt, source: 'pi_onPayload',
      api: p.model.api, provider_id: p.model.provider, model_id: p.model.id, base_url: p.model.base_url,
      controls: {model: p.model.id, stream: true, store: null, temperature: null, top_p: null, max_tokens: 1000,
        max_completion_tokens: null, max_output_tokens: null, reasoning_effort: null, reasoning_summary: null,
        encrypted_context_requested: false, thinking: null, cache: {prompt_cache_key_present: false,
          prompt_cache_retention: null, prompt_cache_options: null, message_cache_control_present: false,
          tool_cache_control_present: false}}}),
    event('http_attempt', {attempt, source: 'counted_fetch', method: 'POST', url: capture.binding.request_url!}),
    event('model_end', {attempt, stop, usage: null, response_model: null,
      native_terminal: 'chat.finish_reason', native_status: stop === 'tool' ? 'tool_calls' : 'stop'})];
  }
  return [event('capture', {profile_digest: capture.profile_digest}), ...model(1, 'tool'),
    event('tool_start', {call_id: 'native', name: 'python_exec', arguments: {code: 'print("ok")'}}),
    event('tool_end', {call_id: 'native', status: 'completed', text: 'ok', truncated: false, dispatch: 'sent', cell_settled: true}),
    ...model(2, 'normal'), event('terminal', {status: 'completed', code: null}), event('closure', closure)];
}

async function saved(change?: (chain: Trace[]) => void, spill = false) {
  const root = await mkdtemp(join(tmpdir(), 'millforge-v5-'));
  roots.push(root);
  const {p, request, capture} = await records();
  const authored = join(root, 'authored.json');
  await writeFile(authored, JSON.stringify(p));
  const loaded = await createProfile(join(root, 'profile'), authored);
  request.profile_digest = capture.profile_digest = loaded.digest;
  request.workspace = capture.cwd = root;
  object(object(capture.binding.model_metadata).source).profile_digest = loaded.digest;
  const dir = join(root, 'run');
  await createCapture(dir, loaded, request, capture);
  const chain = events({p, request, capture});
  change?.(chain);
  chain.forEach((item, index) => {item.sequence = index + 1;});
  await writeTrace(dir, chain);
  if (spill) await writeFile(join(dir, 'output.txt'), 'surprise');
  const artifacts = await artifactManifest(dir, [...requiredArtifacts(loaded), ...(spill ? ['output.txt'] : [])]);
  await publishResult(dir, {schema: 'millforge-result/v5', request_id: 'r1', profile_id: p.profile_id,
    profile_digest: loaded.digest, mode: 'agent', status: 'completed', domain_outcome: null, output: 'done', diagnostic: null,
    counts: {model_requests: 2, tool_calls: 1, input_bytes: 4, output_bytes: 4, usage: null, backend_requests: null, cost: null,
      trace_bytes: (await stat(join(dir, 'trace.jsonl'))).size},
    timing: {started_at: '2026-11-23T00:00:00Z', ended_at: '2026-11-23T00:00:00Z', elapsed_ms: 0}, closure, artifacts});
  return inspectRun(dir);
}

function contextCapture(inline: CaptureV5, context: string[]): CaptureV6 {
  return {...inline, schema: 'millforge-capture/v6', versions: {...inline.versions, millforge: '0.2.2'},
    request_context: describeContext(context), python: {...inline.python, bridge_protocol: contextBridgeProtocol,
      bridge_sha256: contextBridgeSha256, collector_sha256: contextCollectorSha256}};
}

async function savedContext(change?: (chain: Trace[]) => void, cancelled = false, query = false, duplicateFinish = false) {
  const root = await mkdtemp(join(tmpdir(), 'millforge-v6-'));
  roots.push(root);
  const inline = await records();
  const p = validateProfile({...inline.p, schema: query ? 'millforge-profile/v6' : 'millforge-profile/v5',
    capabilities: query ? {extensions: [...contextCapabilities.extensions,'python-query/v1'], packages: []} : contextCapabilities});
  const authored = join(root, 'authored.json');
  await writeFile(authored, JSON.stringify(p));
  const loaded = await createProfile(join(root, 'profile'), authored);
  inline.request.profile_digest = inline.capture.profile_digest = loaded.digest;
  inline.request.workspace = inline.capture.cwd = root;
  inline.request.context = ['é🧪'];
  object(object(inline.capture.binding.model_metadata).source).profile_digest = loaded.digest;
  const context = contextCapture(inline.capture, inline.request.context);
  const capture = query ? {...context, schema: 'millforge-capture/v7' as const, request_query: requestQuery,
    python: {...context.python, bridge_sha256: queryBridgeSha256, bridge_protocol: queryBridgeProtocol}} : context;
  const dir = join(root, 'run');
  await createCapture(dir, loaded, inline.request, capture);
  const chain: Trace[] = events(inline).map(item => ({...item, schema: 'millforge-trace/v6'}));
  const receipt: Trace = {...event('context_preload', {call_id: 'native', dispatch: 'sent',
    inventory_sha256: cancelled ? null : capture.request_context.inventory_sha256, problem: cancelled ? 'CANCELLED' : null}),
    schema: 'millforge-trace/v6'};
  const endIndex = chain.findIndex(item => item.kind === 'tool_end');
  chain.splice(endIndex, 0, receipt);
  if (cancelled) {
    chain[endIndex + 1]!.payload = {call_id: 'native', status: 'cancelled', text: '', truncated: false,
      dispatch: 'not_sent', cell_settled: false};
    chain.splice(endIndex + 2, 4);
    chain.at(-2)!.payload = {status: 'cancelled', code: 'CANCELLED'};
  }
  if (query) {
    const wire = {http: 1, wire: 'dispatched', request_bytes: '10', request_sha256: sha,
      response_bytes: '20', visible_bytes: '0', sdk_terminal: 'done', reader: 'joined'};
    for (const row of chain) {
      if (row.payload.attempt === 2) row.payload.attempt = 3;
      if (row.kind === 'model_end') Object.assign(row.payload, wire,
        {visible_bytes: row.payload.stop === 'normal' ? '4' : '0', response_model: inline.p.model.id, problem: null});
    }
    const key = {call_id: 'native', query_id: 1, attempt: 2};
    chain[endIndex + 1]!.payload.query = {query_id: 1, execute_id: 'execute-1', host_reply: 'sent',
      host_nested_in: 150, host_nested_out: 100, problem: null, stop_origin: null,
      bridge: {query_id: 1, problem: null, nested_in: 100, nested_out: 150, stdin_in: 500, stdin_out: 500, stdin_reply: 'sent'}};
    chain.splice(endIndex + 1, 0, event('query_start', {...key, execute_id: 'execute-1', stdin_id: 'stdin-1',
      prompt_bytes: 1, prompt_sha256: sha}), event('query_end', {...key,...wire, visible_bytes: '2',
      usage: null, raw_finish_count: 1, raw_finish_first: 'stop', raw_tool_delta: false,
      problem: null, stop_origin: null, reply_bytes: 2, reply_sha256: sha}));
    for (const row of chain) row.schema = 'millforge-trace/v7';
  }
  if (duplicateFinish) {
    const child = chain.find(row => row.kind === 'query_end')!.payload;
    Object.assign(child, {raw_finish_count: 2, problem: 'INVALID_CHILD_TERMINAL', reply_bytes: null, reply_sha256: null});
    const tool = chain.find(row => row.kind === 'tool_end')!.payload;
    Object.assign(tool, {status: 'failed', text: '', cell_settled: false});
    Object.assign(object(tool.query), {problem: child.problem, host_reply: 'not_sent', host_nested_out: 0, bridge: null});
    chain.splice(chain.findIndex(row => row.kind === 'model_start' && row.payload.attempt === 3), 4);
    chain.at(-2)!.payload = {status:'failed', code:'INVALID_FINISH'};
    chain.at(-1)!.payload = {...closure, inference:'disconnected_unknown'};
  }
  change?.(chain);
  chain.forEach((item, index) => {item.sequence = index + 1;});
  await writeTrace(dir, chain);
  const artifacts = await artifactManifest(dir, requiredArtifacts(loaded));
  await publishResult(dir, {schema: query ? 'millforge-result/v7' : 'millforge-result/v6', request_id: 'r1', profile_id: p.profile_id,
    profile_digest: loaded.digest, mode: 'agent', status: duplicateFinish ? 'failed' : cancelled ? 'cancelled' : 'completed', domain_outcome: null,
    output: cancelled || duplicateFinish ? null : 'done', diagnostic: duplicateFinish ? {code:'INVALID_FINISH', message:'invalid child terminal'} : cancelled ? {code: 'CANCELLED', message: 'cancelled'} : null,
    counts: {...(query ? {attempts: {started: {root: duplicateFinish ? 1 : 2, child: 1, total: duplicateFinish ? 2 : 3},
        http: {root: duplicateFinish ? 1 : 2, child: 1, total: duplicateFinish ? 2 : 3}},
      request_bytes: duplicateFinish ? '20' : '30', response_bytes: duplicateFinish ? '40' : '60',
      visible_bytes: duplicateFinish ? '2' : '6', child_delivered: duplicateFinish ? 0 : 1} : {}),
      model_requests: duplicateFinish ? 2 : cancelled ? 1 : query ? 3 : 2, tool_calls: 1, input_bytes: 10, output_bytes: duplicateFinish || cancelled ? 0 : 4,
      usage: null, backend_requests: null, cost: null, trace_bytes: (await stat(join(dir, 'trace.jsonl'))).size},
    timing: {started_at: '2026-11-23T00:00:00Z', ended_at: '2026-11-23T00:00:00Z', elapsed_ms: 0},
    closure: duplicateFinish ? {...closure,inference:'disconnected_unknown'} : closure, artifacts});
  return {...await inspectRun(dir),dir};
}

describe('Python context records', () => {
  it('admits context only through the explicit finite v5 profile', async () => {
    const {p} = await records();
    const selected = {...p, schema: 'millforge-profile/v5', capabilities: contextCapabilities};
    expect(validateProfile(selected)).toEqual(selected);
    for (const extensions of [['python-exec/v1', 'python-contex/v1'], [...contextCapabilities.extensions, 'python-query/v1']]) {
      expect(() => validateProfile({...selected, capabilities: {...contextCapabilities, extensions}}))
        .toThrow('unsupported v5 capability tuple');
    }
    expect(() => validateProfile({...p, capabilities: contextCapabilities})).toThrow('unsupported v4 capability tuple');
    expect(() => validateProfile({...selected, mode: 'generate'})).toThrow('requires agent mode');
  });

  it('requires the supported v6 producer and rejects mixed inline and context families', async () => {
    const {p, request, capture} = await records();
    const selected = validateProfile({...p, schema: 'millforge-profile/v5', capabilities: contextCapabilities});
    const preload = contextCapture(capture, request.context);
    for (const millforge of ['0.2.2', '0.2.3']) {
      const admitted = {...preload, versions: {...preload.versions, millforge}};
      expect(validateCapture(admitted, selected, request, sha)).toEqual(admitted);
    }
    for (const millforge of ['0.2.1', '0.2.4']) {
      expect(() => validateCapture({...preload, versions: {...preload.versions, millforge}}, selected, request, sha))
        .toThrow('unsupported Python context record producer or family');
    }
    expect(() => validateCapture(preload, p, request, sha)).toThrow('record/profile family mismatch');
    expect(() => validateCapture(capture, selected, request, sha)).toThrow('unsupported Python context record producer or family');
  });

  it('reads query records only from 0.2.2 and 0.2.3', async () => {
    const {p, request, capture} = await records();
    const selected = validateProfile({...p, schema: 'millforge-profile/v6',
      capabilities: {extensions: [...contextCapabilities.extensions, 'python-query/v1'], packages: []}});
    const context = contextCapture(capture, request.context);
    const query = {...context, schema: 'millforge-capture/v7', request_query: requestQuery,
      python: {...context.python, bridge_sha256: queryBridgeSha256, bridge_protocol: queryBridgeProtocol}};
    for (const millforge of ['0.2.1', '0.2.2', '0.2.3', '0.2.4']) {
      const read = () => validateCapture({...query, versions: {...query.versions, millforge}}, selected, request, sha);
      if (millforge === '0.2.2' || millforge === '0.2.3') expect(read().versions.millforge).toBe(millforge);
      else expect(read).toThrow('unsupported Python query record producer or family');
    }
  });

  it('requires the pinned sidecar identity and exact inventory for saved context', async () => {
    const {p, request, capture} = await records();
    const selected = validateProfile({...p, schema: 'millforge-profile/v5', capabilities: contextCapabilities});
    const contextRequest = {...request, context: ['é']};
    const preload = contextCapture(capture, contextRequest.context);
    expect(validateCapture(preload, selected, contextRequest, sha)).toEqual(preload);
    for (const mismatch of [{bridge_protocol: 'inline/v1'}, {bridge_sha256: sha}, {collector_sha256: sha}]) {
      expect(() => validateCapture({...preload, python: {...preload.python, ...mismatch}}, selected, contextRequest, sha))
        .toThrow('Python context sidecar identity mismatch');
    }
    expect(() => validateCapture({...preload, request_context: describeContext(['xx'])}, selected, contextRequest, sha))
      .toThrow('Python context inventory mismatch');
  });

  it('describes exact bytes in order and projects metadata without inline data', () => {
    const context = ['é🧪', 'sentinel\n', '', 'sentinel\n'];
    const inventory = describeContext(context);
    expect(inventory.items.map(item => item.size_bytes)).toEqual([6, 9, 0, 9]);
    expect(inventory.items.map(item => item.sha256)).toEqual(context.map(item => hash(item)));
    expect(inventory.inventory_sha256).toBe(hash(canonical(inventory.items)));
    expect(contextPrompt('complete task', inventory)).toContain(canonical(inventory.items));
    expect(contextPrompt('complete task', inventory)).not.toContain('sentinel');
    expect(() => describeContext(['\uD800'])).toThrow();
    expect(() => describeContext(Array(65).fill(''))).toThrow();
    expect(() => describeContext(['x'.repeat(1_048_576), 'x'])).toThrow();
  });

  it('inspects a completed and a cancelled preload with exact user-cell accounting', async () => {
    const complete = await savedContext();
    expect(complete.capture.schema).toBe('millforge-capture/v6');
    expect(complete.result.counts).toMatchObject({input_bytes: 10, model_requests: 2, tool_calls: 1});
    const cancelled = await savedContext(undefined, true);
    expect(cancelled.result.status).toBe('cancelled');
    expect(cancelled.result.counts).toMatchObject({input_bytes: 10, model_requests: 1, tool_calls: 1});
  });

  it('refuses invalid acknowledgement and impossible receipt ordering', async () => {
    expect(() => validatePreloadDisposition({dispatch: 'sent', inventory_sha256: sha, problem: null},
      'b'.repeat(64))).toThrow();
    await expect(savedContext(chain => {
      const index = chain.findIndex(item => item.kind === 'context_preload');
      chain.splice(index + 1, 0, {...chain[index]!});
    })).rejects.toThrow('invalid Python context receipt order');
    await expect(savedContext(chain => {
      const end = chain.find(item => item.kind === 'tool_end')!;
      end.payload.dispatch = 'sent';
    }, true)).rejects.toThrow('Python context delivery must precede a cell dispatch');
  });
});

describe('Python R1 finite records', () => {
  it('validates and inspects the v4/v5 family without Python or local admission', async () => {
    const run = await saved();
    expect(run.result.schema).toBe('millforge-result/v5');
    expect(run.result.counts.tool_calls).toBe(1);
    expect(run.capture.python?.lock_sha256).toBe(pythonLockSha256);
  });

  it('preserves v2 request limit tightening for the v4 profile', async () => {
    const {p} = await records();
    expect(tightenLimits(p, {tool_calls: 1}).tool_calls).toBe(1);
    expect(() => tightenLimits(p, {trace_bytes: 16384})).toThrow();
  });

  it('accepts only 0.2.1 through 0.2.3 inline Python captures', async () => {
    const {p, capture, request} = await records();
    for (const millforge of ['0.2.1', '0.2.2', '0.2.3']) {
      const candidate = {...capture, versions: {...capture.versions, millforge}};
      expect(validateCapture(candidate, p, request, sha)).toEqual(candidate);
    }
    for (const millforge of ['0.2.0', '0.2.4']) {
      const candidate = {...capture, versions: {...capture.versions, millforge}};
      expect(() => validateCapture(candidate, p, request, sha)).toThrow('unsupported Python capture version or platform');
    }
  });

  it('rejects mixed families and impossible capture facts', async () => {
    const {p, capture, request} = await records();
    const old = validateProfile({...p, schema: 'millforge-profile/v2', tools: [], capabilities: {extensions: [], packages: []}});
    expect(() => validateCapture(capture, old, request, sha)).toThrow('record/profile family mismatch');
    expect(() => validateCapture({...capture, schema: 'millforge-capture/v3'}, p, request, sha)).toThrow('record/profile family mismatch');
    expect(() => validateCapture({...capture, python: {...capture.python, lock_sha256: sha}}, p, request, sha)).toThrow();
    expect(() => validateCapture({...capture, tool_schemas: [{name: 'python_exec', sha256: sha}]}, p, request, sha)).toThrow();
    expect(() => validateResult({schema: 'millforge-result/v3'}, p, request, capture)).toThrow('record/profile family mismatch');
    expect(() => validateTrace({...event('capture', {profile_digest: sha}), schema: 'millforge-trace/v3'}, p, request, capture))
      .toThrow('record/profile family mismatch');
  });

  it.each(['https://127.0.0.1:123/v1', 'http://localhost:123/v1', 'http://127.0.0.1/v1',
    'http://127.0.0.1:123/v1/', 'http://127.0.0.1:65536/v1'])('refuses unsupported route %s', async base_url => {
    const {p} = await records();
    expect(() => validateProfile({...p, model: {...p.model, base_url}})).toThrow();
  });

  it.each(['{"code":"a","code":"b"}', '{"code":"a"', '{"code":" \\t"}', '{"code":"a\\u0000"}',
    '{"code":"\\ud800"}', '{"code":"valid","other":true}', '{"code":"x"}' + ' '.repeat(16384)])
    ('refuses invalid original arguments', original => {expect(() => parsePythonArguments(original)).toThrow();});

  it('preserves the exact source and enforces the canonical byte budget', () => {
    const code = 'print("🧪")\n';
    expect(parsePythonArguments(JSON.stringify({code}))).toEqual({code});
    expect(() => parsePythonArguments(JSON.stringify({code: '\n'.repeat(10000)}))).toThrow();
  });

  it('refuses an orphan end, extra tool turn, uncertain completed dispatch and arbitrary artifacts', async () => {
    await expect(saved(chain => {chain.find(item => item.kind === 'tool_end')!.payload.call_id = 'orphan';})).rejects.toThrow();
    await expect(saved(chain => {chain.find(item => item.kind === 'tool_end')!.payload.dispatch = 'unknown';})).rejects.toThrow();
    await expect(saved(chain => {
      const end = chain.findIndex(item => item.kind === 'tool_end');
      chain.splice(end + 1, 0, event('tool_start', {call_id: 'another', name: 'python_exec', arguments: {code: 'x'}}));
    })).rejects.toThrow();
    await expect(saved(undefined, true)).rejects.toThrow('cannot adopt additional artifacts');
  });
});

// Rehash the edited trace so readback must evaluate its actual records and disposition.
async function readbackVariant(run: Awaited<ReturnType<typeof savedContext>>, change: (rows:Trace[],result:Result)=>void) {
  const rows:Trace[] = (await readFile(join(run.dir,'trace.jsonl'),'utf8')).trimEnd().split('\n').map(line=>JSON.parse(line) as Trace);
  const result = structuredClone(run.result);
  change(rows,result);
  rows.forEach((row,i)=>{row.sequence=i+1;});
  const encoded = rows.map(row=>JSON.stringify(row)+'\n').join('');
  await writeFile(join(run.dir,'trace.jsonl'),encoded);
  result.counts.trace_bytes = Buffer.byteLength(encoded);
  result.artifacts = await artifactManifest(run.dir,result.artifacts.map(a=>a.path));
  await writeFile(join(run.dir,'result.json'),JSON.stringify(result)+'\n');
  return inspectRun(run.dir);
}

describe('Python query offline inspection', () => {
  it('reconciles all shared attempts, bytes and independently confirmed sends', async () => {
    expect((await savedContext(undefined, false, true)).result.schema).toBe('millforge-result/v7');
  });
  it('publishes and inspects a refused SDK-done child with two native finishes', async () => {
    const saved = await savedContext(undefined, false, true, true);
    expect(saved.result.diagnostic?.code).toBe('INVALID_FINISH');
    expect(saved.result.closure.inference).toBe('disconnected_unknown');
  });
  it('retains a late oversized chunk with an earlier child failure', async () => {
    const run = await savedContext(undefined,false,true,true);
    const checked = await readbackVariant(run,(rows,result)=>{
      rows.find(row=>row.kind==='query_end')!.payload.response_bytes='8193';
      result.counts.response_bytes='8213';
    });
    expect(checked.result.diagnostic?.code).toBe('INVALID_FINISH');
    expect(checked.result.counts.response_bytes).toBe('8213');
  });

  it.each(['TIMEOUT','CANCELLED'] as const)('keeps a later bridge observation under latched %s', async stop => {
    const run = await savedContext(undefined,false,true,true);
    const status = stop==='TIMEOUT'?'timeout':'cancelled';
    const checked = await readbackVariant(run,(rows,result)=>{
      rows.splice(rows.findIndex(row=>row.kind==='query_start'),2);
      const tool = rows.find(row=>row.kind==='tool_end')!.payload;
      tool.status=status;
      Object.assign(object(tool.query),{problem:stop,stop_origin:stop==='TIMEOUT'?'cell_deadline':'operator',host_nested_in:0,
        bridge:{query_id:1,problem:'UNEXPECTED_STDIN',nested_in:0,nested_out:0,stdin_in:500,stdin_out:0,stdin_reply:'not_sent'}});
      rows.at(-2)!.payload={status,code:stop};
      rows.at(-1)!.payload.inference='response_returned';
      result.status=status; result.diagnostic={code:stop,message:stop}; result.closure.inference='response_returned';
      const oneRoot={root:1,child:0,total:1};
      Object.assign(result.counts,{model_requests:1,attempts:{started:oneRoot,http:oneRoot},request_bytes:'10',response_bytes:'20',visible_bytes:'0'});
    });
    expect(checked.result.diagnostic?.code).toBe(stop);
    await expect(readbackVariant({...run,result:checked.result},(rows)=>{
      const i=rows.findIndex(row=>row.kind==='tool_end');
      rows.splice(i,0,{...rows[i]!,kind:'query_refused',payload:{call_id:'native',query_id:1,side:'bridge',problem:'UNEXPECTED_STDIN'}});
    })).rejects.toThrow('query refusal and tool settlement mismatch');
  });
  it.each(['ordinal','dispatch','reply','bytes','final','usage','wrong-root-model','root-partial'])('rejects contradictory %s evidence', async fault => {
    await expect(savedContext(chain => {
      const start = chain.find(r => r.kind === 'query_start')!.payload;
      const end = chain.find(r => r.kind === 'query_end')!.payload;
      const tool = object(chain.find(r => r.kind === 'tool_end')!.payload.query);
      const bridge = object(tool.bridge);
      if (fault === 'ordinal') start.query_id = end.query_id = tool.query_id = bridge.query_id = 2;
      if (fault === 'root-partial') {
        const row = {...event('output_partial',{text:'x'}), schema:'millforge-trace/v7' as const};
        chain.splice(chain.findIndex(r => r.kind === 'model_end'), 0, row);
      }
      if (fault === 'wrong-root-model') chain.find(r => r.kind === 'model_end')!.payload.response_model = 'other';
      if (fault === 'dispatch') start.execute_id = 'another-execute';
      if (fault === 'reply') bridge.stdin_reply = 'unknown';
      if (fault === 'bytes') end.response_bytes = '21';
      if (fault === 'final') chain.splice(chain.findIndex(r => r.kind === 'model_start' && r.payload.attempt === 3), 4);
      if (fault === 'usage') for (const r of chain.filter(r => ['model_end','query_end'].includes(r.kind)))
        r.payload.usage = {input_tokens: 1, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: null};
    }, false, true)).rejects.toThrow();
  });
});
