import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as pi from '@earendil-works/pi-coding-agent';
import {afterEach, describe, expect, it} from 'vitest';
import {type Obj, type Trace, validateCapture, validateProfile, validateRequest} from '../src/contracts.js';
import {type ProfileV8, portableProfile, reconcileExposure} from '../src/contracts-v9.js';
import {hasChecks, ordinaryProfile} from '../src/contracts-v8.js';
import {createBinding} from '../src/bindings.js';
import {ToolExposure, loadExtensions} from '../src/extension-host.js';
import {hash} from '../src/profile.js';
import {writeTrace} from '../src/artifacts.js';
import {type Api, type Body, type Script, cli, command, events, featureProfile, invoke, lastText, peer, temporary, toolNames} from './support/features.js';
// @ts-expect-error The fixture is plain JavaScript, so that Node can also run it as a server.
import {table, task} from './fixtures/lookup/lookup.mjs';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, {recursive: true, force: true}); });
const search = {query: 'regex pattern'};
const parts = Object.entries(table as Record<string, Obj>).map(([part, value]) => `${part} bin=${String(value.bin)} torque=${String(value.torque_nm)}`).join('\n') + '\n';
const deferring = (origin: string, deferred: string[], change: Obj = {}, api: Api = 'openai-completions') =>
  featureProfile(origin, {tool_search: {deferred}, ...change}, ['pi-tool-search/v1'], ['tool-search'], api);
/** Answers from the last tool result, like a model that needs the lookup. */
const answer = (body: Body) => {
  const found = /valve-17 bin=(\w+) torque=(\d+)/.exec(lastText(body));
  return {text: found ? `${found[1]}, ${found[2]} Nm` : 'unknown'};
};
async function run(script: Script, deferred: string[], change: Obj = {}, api: Api = 'openai-completions', env: NodeJS.ProcessEnv = {}) {
  const scripted = await peer(api, script);
  try {
    const profile = deferring(scripted.origin, deferred, change, api);
    return {...await invoke({profile, files: {'parts.txt': parts}, task: task.question, env, root: await temporary(roots)}), bodies: scripted.bodies, profile: profile as unknown as ProfileV8};
  } finally { await scripted.close(); }
}

describe('tool search in finite runs', () => {
  it.each(['openai-completions', 'anthropic-messages'] as const)('declares a deferred tool only after a search, then runs it: %s', async api => {
    const seen = await run([{tools: [['tool_search', search]]}, {tools: [['grep', {pattern: 'valve-17', path: 'parts.txt'}]]}, answer], ['grep', 'write'], {}, api);
    expect(seen.code, seen.stderr).toBe(0);
    expect(seen.result!.output).toBe(task.answer);
    expect(seen.bodies.map(body => toolNames(body).sort())).toEqual([['read', 'tool_search'], ['grep', 'read', 'tool_search'], ['grep', 'read', 'tool_search']]);
    // Neither the schema nor the name of an undeclared tool reaches the model before the search.
    expect(JSON.stringify(seen.bodies[0])).not.toMatch(/grep|regex/i);
    expect(JSON.stringify(seen.bodies)).not.toContain('"write"');
    expect(events(seen, 'tools_exposed')).toEqual([{call_id: 'call-0-0', names: ['grep']}]);
    // The recorded digests are those of the system prompts that were sent. A found tool adds its own lines.
    const prompts = seen.bodies.map(body => { const part = body.system ?? body.messages[0]!.content!; return typeof part === 'string' ? part : (part as Obj[]).map(item => item.text).join(''); });
    expect(events(seen, 'provider_payload').map(item => item.system_prompt_sha256)).toEqual(prompts.map(hash));
    expect(prompts[0]).toBe(seen.capture.system_prompt);
    expect([prompts[1] === prompts[0], prompts[2] === prompts[1]]).toEqual([false, true]);
    const sizes = events(seen, 'provider_payload').map(item => item.declared_bytes);
    expect(sizes).toEqual(seen.bodies.map(body => Buffer.byteLength(JSON.stringify(body.tools))));
    expect(seen.result!.counts.tool_calls).toBe(2);
    expect(seen.capture).toMatchObject({schema: 'millforge-capture/v9', extensions: [{id: 'pi-tool-search/v1', factory: 'createToolSearchExtension', tools: ['tool_search'], handlers: []}],
      tool_names: ['read', 'tool_search'], external_tools: [{name: 'rg'}]});
    expect((seen.capture.deferred_tools as Obj[]).map(tool => tool.name)).toEqual(['grep', 'write']);
  }, 30000);

  it('refuses a deferred tool before its declaration, even beside the search, and lets the model recover', async () => {
    const write = ['write', {path: 'early.txt', content: 'effect'}] as [string, Obj];
    const seen = await run([{tools: [write]}, {tools: [['tool_search', {query: 'overwrite'}], write]}, {tools: [write]}, {text: 'done'}], ['write']);
    expect(seen.code, seen.stderr).toBe(0);
    expect(events(seen, 'tool_end').map(item => item.status)).toEqual(['failed', 'completed', 'failed', 'completed']);
    expect(lastText(seen.bodies[1]!)).toContain('Tool write not found');
    expect(await fs.readFile(path.join(seen.workspace, 'early.txt'), 'utf8')).toBe('effect');
  }, 30000);

  it.each(['write', 'codemode', 'lookup_part'])('ends the run when the model calls %s, which the profile does not select', async name => {
    const seen = await run([{tools: [[name, {path: 'never.txt', content: 'x'}]]}, {text: 'done'}], ['grep']);
    expect(seen.result).toMatchObject({status: 'failed', diagnostic: {code: 'TOOL_ERROR'}, counts: {model_requests: 1, tool_calls: 0}, closure: {tools: 'closed'}});
    expect(await fs.readdir(seen.workspace)).toEqual(['parts.txt']);
  }, 30000);

  it('finds nothing for an excluded tool, and starts each session without exposed tools', async () => {
    const query = ['tool_search', {query: 'overwrite'}] as [string, Obj];
    for (let session = 0; session < 2; session++) {
      const seen = await run([{tools: [query]}, {tools: [['tool_search', search]]}, {text: 'done'}], ['grep']);
      expect(seen.code, seen.stderr).toBe(0);
      expect(lastText(seen.bodies[1]!)).toContain('No matching tools found');
      expect(seen.bodies.map(body => toolNames(body).length)).toEqual([2, 2, 3]);
    }
  }, 30000);

  it('counts a search against the tool call limit', async () => {
    const seen = await run([{tools: [['tool_search', search]]}, {tools: [['grep', {pattern: 'valve-17'}]]}, answer], ['grep'], {limits: {tool_calls: 1}});
    expect(seen.result).toMatchObject({status: 'failed', diagnostic: {code: 'LIMIT_EXHAUSTED'}, counts: {tool_calls: 1}});
  }, 30000);

  it('completes the same task as a profile that declares every tool, with a smaller first request and one more turn', async () => {
    const all = ['bash', 'edit', 'write', 'grep', 'ls'], grep = {tools: [['grep', {pattern: 'valve-17', path: 'parts.txt'}]]} as {tools: [string, Obj][]};
    const eager = await peer('openai-completions', [grep, answer]);
    try {
      const direct = await invoke({profile: featureProfile(eager.origin, {tools: ['read', ...all]}), files: {'parts.txt': parts}, task: task.question, root: await temporary(roots)});
      const deferred = await run([{tools: [['tool_search', search]]}, grep, answer], all);
      const sizes = (bodies: Body[]) => bodies.map(body => Buffer.byteLength(JSON.stringify(body.tools))), measured = {direct: sizes(eager.bodies), deferred: sizes(deferred.bodies)};
      expect([direct.code, deferred.code], direct.stderr + deferred.stderr).toEqual([0, 0]);
      expect([direct.result!.output, deferred.result!.output]).toEqual([task.answer, task.answer]);
      expect(measured.deferred).toHaveLength(measured.direct.length + 1);
      expect(measured.deferred[0]).toBeLessThan(measured.direct[0]! / 2);
      if (process.env.MILLFORGE_MEASURE) console.log('MEASURED', JSON.stringify({tools: measured, body: {direct: eager.bodies.map(body => Buffer.byteLength(JSON.stringify(body))), deferred: deferred.bodies.map(body => Buffer.byteLength(JSON.stringify(body)))}}));
    } finally { await eager.close(); }
  }, 30000);

  it('refuses a trial and the terminal UI, before any request', async () => {
    const scripted = await peer('openai-completions', [{text: 'done'}]);
    try {
      const root = await temporary(roots), profile = deferring(scripted.origin, ['grep']);
      const trial = await invoke({profile, root, env: {MILLFORGE_RUNTIME_TRIAL: scripted.origin}});
      expect(trial.code).toBe(2);
      expect(trial.stderr).toContain('A runtime trial cannot use tool-search.');
      const words = [process.execPath, cli, 'tui', '--profile', path.join(root, 'run/profile')];
      const terminal = process.platform === 'darwin' ? ['-q', '/dev/null', ...words] : ['-qec', words.map(word => `'${word}'`).join(' '), '/dev/null'];
      if (existsSync('/usr/bin/script')) expect(spawnSync('/bin/sh', ['-c', 'exec /usr/bin/script "$@" </dev/null', 'sh', ...terminal], {encoding: 'utf8', timeout: 20000, env: {PATH: process.env.PATH, HOME: root}}).stdout)
        .toContain('TUI requires an ordinary v1, v2 or v7 agent profile');
      expect(scripted.bodies).toEqual([]);
    } finally { await scripted.close(); }
  }, 30000);

  it('refuses a route that declares later tools inside messages, before any request', async () => {
    for (const [api, flag] of [['openai-completions', 'supportsMidConvoToolAdditions'], ['anthropic-messages', 'supportsMidConvoToolChanges']] as const) {
      const seen = await run([{text: 'done'}], ['grep'], {model: {compat: {[flag]: true}}}, api);
      expect(seen.code).toBe(2);
      expect(JSON.parse(seen.stderr.trim().split("\n").at(-1)!)).toMatchObject({code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining(flag)});
      expect(seen.bodies).toEqual([]);
    }
  }, 30000);

  // Pi puts its own system text before the captured one for such a key, and renames native tools.
  it.each([['sk-ant-oat01-fixture', 2, 0], ['sk-ant-api03-fixture', 0, 1]] as const)('checks the kind of Anthropic key before any request: %s', async (key, code, requests) => {
    const seen = await run([{text: 'done'}], ['grep'], {model: {auth: {kind: 'env', name: 'FIXTURE_KEY'}}}, 'anthropic-messages', {FIXTURE_KEY: key});
    expect([seen.code, seen.bodies.length], seen.stderr).toEqual([code, requests]);
    if (code) expect(JSON.parse(seen.stderr.trim().split("\n").at(-1)!)).toMatchObject({code: 'INCOMPATIBLE_ROUTE', message: 'a profile with extensions cannot use an Anthropic OAuth token as its key'});
    expect(seen.stderr).not.toContain(key);
  }, 30000);
});

describe('checks behind Pi', () => {
  it('does not send a request with a tool that no search has added', async () => {
    const profile = deferring('http://127.0.0.1:1', ['grep']) as unknown as ProfileV8, exposure = new ToolExposure(profile), api = await import('@earendil-works/pi-ai');
    let sent = 0;
    const binding = async () => createBinding({profile: ordinaryProfile(portableProfile(profile)), profileDigest: '0'.repeat(64), limits: profile.limits, signal: new AbortController().signal, deadline: performance.now() + 30000,
      onTrace: () => {}, onTools: names => exposure.request(names), fetch: async () => { sent++; return new Response('', {status: 500}); }});
    const tool = (name: string) => ({name, description: name, parameters: {type: 'object', properties: {}}}) as never;
    const ask = async (names: string[]) => {
      const {provider, model} = await binding();
      return (await provider.streamSimple(model, api.normalizeContext({systemPrompt: 'x', messages: [{role: 'user', content: 'x', timestamp: 1}], tools: names.map(tool)}), {}).result()).errorMessage;
    };
    expect(await ask(['read', 'tool_search', 'grep'])).toContain('a request declares tools that the profile has not exposed');
    expect(await ask(['read'])).toContain('a request declares tools that the profile has not exposed');
    expect(sent).toBe(0);
    await ask(['read', 'tool_search']);
    expect(sent).toBe(1);
  }, 20000);

  it.each<[string, (api: pi.ExtensionAPI) => void]>([
    ['another tool', api => api.registerTool({name: 'extra', label: 'extra', description: 'x', parameters: {type: 'object', properties: {}} as never, execute: async () => ({content: [], details: {}})})],
    ['a handler', api => { api.on('context', () => undefined); }],
    ['a command', api => api.registerCommand('extra', {description: 'x', handler: async () => {}})],
    ['a provider', api => api.registerProvider('extra', {baseUrl: 'http://127.0.0.1:1', api: 'openai-completions', apiKey: 'x', models: []} as never)],
    ['an error', () => { throw new Error('broken'); }],
  ])('refuses a factory that registers %s', async (_name, more) => {
    const load = async (factory: pi.ExtensionFactory) => loadExtensions(pi, await temporary(roots), new Map([['pi-tool-search/v1', factory]]));
    const reviewed = pi.createToolSearchExtension();
    await expect(load(reviewed)).resolves.toBeDefined();
    await expect(load(async api => { await reviewed(api); more(api); })).rejects.toMatchObject({code: 'UNSUPPORTED_CAPABILITY'});
  });
});

describe('profile v8 and records v9', () => {
  it('works with every profile command', async () => {
    const root = await temporary(roots), at = (name: string) => path.join(root, name), first = deferring('http://127.0.0.1:1', ['grep']);
    const run = async (...args: string[]) => { const seen = await command(['profile', ...args], {HOME: root}); expect(seen.code, seen.stderr).toBe(0); return seen.stdout ? JSON.parse(seen.stdout) as Obj : {}; };
    await fs.writeFile(at('one.json'), JSON.stringify(first));
    await fs.writeFile(at('two.json'), JSON.stringify({...first, tool_search: {deferred: ['grep', 'write']}}));
    await run('create', at('a'), '--from', at('one.json'));
    await run('edit', at('a'), '--from', at('two.json'));
    await run('clone', at('a'), at('b'), '--id', 'copy');
    await run('export', at('a'), at('c')); await run('import', at('c'), at('d'));
    expect((await run('validate', at('d'))).digest).toBe((await run('show', at('a'))).digest);
    expect((await run('show', at('b'))).profile).toMatchObject({profile_id: 'copy', tool_search: {deferred: ['grep', 'write']}});
    await run('restore', at('a'), '--revision', '1');
    expect((await run('show', at('a'))).profile).toMatchObject({revision: 3, tool_search: {deferred: ['grep']}});
    expect(JSON.stringify(await run('diff', at('a'), at('d')))).toContain('/tool_search/deferred');
  }, 30000);

  const profile = (change: Obj = {}) => ({...deferring('http://127.0.0.1:1', ['grep', 'find']), ...change});
  it('accepts an exact selection and derives its requirements', () => {
    expect(validateProfile(profile())).toMatchObject({schema: 'millforge-profile/v8'});
    expect(portableProfile(profile() as unknown as ProfileV8)).toMatchObject({schema: 'millforge-profile/v7', tools: ['read', 'grep', 'find'], runtime: {requires: ['agent', 'openai-completions']}});
    // Another Pi version cannot run an extension until it has offline checks for it.
    expect(hasChecks('tool-search')).toBe(false);
  });
  it.each([
    ['no extension', {capabilities: {extensions: [], packages: []}}], ['an unknown extension', {capabilities: {extensions: ['pi-tool-search/v2'], packages: []}}],
    ['a package', {capabilities: {extensions: ['pi-tool-search/v1'], packages: ['x']}}], ['no tool block', {tool_search: undefined}],
    ['an empty group', {tool_search: {deferred: []}}], ['a direct tool in the group', {tool_search: {deferred: ['read']}}],
    ['a tool Pi does not have', {tool_search: {deferred: ['lookup']}}], ['a repeated tool', {tool_search: {deferred: ['grep', 'grep']}}],
    ['an unknown option', {tool_search: {deferred: ['grep'], limit: 1}}], ['understated requirements', {runtime: {binding_version: 3, requires: ['agent', 'openai-completions']}}],
    ['generate mode', {mode: 'generate', tools: []}], ['an unknown field', {extra: 1}],
  ])('refuses %s', (_name, change) => {
    const value = Object.fromEntries(Object.entries(profile(change as Obj)).filter(([, item]) => item !== undefined));
    expect(() => validateProfile(value)).toThrow();
  });
  it('keeps extension fields out of older profiles', () => {
    expect(() => validateProfile({...profile(), schema: 'millforge-profile/v7'})).toThrow();
  });
  it('rejects altered records', async () => {
    const seen = await run([{tools: [['tool_search', search]]}, {tools: [['grep', {pattern: 'valve-17', path: 'parts.txt'}]]}, answer], ['grep', 'write']);
    const at = (kind: string, nth = 0) => seen.trace.findIndex(item => item.kind === kind && nth-- === 0);
    const altered = (change: (trace: Trace[]) => void) => { const trace = structuredClone(seen.trace); change(trace); return trace; };
    const prompt = hash(String(seen.capture.system_prompt));
    expect(() => reconcileExposure(seen.trace, seen.profile, prompt)).not.toThrow();
    for (const change of [
      (trace: Trace[]) => { (trace[at('provider_payload')]!.payload.declared_tools as string[]).push('grep'); },
      (trace: Trace[]) => { (trace[at('provider_payload', 1)]!.payload.declared_tools as string[]).pop(); },
      (trace: Trace[]) => { trace.splice(at('tools_exposed'), 1); },
      (trace: Trace[]) => { trace[at('tools_exposed')]!.payload.names = ['write']; },
      (trace: Trace[]) => { trace[at('tool_end')]!.payload.status = 'failed'; },
      (trace: Trace[]) => { trace[at('tool_start', 1)]!.payload.name = 'write'; },
      (trace: Trace[]) => { trace[at('provider_payload')]!.payload.system_prompt_sha256 = hash('another'); },
      (trace: Trace[]) => { trace[at('provider_payload', 2)]!.payload.system_prompt_sha256 = hash('another'); },
    ]) expect(() => reconcileExposure(altered(change), seen.profile, prompt)).toThrow();
    // A name outside the profile fails on its own record.
    const outside = altered(trace => { trace[at('tools_exposed')]!.payload.names = ['bash']; });
    await expect(writeTrace(seen.out, outside)).rejects.toMatchObject({message: 'a search exposed a tool outside the profile'});
    const request = validateRequest(JSON.parse(await fs.readFile(path.join(seen.out, 'request.json'), 'utf8')));
    for (const change of [{extensions: []}, {deferred_tools: []}, {tool_names: ['read']}, {schema: 'millforge-capture/v8'}]) {
      expect(() => validateCapture({...seen.capture, ...change}, seen.profile, request, request.profile_digest)).toThrow();
    }
  }, 30000);
});
