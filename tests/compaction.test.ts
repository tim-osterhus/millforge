import * as fs from 'node:fs/promises';
import type {ChildProcess} from 'node:child_process';
import type {TranscriptContext} from '@earendil-works/pi-ai';
import type {ToolDefinition} from '@earendil-works/pi-coding-agent';
import {afterEach, describe, expect, it} from 'vitest';
import {type Obj, type Trace, validateProfile} from '../src/contracts.js';
import {createCompactionGuard} from '../src/compaction.js';
import {type ProfileV8, reconcileCompactions} from '../src/contracts-v9.js';
import {type Api, type Body, type Run, type Script, type Step, command, events, featureProfile, invoke, peer, temporary, toolNames} from './support/features.js';
import {type Call, converse} from './support/sdk.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, {recursive: true, force: true}); });

const WINDOW = 8000, task = 'Read every file in order, then name the bin of valve-17.';
const files: Record<string, string> = {'fact.txt': 'valve-17 bin=C4\n', ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map(n => [`log-${n}.txt`, `log ${n} ` + 'ordinary line. '.repeat(400)]))};
const reads: [string, Obj][] = Object.keys(files).map(path => ['read', {path}]);
const tokens = (body: Body) => Math.ceil(JSON.stringify(body).length / 4);
const isSummary = (body: Body) => /<conversation>|# Conversation/.test(JSON.stringify(body.messages.at(-1)));
/**
 * A model with a real context limit. It reads the files in order, answers only from what a request contains,
 * and refuses requests that are too long.
 */
function model(options: {window?: number; summary?: (body: Body, nth: number) => Step} = {}): Script {
  let next = 0, summaries = 0;
  return Array.from({length: 32}, () => (body: Body): Step => {
    const usage = {input: tokens(body), output: 20}, seen = JSON.stringify(body.messages);
    if (tokens(body) > (options.window ?? WINDOW)) return {status: 400};
    if (isSummary(body)) return {usage, ...(options.summary?.(body, summaries++) ?? {text: `Goal: name the bin. ${/valve-17 bin=C4/.exec(seen)?.[0] ?? ''}`})};
    if (next < reads.length) return {usage, tools: [reads[next++]!]};
    return {usage, text: seen.includes('valve-17 bin=C4') ? 'C4' : 'unknown'};
  });
}
const policy = {reserve_tokens: 3000, keep_recent_tokens: 1000, summary_requests: 6};
interface Options {script?: Script; policy?: Obj | null; window?: number; capacity?: number; limits?: Obj; api?: Api; extensions?: string[]; change?: Obj; onStart?: (child: ChildProcess, bodies: Body[]) => void}
async function run({script = model(), policy: selected = policy, window = WINDOW, capacity = window, limits = {}, api = 'openai-completions', extensions = [], change = {}, onStart}: Options = {}) {
  const scripted = await peer(api, script);
  try {
    const all = [...(selected ? ['pi-compaction/v1'] : []), ...extensions].sort(), overrides = {name: 'fixture-model', input: ['text'], cost: null, reasoning: false, thinkingLevelMap: {}, contextWindow: capacity, maxTokens: 1024};
    const profile = featureProfile(scripted.origin, {model: {context_tokens: window, metadata: {source: 'operator', overrides}}, limits: {model_requests: 24, tool_calls: 16, ...limits}, ...(selected ? {compaction: selected} : {}), ...change},
      all, all.map(id => id.replace(/^(pi|millforge)-|\/v1$/g, '')), api);
    const seen = await invoke({profile, files, task, root: await temporary(roots), ...(onStart ? {onStart: child => onStart(child, scripted.bodies)} : {})});
    return {...seen, bodies: scripted.bodies, profile: profile as unknown as ProfileV8, disconnected: scripted.disconnected()};
  } finally { await scripted.close(); }
}
const reasons = (seen: Run) => events(seen, 'compaction_skipped').map(item => item.reason);
const statuses = (seen: Run) => events(seen, 'compaction_end').map(item => item.status);

describe('native compaction in finite runs', () => {
  it.each(['openai-completions', 'anthropic-messages'] as const)('finishes a task that is too long without it, and keeps an early fact: %s', async api => {
    const [seen, short, roomy] = await Promise.all([run({api}), run({api, policy: null}), run({api, policy: null, window: 100000, script: model({window: 100000})})]);
    expect(seen.code, seen.stderr + JSON.stringify(seen.result?.diagnostic)).toBe(0);
    expect([seen.result!.output, roomy.result!.output]).toEqual(['C4', 'C4']);
    expect(short.result).toMatchObject({status: 'failed', diagnostic: {code: 'INVALID_FINISH'}});
    const summaries = seen.bodies.filter(isSummary), starts = events(seen, 'compaction_start');
    expect(summaries.length).toBeGreaterThan(0);
    expect(statuses(seen)).toEqual(starts.map(() => 'completed'));
    expect(starts.reduce((sum, item) => sum + Number(item.requests), 0)).toBe(summaries.length);
    expect(seen.result!.counts).toMatchObject({model_requests: roomy.bodies.length + summaries.length, tool_calls: reads.length});
    expect(summaries.flatMap(toolNames)).toEqual([]);
    // Every other request has the task word for word, valid call/result pairs and the unchanged system prompt.
    const system = (body: Body) => JSON.stringify(body.system ?? body.messages[0]);
    for (const body of seen.bodies.filter(item => !isSummary(item))) {
      expect(JSON.stringify(body.messages).split(task).length - 1).toBe(1);
      expect(system(body)).toBe(system(seen.bodies[0]!));
      const calls = [...JSON.stringify(body.messages).matchAll(/"(?:tool_call_id|tool_use_id)":"([^"]+)"/g)].map(match => match[1]), made = [...JSON.stringify(body.messages).matchAll(/"id":"([^"]+)"/g)].map(match => match[1]);
      expect(calls).toEqual(made);
    }
    if (process.env.MILLFORGE_MEASURE) console.log('MEASURED', api, JSON.stringify({compacted: seen.bodies.map(tokens), uncompressed: roomy.bodies.map(tokens), starts}));
  }, 60000);

  it('uses the window of the profile when the model could take more', async () => {
    const [seen, equal] = await Promise.all([run({capacity: 100000}), run()]);
    expect([seen.code, seen.result!.output], JSON.stringify(seen.result?.diagnostic)).toEqual([0, 'C4']);
    // Sizes can differ by a token, because the workspace paths differ.
    const starts = events(seen, 'compaction_start').map(item => Number(item.tokens_before));
    expect(starts).toHaveLength(events(equal, 'compaction_start').length);
    expect(Math.min(...starts)).toBeGreaterThan(WINDOW - policy.reserve_tokens);
  }, 30000);

  it('does nothing below the threshold', async () => {
    const seen = await run({window: 100000, script: model({window: 100000})});
    expect(seen.result!.output).toBe('C4');
    expect(seen.trace.filter(item => item.kind.startsWith('compaction'))).toEqual([]);
    expect(seen.bodies.some(isSummary)).toBe(false);
  }, 30000);

  it('keeps the last request for an answer instead of a summary', async () => {
    const first = events(await run(), 'compaction_start')[0]!, limit = 24 - Number(first.remaining) + 1;
    const tight = await run({limits: {model_requests: limit}});
    expect(events(tight, 'compaction_skipped')[0]).toEqual({trigger: 'threshold', reason: 'FINAL_RESERVE', requests: 1, remaining: 1});
    expect(tight.bodies).toHaveLength(limit);
    expect(tight.bodies.some(isSummary)).toBe(false);
  }, 60000);

  it('stops summarizing at its own limit and records why', async () => {
    const seen = await run({policy: {...policy, summary_requests: 1}});
    expect(reasons(seen)).toContain('SUMMARY_LIMIT');
    expect(seen.bodies.filter(isSummary).length).toBeLessThanOrEqual(1);
  }, 30000);

  it('does not summarize after the final answer', async () => {
    const seen = await run({script: [{tools: [reads[1]!]}, {tools: [reads[2]!]}, {text: 'C4', usage: {input: WINDOW - 100, output: 20}}]});
    expect(seen.result).toMatchObject({status: 'completed', output: 'C4', counts: {model_requests: 3}});
    expect(reasons(seen)).toEqual(['FINISHED']);
  }, 30000);

  it.each([
    ['a provider error', {status: 500}, 'INVALID_FINISH'],
    ['a truncated summary', {text: 'Goal', length: true}, 'INVALID_FINISH'],
    ['an empty summary', {text: ' '}, 'INVALID_FINISH'],
  ])('ends the run on %s, without a retry', async (_name, step, code) => {
    const seen = await run({script: model({summary: () => step as Step})});
    expect(seen.result).toMatchObject({status: 'failed', diagnostic: {code}, closure: {worker: 'closed'}});
    expect(seen.bodies.filter(isSummary)).toHaveLength(1);
    expect(isSummary(seen.bodies.at(-1)!)).toBe(true);
    expect(statuses(seen)).toEqual(['failed']);
  }, 30000);

  it('runs no tool for a summary, and can summarize again later', async () => {
    const seen = await run({script: model({summary: (body, nth) => nth ? {text: `Goal: name the bin. ${/valve-17 bin=C4/.exec(JSON.stringify(body))?.[0] ?? ''}`} : {tools: [['write', {path: 'effect.txt', content: 'x'}]]}})});
    expect([seen.code, seen.result!.output, seen.result!.counts.tool_calls], JSON.stringify(seen.result?.diagnostic)).toEqual([0, 'C4', reads.length]);
    expect(statuses(seen).slice(0, 2)).toEqual(['failed', 'completed']);
    expect(await fs.readdir(seen.workspace)).not.toContain('effect.txt');
  }, 30000);

  it('ends the run when a summary takes too long', async () => {
    const seen = await run({script: model({summary: () => ({hold: true})}), limits: {model_timeout_seconds: 1}});
    expect(seen.result).toMatchObject({status: 'failed', closure: {worker: 'closed'}});
    expect(isSummary(seen.bodies.at(-1)!)).toBe(true);
    expect([statuses(seen), seen.bodies.filter(isSummary).length]).toEqual([['failed'], 1]);
  }, 30000);

  it('ends an interrupted summary as cancelled and keeps the saved inputs', async () => {
    const seen = await run({script: model({summary: () => ({hold: true})}), onStart: (child, bodies) => { const timer = setInterval(() => { if (bodies.some(isSummary)) { clearInterval(timer); setTimeout(() => child.kill('SIGINT'), 200); } }, 20); }});
    expect(seen.result).toMatchObject({status: 'cancelled', closure: {worker: 'closed', tools: 'closed'}});
    expect(statuses(seen)).toEqual(['failed']);
    expect(seen.disconnected).toBeGreaterThan(0);
    expect(JSON.parse(await fs.readFile(`${seen.out}/request.json`, 'utf8'))).toMatchObject({task});
  }, 30000);

  it('does not recover from a length stop or an overflow, as without compaction', async () => {
    for (const step of [{text: 'cut', length: true}, {status: 400}] as Step[]) {
      const [seen, plain] = await Promise.all([run({script: [step, {text: 'late'}]}), run({script: [step, {text: 'late'}], policy: null})]);
      expect(seen.result!.diagnostic).toEqual(plain.result!.diagnostic);
      expect([seen.bodies.length, plain.bodies.length]).toEqual([1, 1]);
      expect(events(seen, 'compaction_start')).toEqual([]);
    }
  }, 60000);

  it('keeps found tools declared after a compaction', async () => {
    const script = model(), search: Step = {tools: [['tool_search', {query: 'regex pattern'}]]};
    const seen = await run({script: [search, ...script], extensions: ['pi-tool-search/v1'], change: {tool_search: {deferred: ['grep']}}});
    expect(seen.code, seen.stderr + JSON.stringify(seen.result?.diagnostic)).toBe(0);
    expect(statuses(seen).length).toBeGreaterThan(0);
    expect(toolNames(seen.bodies.at(-1)!).sort()).toEqual(['grep', 'read', 'tool_search']);
  }, 30000);

  it('rejects altered records', async () => {
    const seen = await run(), at = (kind: string) => seen.trace.findIndex(item => item.kind === kind);
    expect(() => reconcileCompactions(seen.trace, seen.profile, 24)).not.toThrow();
    for (const change of [
      (trace: Trace[]) => { trace.splice(at('compaction_end'), 1); },
      (trace: Trace[]) => { trace.splice(at('compaction_start'), 1); },
      (trace: Trace[]) => { trace[at('compaction_start')]!.payload.remaining = 1; },
      (trace: Trace[]) => { const {payload} = trace[at('compaction_start')]!; payload.requests = payload.requests === 1 ? 2 : 1; },
      ...['TRIGGER', 'FINISHED', 'SUMMARY_LIMIT', 'FINAL_RESERVE'].map(reason => (trace: Trace[]) => {
        const {requests, remaining} = trace[at('compaction_start')]!.payload; trace.splice(at('compaction_start'), 0, {...trace[at('compaction_start')]!, kind: 'compaction_skipped', payload: {trigger: 'threshold', reason, requests, remaining} as Obj});
      }),
    ]) { const trace = structuredClone(seen.trace); change(trace); expect(() => reconcileCompactions(trace, seen.profile, 24)).toThrow(); }
    expect(() => reconcileCompactions(seen.trace, seen.profile, 8)).toThrow();
    expect((await command(['inspect', '--run', seen.out])).code).toBe(0);
  }, 30000);

  it.each([
    ['no window', {model: {context_tokens: null}}], ['no room', {compaction: {...policy, reserve_tokens: 99500}}],
    ['no summary', {compaction: {...policy, summary_requests: 0}}], ['an unknown option', {compaction: {...policy, retries: 1}}],
  ])('refuses a policy with %s', (_name, change) => {
    expect(() => validateProfile(featureProfile('http://127.0.0.1:1', {compaction: policy, ...change}, ['pi-compaction/v1'], ['compaction']))).toThrow();
  });
});

/** A finite run has one user turn, so Pi never splits its history there. Two prompts reach that case. */
describe('a split turn that needs two summaries', () => {
  async function split(remaining: number) {
    const root = await temporary(roots), records: [string, Obj][] = [], failures: unknown[] = [], log = 'ordinary line. '.repeat(400);
    const guard = createCompactionGuard({policy, task: 'first', remaining: () => remaining, emit: (kind, payload) => { records.push([kind, payload]); }, fail: error => { failures.push(error); }});
    const tool = {name: 'log', label: 'log', description: 'Return a log.', parameters: {type: 'object', properties: {}}, execute: async () => ({content: [{type: 'text', text: log}], details: {}})} as unknown as ToolDefinition;
    let summaries = 0, calls = 0;
    const reply = (context: TranscriptContext): string | Call[] => {
      const last = context.messages.at(-1)!, text = JSON.stringify(last.content);
      if (/<conversation>|# Conversation/.test(text)) { summaries++; guard.text('summary'); return 'summary'; }
      if (context.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes('second')) && calls < 5) { calls++; return [['log', {}]]; }
      return 'done';
    };
    const seen = await converse(root, Array.from({length: 20}, () => reply), {tools: ['log'], customTools: [tool], extensions: [guard.factory], prompts: ['first', 'second'],
      contextWindow: WINDOW, compaction: {enabled: true, reserveTokens: policy.reserve_tokens, keepRecentTokens: policy.keep_recent_tokens}});
    return {seen, records, failures, summaries, active: guard.active()};
  }
  it('charges both before the first one is sent', async () => {
    const {records, failures, summaries, active, seen} = await split(3);
    expect(records[0]).toMatchObject(['compaction_start', {requests: 2, remaining: 3, split_turn: true}]);
    expect(records[1]).toMatchObject(['compaction_end', {status: 'completed'}]);
    expect(summaries).toBe(records.filter(([kind]) => kind === 'compaction_start').reduce((sum, [, item]) => sum + Number(item.requests), 0));
    expect({failures, active, text: seen.text}).toEqual({failures: [], active: false, text: 'done'});
  }, 20000);
  it('sends neither if the second would use the last request', async () => {
    const {records, summaries, seen} = await split(2);
    expect(records[0]).toEqual(['compaction_skipped', {trigger: 'threshold', reason: 'FINAL_RESERVE', requests: 2, remaining: 2}]);
    expect({summaries, text: seen.text}).toEqual({summaries: 0, text: 'done'});
  }, 20000);
  it.each(['overflow', 'manual'])('cancels a compaction that Pi wants for another reason: %s', reason => {
    const records: unknown[] = [], handlers = new Map<string, (event: unknown) => unknown>();
    const guard = createCompactionGuard({policy, task: 'first', remaining: () => 9, emit: (...record) => { records.push(record); }, fail: () => {}});
    void guard.factory({on: (name: string, handler: (event: unknown) => unknown) => { handlers.set(name, handler); }} as unknown as Parameters<typeof guard.factory>[0]);
    expect(handlers.get('session_before_compact')!({reason, branchEntries: [], preparation: {isSplitTurn: false, messagesToSummarize: [{}], turnPrefixMessages: [], tokensBefore: 1}})).toEqual({cancel: true});
    expect([records, guard.active()]).toEqual([[['compaction_skipped', {trigger: reason, reason: 'TRIGGER', requests: 1, remaining: 9}]], false]);
  });
  it('cancels the compaction and stops the run when its record cannot be written', async () => {
    const failures: unknown[] = [], handlers = new Map<string, (event: unknown) => unknown>();
    const guard = createCompactionGuard({policy, task: 'first', remaining: () => 9, emit: () => { throw new Error('trace is full'); }, fail: error => { failures.push(error); }});
    void guard.factory({on: (name: string, handler: (event: unknown) => unknown) => { handlers.set(name, handler); }} as unknown as Parameters<typeof guard.factory>[0]);
    const event = {reason: 'threshold', branchEntries: [], preparation: {isSplitTurn: false, messagesToSummarize: [{}], turnPrefixMessages: [], tokensBefore: 1}};
    expect(handlers.get('session_before_compact')!(event)).toEqual({cancel: true});
    expect(failures).toHaveLength(1);
  });
});
