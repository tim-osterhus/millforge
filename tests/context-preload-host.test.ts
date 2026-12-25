import {spawn, type ChildProcess} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {afterEach, expect, it, vi} from 'vitest';
import {type Obj, type Trace, object, parseJson} from '../src/contracts.js';
import {pythonIdentity, pythonLockSha256} from '../src/contracts-v5.js';
import {contextBridgeProtocol, contextBridgeSha256, contextCollectorSha256} from '../src/contracts-v6.js';
import {executeWorker} from '../src/pi-host.js';
import {loadProfile} from '../src/profile.js';
import {loadPythonAdmission, PythonBridge} from '../src/python-r1-host.js';
import {admitRuntime,runtimeNeed} from '../src/runtime-admission.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: vi.fn(),
}));
vi.mock('../src/python-r1-host.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/python-r1-host.js')>(), loadPythonAdmission: vi.fn(),
}));

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) await rm(root, {recursive: true, force: true});
});

function toolResponse(): Response {
  const call = {index: 0, id: 'native', type: 'function',
    function: {name: 'python_exec', arguments: JSON.stringify({code: 'print("cell effect")'})}};
  const chunks = [{delta: {role: 'assistant', tool_calls: [call]}, finish_reason: null},
    {delta: {}, finish_reason: 'tool_calls'}];
  const sse = chunks.map(choice => 'data: ' + JSON.stringify({
    id: 'scripted', object: 'chat.completion.chunk', created: 1, model: 'python-context-loopback',
    choices: [{index: 0, ...choice}],
  }) + '\n\n').join('');
  return new Response(sse + 'data: [DONE]\n\n', {headers: {'content-type': 'text/event-stream'}});
}

function frame(payload: Obj): Buffer {
  const data = Buffer.from(JSON.stringify(payload));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  return Buffer.concat([header, data]);
}

it.skipIf(process.platform !== 'linux').each(['TOOL_ERROR', 'CANCELLED', 'TIMEOUT'] as const)(
  'records an observed preload send followed by %s before user-cell dispatch', async problem => {
    const abort = new AbortController();
    const root = await mkdtemp(join(tmpdir(), 'millforge-preload-host-'));
    roots.push(root);
    const scratch = await mkdtemp('/tmp/mfpy-');
    roots.push(scratch);
    const profileDir = join(root, 'profile');
    const dir = join(root, 'run');
    await mkdir(profileDir);
    await writeFile(join(profileDir, 'profile.json'),
      await readFile(new URL('../optional/python-r1/profile.context.example.json', import.meta.url)));
    const profile = await loadProfile(profileDir);
    vi.stubEnv('PI_OFFLINE', '1');
    vi.stubEnv('PI_CODING_AGENT_DIR', join(dir, 'pi'));
    vi.stubEnv('HOME', join(dir, 'pi'));
    vi.stubEnv('TMPDIR', join(dir, 'tmp'));

    const fetch = vi.fn().mockResolvedValueOnce(toolResponse()).mockRejectedValue(new Error('unexpected continuation'));
    vi.stubGlobal('fetch', fetch);
    const digest = 'a'.repeat(64);
    const manifest = join(root, 'synthetic-manifest.json');
    vi.mocked(loadPythonAdmission).mockResolvedValue({
      manifest, interpreter: '/fixture/python', bridge: '/fixture/bridge.py', collector: '/fixture/nano_output.py',
      protocol: contextBridgeProtocol, capture: {...pythonIdentity, admission_sha256: digest,
        environment_sha256: digest, lock_sha256: pythonLockSha256, interpreter_sha256: digest,
        bridge_sha256: contextBridgeSha256, collector_sha256: contextCollectorSha256},
    });

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {stdin, stdout, kill: vi.fn().mockReturnValue(true)});
    stdin.once('finish', () => {
      stdout.end();
      child.emit('close', 0, null);
    });
    const writes: Obj[] = [];
    let expireWork: (() => void) | undefined;
    stdin.on('data', (data: Buffer) => {
      const call = object(parseJson(data.subarray(4, 4 + data.readUInt32BE(0))));
      writes.push(call);
      if (call.type !== 'preload') return;
      const call_id = call.call_id!;
      queueMicrotask(() => {
        stdout.write(frame({type: 'preload_dispatch', call_id, dispatch: 'sent'}));
        if (problem === 'TIMEOUT' && expireWork) expireWork();
        else if (problem === 'TOOL_ERROR') {
          stdout.write(frame({type: 'preload_end', call_id, dispatch: 'sent', inventory_sha256: null, problem}));
        } else abort.abort();
      });
    });
    vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);

    // Keep the real bridge decoder and settlement. Substitute the protected admission and child for this test.
    const preload = PythonBridge.prototype.preload;
    vi.spyOn(PythonBridge.prototype, 'preload').mockImplementation(function (this: PythonBridge, ...args) {
      (this as unknown as {start(): void}).start();
      return preload.apply(this, args);
    });

    if (problem === 'TIMEOUT') {
      const schedule = globalThis.setTimeout;
      // The 20-second work deadline is longer than the profile's 5-second model and 8-second cell limits.
      vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
        if (!expireWork && delay !== undefined && delay > 10_000) expireWork = () => callback(...args);
        return schedule(callback, delay, ...args);
      });
    }
    const reply = await executeWorker({runtime:await admitRuntime(runtimeNeed(profile.profile),{}), dir, profileDir,
      request: {schema: 'millforge-request/v1', request_id: 'preload-fixture', profile_id: profile.profile.profile_id,
        profile_digest: profile.digest, expected_mode: 'agent', task: 'Read selected context.', context: ['context fixture'],
        workspace: root, limits: {}, correlation: {}},
      python: {manifest, sha256: digest, scratch}, tools: [],
      deadlineNs: (process.hrtime.bigint() + 20_000_000_000n).toString(), startedAt: new Date().toISOString(),
    }, abort.signal);
    const trace = (await readFile(join(dir, 'trace.jsonl'), 'utf8')).trimEnd().split('\n')
      .map(line => parseJson(line) as unknown as Trace);
    const toolEvents = trace.filter(record => ['tool_start', 'context_preload', 'tool_end'].includes(record.kind));

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({type: 'preload', call_id: 'native'});
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(toolEvents.map(record => record.kind)).toEqual(['tool_start', 'context_preload', 'tool_end']);
    expect(toolEvents[1]!.payload).toEqual({call_id: 'native', dispatch: 'sent', inventory_sha256: null, problem});
    const status = problem === 'TIMEOUT' ? 'timeout' : problem === 'CANCELLED' ? 'cancelled' : 'failed';
    expect(toolEvents[2]!.payload).toEqual({call_id: 'native', status, text: '', truncated: false,
      dispatch: 'not_sent', cell_settled: false});
    expect(reply.draft).toMatchObject({status, diagnostic: {code: problem}, counts: {model_requests: 1, tool_calls: 1}});
  },
);
