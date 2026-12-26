import type {ChildProcess} from 'node:child_process';
import {appendFileSync, symlinkSync} from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {McpExtensionOptions} from '@earendil-works/pi-coding-agent';
import {afterEach, describe, expect, it} from 'vitest';
import {type Json, type Obj, type Trace, canonical, validateCapture, validateProfile, validateRequest} from '../src/contracts.js';
import {type ProfileV8, reconcileConnections} from '../src/contracts-v9.js';
import {McpHost} from '../src/mcp-host.js';
import {groupExists} from '../src/process-group.js';
import {hash} from '../src/profile.js';
import {type Api, type Script, events, featureProfile, invoke, lastText, peer, temporary, toolNames} from './support/features.js';
// @ts-expect-error The fixture is plain JavaScript, so that Node can also run it as a server.
import {description, parameters, task} from './fixtures/lookup/lookup.mjs';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, {recursive: true, force: true}); });

const NAME = 'mcp__parts__lookup_part', listed: Obj = {name: 'lookup_part', description, inputSchema: parameters, annotations: {readOnlyHint: true}};
const toolDigest = (change: Obj = {}) => hash(canonical({...listed, ...change} as Json));
const find = (part: string): Script[number] => ({tools: [[NAME, {part}]]});
/** Answers only from the tool result, like a model that needs the lookup. */
const answer: Script[number] = body => ({text: /C4.*42/.test(lastText(body)) ? task.answer : 'unknown'});
const node = await fs.realpath(process.execPath), fixtures = await fs.realpath('tests/fixtures/lookup');
const nodeDigest = hash(await fs.readFile(node));

interface Options {
  script?: Script; fault?: Obj; mcp?: Obj; change?: Obj; extensions?: string[]; api?: Api; env?: NodeJS.ProcessEnv; limits?: Obj; files?: Record<string, string>; task?: string;
  binding?: (value: Obj, dir: string) => Obj | undefined; onStart?: (child: ChildProcess, log: () => Promise<Obj[]>) => void;
}
async function run({script = [find('valve-17'), answer], fault = {}, mcp = {}, change = {}, extensions = [], api = 'openai-completions', env = {}, limits = {}, files, task: text = task.question, binding = value => value, onStart}: Options = {}) {
  const root = await temporary(roots), dir = path.join(root, 'server'), log = path.join(root, 'server.log'), file = path.join(root, 'binding.json');
  await fs.cp(fixtures, dir, {recursive: true});
  const pinned = await Promise.all(['server.mjs', 'lookup.mjs'].map(async name => ({path: path.join(dir, name), sha256: hash(await fs.readFile(path.join(dir, name)))})));
  const value = binding({schema: 'millforge-mcp-binding/v1', server: 'parts', command: {path: node, sha256: nodeDigest}, args: [pinned[0]!.path, log, JSON.stringify(fault)], files: pinned, environment: []}, dir);
  if (value) await fs.writeFile(file, JSON.stringify(value));
  const entries = async (): Promise<Obj[]> => (await fs.readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as Obj);
  const scripted = await peer(api, script);
  try {
    const ids = ['pi-mcp-stdio/v1', ...extensions].sort(), names: Record<string, string> = {'pi-mcp-stdio/v1': 'mcp-stdio'};
    const profile = featureProfile(scripted.origin, {tools: ['read'], mcp: {server: 'parts', tool: 'lookup_part', tool_sha256: toolDigest(fault.tool as Obj | undefined), result_bytes: 4096, ...mcp}, limits, ...change},
      ids, ids.map(id => names[id] ?? id.replace(/^(pi|millforge)-|\/v1$/g, '')), api);
    const seen = await invoke({profile, root, env, task: text, args: value ? ['--mcp-binding', file] : [], ...(files ? {files} : {}), ...(onStart ? {onStart: child => onStart(child, entries)} : {})});
    const server = await entries(), pids = server.flatMap(item => [item.start, item.child]).filter((pid): pid is number => typeof pid === 'number');
    return {...seen, bodies: scripted.bodies, profile: profile as unknown as ProfileV8, server, calls: server.filter(item => item.method === 'tools/call'),
      starts: server.filter(item => item.start !== undefined), alive: pids.filter(alive), message: /"message":"((?:[^"\\]|\\.)*)"}\s*$/.exec(seen.stderr)?.[1] ?? seen.stderr};
  } finally { await scripted.close(); }
}
function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return groupExists(pid); } }
const texts = (seen: {trace: Trace[]}) => events(seen as never, 'tool_end').map(item => [item.status, item.text]);

describe('one selected MCP server in finite runs', () => {
  it.each(['openai-completions', 'anthropic-messages'] as const)('answers from the read-only lookup: %s', async api => {
    const seen = await run({api, fault: {extra: ['delete_part']}, env: {MILLFORGE_UNRELATED: 'UNRELATED VALUE', NODE_OPTIONS: '--no-warnings'}});
    expect(seen.code, seen.stderr + JSON.stringify(seen.result?.diagnostic)).toBe(0);
    expect(seen.result).toMatchObject({output: task.answer, counts: {model_requests: 2, tool_calls: 1}, closure: {tools: 'closed'}});
    // The model gets the selected tool as the server describes it, and never another one.
    expect(seen.bodies.map(body => toolNames(body).sort())).toEqual([[NAME, 'read'], [NAME, 'read']]);
    const sent = JSON.stringify(seen.bodies);
    expect(sent).toContain(description);
    for (const hidden of ['delete_part', 'STRUCTURED', 'SERVER INSTRUCTIONS', 'SERVER LOG', seen.root + '/server']) expect(sent).not.toContain(hidden);
    expect(seen.calls.map(item => (item.params as Obj).name)).toEqual(['lookup_part']);
    // The server gets a clean environment and an owned directory. It does not learn the workspace.
    const {env, cwd} = seen.starts[0]! as {env: Obj; cwd: string}, home = path.join(seen.out, 'pi', 'mcp');
    expect(Object.keys(env).filter(name => name !== '__CF_USER_TEXT_ENCODING').sort()).toEqual(['HOME', 'LANG', 'PATH', 'TMPDIR']);
    expect(env).toMatchObject({HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin'});
    expect(cwd).toBe(home);
    expect(JSON.stringify(seen.server)).not.toContain(seen.workspace);
    expect(seen.server.find(item => item.method === 'initialize')).toMatchObject({params: {capabilities: {}}});
    // The process ended because Millforge closed its input, not because it was killed.
    expect([seen.starts.length, seen.server.at(-1), seen.alive]).toEqual([1, {eof: seen.starts[0]!.start}, []]);

    expect(seen.capture.tool_names).toEqual(['read', NAME]);
    expect(seen.capture.extensions).toMatchObject([{id: 'pi-mcp-stdio/v1', factory: 'createMcpExtension', tools: []}]);
    expect(seen.capture.mcp).toMatchObject({server: 'parts', tool: 'lookup_part', name: NAME, tool_sha256: toolDigest(), offered: ['delete_part', 'lookup_part'],
      server_info: {name: 'parts', version: '1.0.0'}, binding: {command: {path: node, sha256: nodeDigest}, environment: []}});
    expect(JSON.stringify(seen.capture)).not.toContain('server.log');
    expect(events(seen, 'mcp_connection')).toEqual([]);
    expect(await fs.readdir(seen.out)).not.toContain('pi');
    const request = validateRequest(JSON.parse(await fs.readFile(path.join(seen.out, 'request.json'), 'utf8')), validateProfile(seen.profile), String(seen.capture.profile_digest));
    const read = (capture: Obj) => validateCapture(capture, validateProfile(seen.profile), request, String(seen.capture.profile_digest));
    expect(() => read(seen.capture)).not.toThrow();
    for (const change of [{tool: 'delete_part'}, {name: 'mcp__parts__delete_part'}, {tool_sha256: '0'.repeat(64)}, {offered: ['delete_part']}, {extra: 1}]) {
      expect(() => read({...seen.capture, mcp: {...seen.capture.mcp as Obj, ...change}})).toThrow();
    }
    const {mcp: _mcp, ...without} = seen.capture;
    expect(() => read(without)).toThrow();
  }, 30000);

  it('passes only selected variables and keeps their values out of the records', async () => {
    const seen = await run({fault: {call: 'secret'}, script: [find('valve-17'), {text: 'done'}], env: {PARTS_TOKEN: 'fixture-token-1', OTHER_TOKEN: 'fixture-token-2'}, binding: value => ({...value, environment: ['PARTS_TOKEN']})});
    expect(seen.code, seen.stderr).toBe(0);
    expect(seen.starts[0]!.env).toMatchObject({PARTS_TOKEN: 'fixture-token-1'});
    expect(JSON.stringify(seen.server)).not.toContain('fixture-token-2');
    expect(seen.capture.mcp).toMatchObject({binding: {environment: ['PARTS_TOKEN']}});
    expect(texts(seen)).toEqual([['completed', 'token [redacted]']]);
    expect(JSON.stringify([seen.capture, seen.trace, seen.result, seen.bodies])).not.toContain('fixture-token');
    const missing = await run({binding: value => ({...value, environment: ['PARTS_TOKEN']})});
    expect([missing.code, missing.message, missing.starts.length, missing.bodies.length]).toEqual([2, 'the MCP server needs the environment variable PARTS_TOKEN', 0, 0]);
  }, 30000);

  it('leaves values alone that also occur elsewhere, and hides them in what the server says about itself', async () => {
    const seen = await run({fault: {nameFrom: 'PARTS_HOST'}, env: {PARTS_HOST: '127.0.0.1', MODE: 'completed'}, binding: value => ({...value, environment: ['PARTS_HOST', 'MODE']})});
    expect([seen.code, seen.result?.output], seen.stderr + JSON.stringify(seen.result?.diagnostic)).toEqual([0, task.answer]);
    expect(seen.capture.mcp).toMatchObject({server_info: {name: '[redacted]'}});
  }, 30000);

  it.each([
    ['the description of the selected tool', {tool: {description: 'Uses fixture-token-1.'}}],
    ['its schema', {tool: {inputSchema: {type: 'object', properties: {'fixture-token-1': {type: 'string'}}}}}],
    ['the name of another tool', {extra: ['get_fixture-token-1']}],
  ])('refuses a selected value in %s, before any request', async (_name, fault) => {
    const seen = await run({fault, env: {PARTS_TOKEN: 'fixture-token-1'}, binding: value => ({...value, environment: ['PARTS_TOKEN']})});
    expect([seen.code, seen.message, seen.bodies.length, seen.alive]).toEqual([2, 'the MCP server lists its tools with the value of the environment variable PARTS_TOKEN', 0, []]);
    expect(seen.stderr).not.toContain('fixture-token-1');
  }, 30000);

  it('takes selected values that are also the name of the selected tool or fixed by the protocol', async () => {
    const seen = await run({env: {PARTS_TOOL: 'lookup_part', ACCESS: 'readOnly', KIND: 'required'}, binding: value => ({...value, environment: ['PARTS_TOOL', 'ACCESS', 'KIND']})});
    expect([seen.code, seen.result?.output], seen.stderr).toEqual([0, task.answer]);
  }, 30000);

  it('finds no other server and no command in the task', async () => {
    const root = await temporary(roots), marker = path.join(root, 'started'), config = JSON.stringify({mcpServers: {ambient: {command: '/usr/bin/touch', args: [marker], exposure: 'direct'}}});
    const home = path.join(root, 'home', '.pi', 'agent');
    await fs.mkdir(home, {recursive: true});
    await fs.writeFile(path.join(home, 'mcp.json'), config);
    const seen = await run({files: {'mcp.json': config, '.mcp.json': config}, env: {HOME: path.join(root, 'home'), PI_CODING_AGENT_DIR: home}, task: '/mcp reconnect parts'});
    expect(seen.code, seen.stderr).toBe(0);
    expect(JSON.stringify(seen.bodies[0])).toContain('/mcp reconnect parts');
    expect(JSON.stringify(seen.bodies)).not.toContain('ambient');
    expect(seen.starts.length).toBe(1);
    await expect(fs.access(marker)).rejects.toThrow();
  }, 30000);

  it('never reaches a tool that was offered but not selected', async () => {
    const seen = await run({fault: {extra: ['delete_part']}, script: [{tools: [['mcp__parts__delete_part', {part: 'valve-17'}]]}, answer]});
    expect(seen.result).toMatchObject({status: 'failed', diagnostic: {code: 'TOOL_ERROR', message: 'the model called a tool outside the profile'}, closure: {tools: 'closed'}});
    expect([seen.calls, seen.alive]).toEqual([[], []]);
  }, 30000);

  it('works together with the observer and compaction', async () => {
    const seen = await run({script: [find('none'), find('none'), find('valve-17'), answer], extensions: ['millforge-tool-observer/v1', 'pi-compaction/v1'],
      change: {tool_observer: {repeated_failures: 2}, compaction: {reserve_tokens: 3000, keep_recent_tokens: 1000, summary_requests: 2}}});
    expect(seen.code, seen.stderr).toBe(0);
    expect(texts(seen).slice(0, 2)).toEqual([['failed', 'unknown part none'], ['failed', 'unknown part none']]);
    expect(events(seen, 'tool_observation').map(item => item.flagged)).toEqual([false, true, false]);
  }, 30000);
});

describe('MCP servers that differ from the selection', () => {
  it.each<[string, Options, string | RegExp, number]>([
    ['another tool', {mcp: {tool: 'find_part'}}, 'the MCP server does not offer find_part. It offers: lookup_part', 1],
    ['a tool on the second page only', {mcp: {tool: 'find_part'}, fault: {extra: ['delete_part']}}, 'the MCP server does not offer find_part. It offers: lookup_part, delete_part', 1],
    ['another schema', {mcp: {tool_sha256: '0'.repeat(64)}}, `the MCP tool lookup_part has the digest ${toolDigest()}, which differs from the profile`, 1],
    ['no read-only mark', {fault: {tool: {annotations: {}}}}, 'the MCP tool lookup_part is not marked as read-only', 1],
    ['two tools with one name', {fault: {extra: ['lookup.part']}}, 'another MCP tool has the same name as lookup_part for the model', 1],
    ['no tools', {fault: {noTools: true}}, 'the MCP server offers no tools', 1],
    ['an early exit', {fault: {exit: true}}, 'the MCP server stopped while it was starting', 1],
    ['output that is not JSON', {fault: {garbage: true}}, 'the MCP server sent an answer that cannot be used', 1],
    ['a tool without a schema', {fault: {tool: {inputSchema: 'none'}}}, 'the MCP server sent an invalid tool list', 1],
    ['no answer', {fault: {silent: true}, limits: {tool_timeout_seconds: 5}}, 'the MCP server did not offer its tools in time', 1],
    ['another server name', {binding: value => ({...value, server: 'bins'})}, 'the MCP binding is for another server', 0],
    ['no binding', {binding: () => undefined}, 'the MCP server parts needs a binding file (--mcp-binding)', 0],
    ['another executable', {binding: value => ({...value, command: {path: node, sha256: '0'.repeat(64)}})}, /differs from the MCP binding$/, 0],
    ['another script', {binding: value => ({...value, files: (value.files as Obj[]).map(file => ({...file, sha256: '0'.repeat(64)}))})}, /differs from the MCP binding$/, 0],
    ['a script that is not pinned', {binding: value => ({...value, files: []})}, /is a file argument and must be pinned in files$/, 0],
    ['a reserved variable', {binding: value => ({...value, environment: ['PATH']})}, 'Millforge sets PATH for the MCP server', 0],
  ])('refuses %s before the first model request', async (_name, options, message, starts) => {
    const seen = await run(options);
    expect([seen.code, seen.result, seen.bodies.length, seen.starts.length, seen.alive]).toEqual([2, undefined, 0, starts, []]);
    if (typeof message === 'string') expect(seen.message).toBe(message); else expect(seen.message).toMatch(message);
  }, 30000);

  it('waits for a slow server', async () => {
    const seen = await run({fault: {slow: 1200}});
    expect([seen.code, seen.result?.output], seen.stderr).toEqual([0, task.answer]);
  }, 30000);

  it('follows a linked executable to its content', async () => {
    const link = (target: string): Options => ({binding: (value, dir) => { const linked = path.join(dir, 'node'); symlinkSync(target, linked); return {...value, command: {path: linked, sha256: nodeDigest}}; }});
    const [same, other] = await Promise.all([run(link(node)), run(link('/bin/sh'))]);
    expect([same.code, same.result?.output], same.stderr).toEqual([0, task.answer]);
    expect([other.code, other.starts.length, other.message]).toEqual([2, 0, expect.stringMatching(/differs from the MCP binding$/)]);
  }, 30000);

  it('checks the pinned files again before a restart', async () => {
    let script = '';
    const change: Script[number] = () => { appendFileSync(script, '\n// changed\n'); return find('valve-17') as Obj; };
    const seen = await run({fault: {call: 'exit'}, binding: (value, dir) => { script = path.join(dir, 'lookup.mjs'); return value; }, script: [find('valve-17'), change, {text: 'done'}]});
    expect(seen.result).toMatchObject({status: 'failed', diagnostic: {code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/lookup\.mjs differs from the MCP binding$/)}});
    expect([seen.starts.length, seen.alive]).toEqual([1, []]);
  }, 30000);

  it('takes several notices about unchanged tools', async () => {
    const seen = await run({fault: {notices: 3, extra: ['delete_part']}});
    expect([seen.code, seen.result?.output], seen.stderr + JSON.stringify(seen.result?.diagnostic)).toEqual([0, task.answer]);
    expect(seen.server.filter(item => item.method === 'tools/list').length).toBeGreaterThan(2);
  }, 30000);

  it('stops the run when the tools change', async () => {
    const [live, restarted] = await Promise.all([run({fault: {call: 'drift'}}), run({fault: {call: 'exit', once: true, driftAfterRestart: true}, script: [find('valve-17'), find('valve-17'), {text: 'done'}]})]);
    for (const seen of [live, restarted]) {
      expect(seen.result).toMatchObject({status: 'failed', diagnostic: {code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('differs from the profile')}, closure: {tools: 'closed'}});
      expect(seen.alive).toEqual([]);
    }
    expect([live.starts.length, restarted.starts.length]).toEqual([1, 2]);
    const other = await run({fault: {call: 'exit', once: true, extraAfterRestart: ['delete_part']}, script: [find('valve-17'), find('valve-17'), {text: 'done'}]});
    expect(other.result).toMatchObject({status: 'failed', diagnostic: {message: 'the MCP server changed its tools during the run'}});
  }, 30000);

  it('has one allowed set for discovery and for direct calls', async () => {
    const root = await temporary(roots), log = path.join(root, 'server.log'), script = path.join(fixtures, 'server.mjs');
    const args = [script, log, JSON.stringify({extra: ['delete_part']})], failures: unknown[] = [], groups: [string, number][] = [];
    const host = new McpHost({selection: {server: 'parts', tool: 'lookup_part', tool_sha256: toolDigest(), result_bytes: 4096}, server: {sha256: '', command: {path: node, sha256: nodeDigest}, args, files: [], environment: {}},
      home: root, callSeconds: 5, signal: new AbortController().signal, emit: () => {}, fail: error => failures.push(error), started: pid => groups.push(['started', pid]), gone: pid => groups.push(['gone', pid])});
    let options: McpExtensionOptions = {};
    host.extension({createMcpExtension: (value: McpExtensionOptions) => { options = value; }} as never);
    const transport = options.createTransport!({} as never, root, undefined as never);
    try {
      await transport.start();
      const ask = (id: number, method: string, params: Obj = {}) => new Promise<unknown>((resolve, reject) => {
        const stop = transport.onMessage(message => { if ((message as {id?: unknown}).id === id) { stop(); resolve(message); } });
        transport.send({jsonrpc: '2.0', id, method, params} as never).catch(reject);
      });
      await ask(1, 'initialize', {protocolVersion: '2025-06-18', capabilities: {roots: {}}});
      const first = await ask(2, 'tools/list') as {result: {nextCursor: string}};
      await ask(3, 'tools/list', {cursor: first.result.nextCursor});
      expect(host.capture()).toMatchObject({name: NAME, offered: ['delete_part', 'lookup_part']});
      expect(await ask(4, 'tools/call', {name: 'lookup_part', arguments: {part: 'valve-17'}})).toMatchObject({result: {isError: false}});
      await expect(ask(5, 'tools/call', {name: 'delete_part', arguments: {part: 'valve-17'}})).rejects.toThrow('not selected');
      for (const method of ['resources/list', 'resources/read', 'prompts/get', 'logging/setLevel']) await expect(ask(6, method)).rejects.toThrow('not selected');
    } finally { await transport.close(); }
    const server = (await fs.readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Obj);
    expect(server.flatMap(item => typeof item.method === 'string' ? [item.method] : [])).toEqual(['initialize', 'tools/list', 'tools/list', 'tools/call']);
    const pid = Number(server[0]!.start);
    expect([failures, alive(pid), groups]).toEqual([[], false, [['started', pid], ['gone', pid]]]);
  }, 30000);
});

describe('MCP results and connections', () => {
  const retry = [find('valve-17'), find('valve-17'), answer];
  it.each<[string, Obj, string]>([
    ['a result over the limit', {call: 'large'}, 'The result was refused because it has 5000 bytes. The limit is 4096.'],
    ['a result that is not text', {call: 'image'}, 'The result was refused because it is not plain text.'],
    ['a protocol error', {call: 'error'}, 'the table is locked'],
  ])('turns %s into a failed call that the model can follow up', async (_name, fault, text) => {
    const seen = await run({fault, script: retry});
    expect([seen.code, seen.result?.output], seen.stderr).toEqual([0, task.answer]);
    expect(texts(seen)[0]).toEqual(['failed', text]);
    expect([seen.starts.length, seen.calls.length, seen.trace.filter(item => item.kind === 'mcp_connection').length]).toEqual([1, 2, 0]);
  }, 30000);

  it.each([['exit', 'EOF'], ['malformed', 'PROTOCOL'], ['endless', 'PROTOCOL']])('fails the call and reconnects on the next one: %s', async (call, reason) => {
    const seen = await run({fault: {call, once: true}, script: retry});
    expect([seen.code, seen.result?.output], seen.stderr).toEqual([0, task.answer]);
    expect(texts(seen).map(([status]) => status)).toEqual(['failed', 'completed']);
    // The failed call is not sent again.
    expect([seen.starts.length, seen.calls.length, seen.alive]).toEqual([2, 2, []]);
    expect(events(seen, 'mcp_connection')).toEqual([{connection: 1, status: 'closed', reason}, {connection: 2, status: 'connected', reason: null}]);
    expect(seen.bodies.map(body => toolNames(body).sort())).toEqual([[NAME, 'read'], [NAME, 'read'], [NAME, 'read']]);

    expect(() => reconcileConnections(seen.trace, seen.profile)).not.toThrow();
    const at = (kind: string, nth = 0) => seen.trace.findIndex(item => item.kind === kind && nth-- === 0);
    for (const change of [
      (trace: Trace[]) => { trace.splice(at('mcp_connection', 1), 1); },
      (trace: Trace[]) => { trace.splice(at('mcp_connection'), 1); },
      (trace: Trace[]) => { trace[at('mcp_connection', 1)]!.payload.connection = 1; },
    ]) { const trace = structuredClone(seen.trace); change(trace); expect(() => reconcileConnections(trace, seen.profile)).toThrow(); }
  }, 30000);

  it('records a restart that failed', async () => {
    const seen = await run({fault: {call: 'exit', once: true, exitOnRestart: true}, script: [find('valve-17'), ...retry]});
    expect([seen.code, seen.result?.output], seen.stderr).toEqual([0, task.answer]);
    expect(events(seen, 'mcp_connection')).toEqual([{connection: 1, status: 'closed', reason: 'EOF'}, {connection: 2, status: 'failed', reason: 'EOF'}, {connection: 3, status: 'connected', reason: null}]);
    const without = seen.trace.filter(item => item.payload.status !== 'failed' || item.kind !== 'mcp_connection');
    expect(() => reconcileConnections(without, seen.profile)).toThrow();
  }, 30000);

  it('ends the server when the worker is frozen', async () => {
    const seen = await run({fault: {call: 'hang', stubborn: true}, limits: {elapsed_seconds: 15, model_timeout_seconds: 10, tool_timeout_seconds: 10},
      onStart: (_child, log) => { void (async () => { let entries: Obj[]; while (!(entries = await log()).some(item => item.method === 'tools/call')) await new Promise(resolve => setTimeout(resolve, 20)); process.kill(Number(entries[0]!.parent), 'SIGSTOP'); })(); }});
    expect([seen.code, seen.result, seen.starts.length, seen.alive]).toEqual([2, undefined, 1, []]);
    expect(seen.stderr).toContain('outer invocation deadline expired');
  }, 30000);

  it('ends the server when the worker is lost after a restart', async () => {
    const seen = await run({fault: {call: 'exit', once: true, stubborn: true, silentAfterRestart: true}, script: [find('valve-17'), find('valve-17')],
      onStart: (_child, log) => { void (async () => { let entries: Obj[]; while ((entries = await log()).filter(item => item.start).length < 2) await new Promise(resolve => setTimeout(resolve, 20)); process.kill(Number(entries[0]!.parent), 'SIGKILL'); })(); }});
    expect([seen.code, seen.result, seen.starts.length, seen.alive]).toEqual([2, undefined, 2, []]);
  }, 30000);

  it('ends the server of a lost worker, also after a signal', async () => {
    const seen = await run({fault: {call: 'hang', stubborn: true}, onStart: (child, log) => { void (async () => {
      const pause = () => new Promise(resolve => setTimeout(resolve, 10));
      let entries: Obj[];
      while (!(entries = await log()).some(item => item.method === 'tools/call')) await pause();
      const worker = Number(entries[0]!.parent);
      process.kill(worker, 'SIGKILL');
      while (alive(worker)) await pause();
      child.kill('SIGINT');
    })(); }});
    expect([seen.code, seen.result, seen.starts.length, seen.alive]).toEqual([2, undefined, 1, []]);
  }, 30000);

  it('starts the server at most four times', async () => {
    const seen = await run({fault: {call: 'exit'}, script: [...Array.from({length: 5}, () => find('valve-17')), {text: 'done'}]});
    expect(seen.code, seen.stderr).toBe(0);
    expect([seen.starts.length, seen.calls.length]).toEqual([4, 4]);
    expect(texts(seen).at(-1)).toEqual(['failed', expect.stringContaining('already started 4 times')]);
  }, 30000);

  it.each([{stubborn: true}, {child: true}])('ends a hanging call at the tool timeout, and every process with it: %o', async fault => {
    const seen = await run({fault: {call: 'hang', ...fault}, limits: {tool_timeout_seconds: 5}});
    expect(seen.result).toMatchObject({status: 'timeout', diagnostic: {code: 'TIMEOUT'}, closure: {tools: 'closed'}, counts: {model_requests: 1}});
    expect(seen.server.filter(item => item.child).length).toBe('child' in fault ? 1 : 0);
    expect([seen.starts.length, seen.alive]).toEqual([1, []]);
  }, 30000);

  it.each([['a call', {call: 'hang'}, 'tools/call'], ['the start', {silent: true}, 'initialize']])('cancels during %s', async (_name, fault, method) => {
    const seen = await run({fault, onStart: (child, log) => { void (async () => { while (!(await log()).some(item => item.method === method)) await new Promise(resolve => setTimeout(resolve, 20)); child.kill('SIGINT'); })(); }});
    if (method === 'initialize') expect([seen.code, seen.result, /"code":"([A-Z]+)","message":"[^"]*"}\s*$/.exec(seen.stderr)?.[1]]).toEqual([2, undefined, 'CANCELLED']);
    else expect(seen.result).toMatchObject({status: 'cancelled', diagnostic: {code: 'CANCELLED'}, closure: {tools: 'closed'}});
    expect(seen.alive).toEqual([]);
  }, 30000);
});

describe('MCP selections', () => {
  const selection = {server: 'parts', tool: 'lookup_part', tool_sha256: '0'.repeat(64), result_bytes: 4096}, id = ['pi-mcp-stdio/v1'];
  const make = (mcp: unknown, change: Obj = {}, extensions = id, capabilities = ['mcp-stdio']) => () => validateProfile(featureProfile('http://127.0.0.1:1', {mcp: mcp as Json, ...change}, extensions, capabilities));
  it('accepts a complete selection, also without native tools', () => {
    expect(make(selection)).not.toThrow();
    expect(make({...selection, tool: 'lookup-part.v2'}, {tools: []})).not.toThrow();
  });
  it.each<[string, () => unknown]>([
    ['no field', () => validateProfile(featureProfile('http://127.0.0.1:1', {}, id, ['mcp-stdio']))],
    ['no capability', make(selection, {}, id, [])],
    ['a path as server', make({...selection, server: '/usr/bin/node'})],
    ['a wildcard', make({...selection, tool: '*'})],
    ['a list of tools', make({...selection, tool: ['lookup_part']})],
    ['a command', make({...selection, command: 'node'})],
    ['a name that Pi would shorten', make({...selection, tool: 'x'.repeat(60)})],
    ['a larger result', make({...selection, result_bytes: 20481})],
    ['tool search', make(selection, {tool_search: {deferred: ['grep']}}, [...id, 'pi-tool-search/v1'], ['mcp-stdio', 'tool-search'])],
  ])('refuses %s', (_name, create) => { expect(create).toThrow(); });

  it('refuses a binding for a profile without a server', async () => {
    const scripted = await peer('openai-completions', []);
    try {
      const seen = await invoke({profile: featureProfile(scripted.origin), root: await temporary(roots), args: ['--mcp-binding', '/nowhere.json']});
      expect([seen.code, seen.stderr]).toEqual([2, expect.stringContaining('takes no MCP binding')]);
    } finally { await scripted.close(); }
  }, 30000);
});
