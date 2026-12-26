/** Runs the built CLI against a scripted loopback peer. Shared by the tests of selected extensions. */
import {spawn, type ChildProcess} from 'node:child_process';
import * as fs from 'node:fs/promises';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import * as path from 'node:path';
import type {Json, Obj, Result, Trace} from '../../src/contracts.js';

export type Body = Obj & {messages: Obj[]; tools?: Obj[]};
export type Step = {text?: string; tools?: [name: string, args: Json][]; status?: number; hold?: boolean; delay?: number; usage?: {input: number; output: number}; length?: boolean};
/** A step can depend on the request, like a model that reads the last tool result. */
export type Script = (Step | ((body: Body) => Step))[];
export type Api = 'openai-completions' | 'anthropic-messages';

export function toolNames(body: Body): string[] {
  return (body.tools ?? []).map(tool => String(tool.name ?? (tool.function as Obj).name));
}
/** Every text in the last message. */
export function lastText(body: Body): string { return JSON.stringify(body.messages.at(-1)!.content); }

export async function peer(api: Api, script: Script) {
  const bodies: Body[] = [], sockets = new Set<import('node:net').Socket>();
  let closed = 0;
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw) as Body, index = bodies.push(body) - 1, found = script[index];
    const step = typeof found === 'function' ? found(body) : found ?? {status: 599};
    response.on('close', () => { if (!response.writableFinished) closed++; });
    if (step.delay) await new Promise(resolve => setTimeout(resolve, step.delay));
    if (step.status) { response.writeHead(step.status, {'content-type': 'application/json'}); response.end('{"error":{"type":"api_error","message":"scripted"}}'); return; }
    response.writeHead(200, {'content-type': 'text/event-stream'});
    const calls = step.tools ?? [], usage = step.usage ?? {input: 5, output: 3};
    if (api === 'openai-completions') {
      const send = (delta: Obj, finish: string | null = null) => response.write('data: ' + JSON.stringify({id: 'fixture', object: 'chat.completion.chunk', created: 1,
        model: body.model, choices: [{index: 0, delta, finish_reason: finish}]}) + '\n\n');
      if (step.text !== undefined) send({content: step.text});
      calls.forEach(([name, args], at) => send({tool_calls: [{index: at, id: `call-${index}-${at}`, type: 'function', function: {name, arguments: JSON.stringify(args)}}]}));
      if (step.hold) { send({content: 'partial'}); return; }
      send({}, step.length ? 'length' : calls.length ? 'tool_calls' : 'stop');
      response.write('data: ' + JSON.stringify({id: 'fixture', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [],
        usage: {prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output}}) + '\n\n');
      response.end('data: [DONE]\n\n');
    } else {
      const send = (type: string, data: Obj) => response.write(`event: ${type}\ndata: ${JSON.stringify({type, ...data})}\n\n`);
      send('message_start', {message: {id: `message-${index}`, type: 'message', role: 'assistant', model: body.model!, content: [], stop_reason: null, usage: {input_tokens: usage.input, output_tokens: 0}}});
      const blocks: [Obj, Obj][] = [...(step.text === undefined ? [] : [[{type: 'text', text: ''}, {type: 'text_delta', text: step.text}] as [Obj, Obj]]),
        ...calls.map(([name, args], at) => [{type: 'tool_use', id: `call-${index}-${at}`, name, input: {}}, {type: 'input_json_delta', partial_json: JSON.stringify(args)}] as [Obj, Obj])];
      blocks.forEach(([start, delta], at) => { send('content_block_start', {index: at, content_block: start}); send('content_block_delta', {index: at, delta}); if (!step.hold) send('content_block_stop', {index: at}); });
      if (step.hold) return;
      send('message_delta', {delta: {stop_reason: step.length ? 'max_tokens' : calls.length ? 'tool_use' : 'end_turn', stop_sequence: null}, usage: {output_tokens: usage.output}});
      send('message_stop', {});
      response.end();
    }
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies, disconnected: () => closed,
    close: async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); }};
}

export const baseLimits = {model_requests: 8, tool_calls: 8, elapsed_seconds: 60, model_timeout_seconds: 20, tool_timeout_seconds: 20, input_bytes: 262144,
  context_bytes: 1048576, output_bytes: 65536, tool_output_bytes: 262144, trace_bytes: 1048576};
/** A v7 profile, or a v8 profile when extensions are named. */
export function featureProfile(origin: string, change: Obj = {}, extensions: string[] = [], capabilities: string[] = [], api: Api = 'openai-completions'): Obj {
  const {limits, model, ...rest} = change, open = api === 'openai-completions';
  return {schema: extensions.length ? 'millforge-profile/v8' : 'millforge-profile/v7', profile_id: 'features', revision: 1, mode: 'agent',
    runtime: {binding_version: 3, requires: ['agent', api, ...capabilities].sort()},
    model: {provider: 'fixture', api, id: 'fixture-model', base_url: open ? origin + '/v1' : origin, auth: {kind: 'none'}, context_tokens: 100000, max_output_tokens: 1024,
      metadata: {source: 'operator', overrides: {name: 'fixture-model', input: ['text'], cost: null, reasoning: false, thinkingLevelMap: {}, contextWindow: 100000, maxTokens: 4096}},
      compat: open ? {maxTokensField: 'max_tokens'} : {}, ...(model as Obj | undefined)},
    instructions: 'Follow the fixture.', sampling: {temperature: null, top_p: null}, tools: ['read'], assets: [],
    capabilities: {extensions, packages: []}, terminal: {format: 'text', required_keys: [], outcome_key: null, outcomes: []},
    limits: {...baseLimits, ...(limits as Obj | undefined)}, ...rest};
}

export interface Run {code: number | null; stderr: string; result: Result | undefined; capture: Obj; trace: Trace[]; workspace: string; root: string; out: string}
export interface Launch {profile: Obj; files?: Record<string, string>; task?: string; env?: NodeJS.ProcessEnv; root: string; name?: string; args?: string[]; prepare?: (request: string) => Promise<string>; onStart?: (child: ChildProcess) => void}
/** The built CLI, or the installed one that `MILLFORGE_TEST_CLI` names. */
export const cli = path.resolve(process.env.MILLFORGE_TEST_CLI ?? 'dist/node/src/cli.js');

export async function command(args: string[], env: NodeJS.ProcessEnv = {}, onStart?: (child: ChildProcess) => void): Promise<{code: number | null; stdout: string; stderr: string}> {
  const child = spawn(process.execPath, [cli, ...args], {env: {PATH: process.env.PATH ?? '', ...env}, stdio: ['ignore', 'pipe', 'pipe']});
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += String(data); });
  child.stderr.on('data', data => { stderr += String(data); });
  onStart?.(child);
  const code = await new Promise<number | null>(resolve => child.once('close', resolve));
  return {code, stdout, stderr};
}
export async function temporary(roots: string[]): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'millforge-features-')));
  roots.push(root);
  return root;
}

/** One finite invocation. The saved run is read back with `inspect`, so every test also checks the saved records. */
export async function invoke({profile, files = {}, task = 'Use the fixture.', env = {}, root, name = 'run', args = [], prepare, onStart}: Launch): Promise<Run> {
  const dir = path.join(root, name), workspace = path.join(dir, 'workspace'), profileDir = path.join(dir, 'profile'), out = path.join(dir, 'out');
  await fs.mkdir(workspace, {recursive: true});
  for (const [file, data] of Object.entries(files)) await fs.writeFile(path.join(workspace, file), data);
  await fs.writeFile(path.join(dir, 'profile.json'), JSON.stringify(profile));
  const created = await command(['profile', 'create', profileDir, '--from', path.join(dir, 'profile.json')]);
  if (created.code !== 0) throw new Error(created.stderr);
  await fs.writeFile(path.join(dir, 'request.json'), JSON.stringify({schema: 'millforge-request/v1', request_id: name, profile_id: profile.profile_id,
    profile_digest: (JSON.parse(created.stdout) as Obj).digest, expected_mode: 'agent', task, context: [], workspace, limits: {}, correlation: {}}));
  const {code, stderr} = await command(['run', '--profile', profileDir, '--request', await prepare?.(path.join(dir, 'request.json')) ?? path.join(dir, 'request.json'), '--output-dir', out, ...args], {HOME: root, ...env}, onStart);
  const saved = await fs.access(path.join(out, 'result.json')).then(() => true, () => false);
  if (!saved) return {code, stderr: stderr + await fs.readFile(path.join(out, 'diagnostic.json'), 'utf8').catch(() => ''), result: undefined, capture: {}, trace: [], workspace, root, out};
  const inspected = await command(['inspect', '--run', out]);
  if (inspected.code !== 0) throw new Error(inspected.stderr);
  const {result, capture} = JSON.parse(inspected.stdout) as {result: Result; capture: Obj};
  const trace = (await fs.readFile(path.join(out, 'trace.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Trace);
  return {code, stderr, result, capture, trace, workspace, root, out};
}
export const events = (run: Run, kind: string): Obj[] => run.trace.filter(item => item.kind === kind).map(item => item.payload);
