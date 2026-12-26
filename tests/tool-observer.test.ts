import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import * as path from 'node:path';
import type {ToolDefinition} from '@earendil-works/pi-coding-agent';
import {afterEach, describe, expect, it} from 'vitest';
import {type Obj, type Trace, validateProfile} from '../src/contracts.js';
import {type ProfileV8, nextFailure, reconcileObservations} from '../src/contracts-v9.js';
import {createToolObserver, type ObserverOptions} from '../src/tool-observer.js';
import {type Script, command, events, featureProfile, invoke, peer, temporary} from './support/features.js';
import {type Turn, converse} from './support/sdk.js';
// @ts-expect-error The fixture is plain JavaScript, so that Node can also run it as a server.
import {lookupTool} from './fixtures/lookup/lookup.mjs';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, {recursive: true, force: true}); });
type Calls = {tools: [string, Obj][]};
const missing: Calls = {tools: [['read', {path: 'missing.txt'}]]}, invalid: Calls = {tools: [['read', {}]]}, good: Calls = {tools: [['read', {path: 'a.txt'}]]};
async function run(script: Script, extensions: string[], change: Obj = {}) {
  const scripted = await peer('openai-completions', script);
  try {
    const capabilities = extensions.map(id => id.replace(/^(pi|millforge)-|\/v1$/g, ''));
    const profile = featureProfile(scripted.origin, change, extensions, capabilities);
    return {...await invoke({profile, files: {'a.txt': 'text\n'}, root: await temporary(roots)}), bodies: scripted.bodies, profile: profile as unknown as ProfileV8};
  } finally { await scripted.close(); }
}
const observing = {tool_observer: {repeated_failures: 2}}, observer = ['millforge-tool-observer/v1'];

describe('the post-tool observer in finite runs', () => {
  it('flags repeated failures without changing a result or a request', async () => {
    const script = [missing, missing, invalid, good, missing, {text: 'done'}];
    const [seen, plain] = await Promise.all([run(script, observer, observing), run(script, [])]);
    expect([seen.code, plain.code], seen.stderr + plain.stderr).toEqual([0, 0]);
    expect(events(seen, 'tool_observation').map(({failures, flagged}) => [failures, flagged])).toEqual([[1, false], [2, true], [1, false], [0, false], [1, false]]);
    const kinds = seen.trace.map(item => item.kind);
    for (const [index, kind] of kinds.entries()) if (kind === 'tool_end') expect(kinds[index + 1]).toBe('tool_observation');
    // Paths differ between the two workspaces. Everything else that the model received is the same.
    const sent = (value: typeof seen) => JSON.stringify(value.bodies).replaceAll(value.root, '');
    expect(sent(seen)).toBe(sent(plain));
    expect(seen.result!.counts).toMatchObject({model_requests: 6, tool_calls: 5});
    const inspected = JSON.parse((await command(['inspect', '--run', seen.out])).stdout) as Obj;
    expect(inspected.advisories).toEqual({repeated_failures: [{call_id: 'call-1-0', name: 'read', failures: 2}], observer_failures: 0});
    expect(seen.capture.extensions).toMatchObject([{id: 'millforge-tool-observer/v1', factory: 'createToolObserver', tools: [], handlers: ['tool_execution_end']}]);

    expect(() => reconcileObservations(seen.trace, seen.profile)).not.toThrow();
    const at = (kind: string, nth = 0) => seen.trace.findIndex(item => item.kind === kind && nth-- === 0);
    for (const change of [
      (trace: Trace[]) => { trace.splice(at('tool_observation'), 1); },
      (trace: Trace[]) => { trace[at('tool_observation', 1)]!.payload.failures = 1; },
      (trace: Trace[]) => { trace[at('tool_end', 1)]!.payload.text = 'another failure'; },
      (trace: Trace[]) => { trace[at('tool_observation')]!.payload.call_id = 'call-9-0'; },
    ]) { const trace = structuredClone(seen.trace); change(trace); expect(() => reconcileObservations(trace, seen.profile)).toThrow(); }
  }, 30000);

  it('sees blocked calls when tool search is also selected', async () => {
    const early: Calls = {tools: [['grep', {pattern: 'x'}]]};
    const seen = await run([early, early, {tools: [['tool_search', {query: 'regex pattern'}]]}, {text: 'done'}], [...observer, 'pi-tool-search/v1'], {...observing, tool_search: {deferred: ['grep']}});
    expect(seen.code, seen.stderr).toBe(0);
    expect(events(seen, 'tool_observation').map(({failures, flagged}) => [failures, flagged])).toEqual([[1, false], [2, true], [0, false]]);
    expect(seen.trace.map(item => item.kind).filter(kind => kind.startsWith('tool'))).toEqual(['tool_start', 'tool_end', 'tool_observation', 'tool_start', 'tool_end', 'tool_observation', 'tool_start', 'tool_end', 'tools_exposed', 'tool_observation']);
  }, 30000);

  it('records a stopped call as cancelled and keeps the real stop cause', async () => {
    const seen = await run([{tools: [['bash', {command: 'sleep 20'}]]}, {text: 'done'}], observer, {...observing, tools: ['bash'], limits: {tool_timeout_seconds: 1}});
    expect(seen.result).toMatchObject({status: 'timeout', diagnostic: {code: 'TIMEOUT'}, closure: {tools: 'closed'}, counts: {model_requests: 1}});
    expect(events(seen, 'tool_observation')).toEqual([{call_id: 'call-0-0', status: 'failed', failures: null, flagged: false, code: 'CANCELLED'}]);
  }, 30000);

  it.each([1, 17, 2.5, '3'])('refuses a threshold of %s', threshold => {
    expect(() => validateProfile(featureProfile('http://127.0.0.1:1', {tool_observer: {repeated_failures: threshold}}, observer, ['tool-observer']))).toThrow();
  });
});

describe('a failing observer', () => {
  const calls: Turn[] = [[['lookup_part', {part: 'none'}]], [['lookup_part', {part: 'valve-17'}]], 'done'];
  async function observe(options: Partial<ObserverOptions>) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'millforge-observer-'))); roots.push(root);
    const tool = createToolObserver({threshold: 2, signal: new AbortController().signal, redact: text => text, ...options});
    const seen = await converse(root, calls, {tools: ['lookup_part'], customTools: [lookupTool() as ToolDefinition], extensions: [tool.factory]});
    return {...seen, observations: ['call-0-0', 'call-1-0', 'call-9-9'].map(tool.take)};
  }
  it.each([
    ['throws', {step: () => { throw new Error('broken'); }}, 'ERROR'],
    ['never finishes', {step: () => new Promise<undefined>(() => {}), timeoutMs: 50}, 'TIMEOUT'],
    ['is cancelled', {step: () => new Promise<undefined>(() => {}), signal: AbortSignal.timeout(400), timeoutMs: 5000}, 'CANCELLED'],
  ])('leaves the conversation unchanged when it %s', async (_name, options, code) => {
    const [seen, plain] = [await observe(options), await observe({})];
    expect({text: seen.text, results: seen.results, declared: seen.declared, requests: seen.requests}).toEqual({text: plain.text, results: plain.results, declared: plain.declared, requests: plain.requests});
    expect(seen.observations.slice(0, 2)).toEqual([0, 1].map(() => ({status: 'failed', failures: null, flagged: false, code})));
    expect(plain.observations.map(item => [item.status, item.failures])).toEqual([['observed', 1], ['observed', 0], ['failed', null]]);
  }, 20000);
  it('compares a bounded part of each result', () => {
    const long = 'x'.repeat(4096), first = nextFailure(undefined, 'read', true, long + 'a')!;
    expect(first.key.length).toBeLessThan(4200);
    expect(nextFailure(first, 'read', true, long + 'b')).toMatchObject({count: 2});
    expect(nextFailure(first, 'grep', true, long + 'a')).toMatchObject({count: 1});
  });
});
