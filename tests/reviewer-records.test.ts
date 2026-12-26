/** Stopped runs with a review, and changed records. */
import {execFileSync} from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {describe, expect, it} from 'vitest';
import {inspectRun} from '../src/artifacts.js';
import type {Result, Trace} from '../src/contracts.js';
import {reconcileReviews} from '../src/contracts-review.js';
import {hash} from '../src/profile.js';
import {type Step} from './support/features.js';
import {ask, report, review, run} from './support/reviewer.js';

describe('a stopped run with a review', () => {
  const members = (parent: number): number[] => { try { return execFileSync('pgrep', ['-P', String(parent)], {encoding: 'utf8'}).trim().split('\n').map(Number).sort((a, b) => a - b); } catch { return []; } };
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  /** Act once the reviewer waits for its model. The first worker is the parent's. */
  async function during(act: (cli: number, workers: number[]) => void, before: Step[] = [], wait = 0) {
    let workers: number[] = [], pid = 0;
    const seen = await run([ask(), ...before, () => { workers = members(pid); act(pid, workers); return {hold: true}; }], {}, {onStart: child => { pid = child.pid!; }});
    expect(workers).toHaveLength(2);
    if (wait) await expect.poll(() => workers.filter(alive), {timeout: wait}).toEqual([]);
    expect(workers.filter(alive)).toEqual([]);
    return seen;
  }
  it('cancels and joins the review before the run closes', async () => {
    const seen = await during(cli => process.kill(cli, 'SIGINT'));
    expect([seen.code, seen.result!.status, seen.result!.diagnostic?.code]).toEqual([130, 'cancelled', 'CANCELLED']);
    expect(seen.result!.closure).toMatchObject({worker: 'closed', tools: 'closed', writers: 'closed'});
    expect(seen.inspected!.reviews).toMatchObject([{status: 'cancelled', code: 'CANCELLED', model_requests: 1}]);
    const kinds = seen.trace.map(item => item.kind);
    expect(kinds.indexOf('review_end')).toBeLessThan(kinds.indexOf('terminal'));
  }, 150000);
  it('ends the review when the parent\'s worker is lost', async () => {
    const seen = await during((_cli, workers) => process.kill(workers[0]!, 'SIGKILL'));
    expect([seen.code, seen.result]).toEqual([2, undefined]);
    expect(seen.stderr).toContain('CLOSURE_UNCERTAIN');
  }, 150000);
  it('leaves no worker behind when the CLI itself is killed', async () => {
    const seen = await during(cli => process.kill(cli, 'SIGKILL'), [], 15000);
    expect([seen.code, seen.result]).toEqual([null, undefined]);
  }, 150000);
  it('keeps what a crashed review left, and reports the crash', async () => {
    const crash = (_cli: number, workers: number[]) => process.kill(workers[1]!, 'SIGKILL');
    const [first, second] = await Promise.all([during(crash), during(crash, [{text: 'Fine.'}, ask()])]);
    for (const [seen, left] of [[first, ['1']], [second, ['1', '2']]] as const) {
      expect([seen.code, seen.result, await fs.readdir(path.join(seen.out, 'reviews'))]).toEqual([2, undefined, left]);
      expect(seen.stderr).toContain('CLOSURE_UNCERTAIN');
    }
  }, 150000);
  it('can be cancelled while a review starts', async () => {
    let pid = 0, workers: number[] = [];
    const seen = await run([ask(), {hold: true}], {}, {onStart: child => {
      pid = child.pid!;
      const timer = setInterval(() => { workers = members(pid); if (workers.length > 1) { clearInterval(timer); process.kill(pid, 'SIGINT'); } }, 25);
      child.once('close', () => clearInterval(timer));
    }});
    expect([seen.code, seen.result?.status], seen.stderr).toEqual([130, 'cancelled']);
    expect(seen.inspected!.reviews).toMatchObject([{code: 'CANCELLED'}]);
    expect(workers.filter(alive)).toEqual([]);
  }, 150000);
});

describe('saved reviews', () => {
  it('are checked with the run', async () => {
    const seen = await run([ask(), ...review, report]), at = (kind: string) => seen.trace.findIndex(item => item.kind === kind);
    expect(seen.code, seen.stderr).toBe(0);
    const reviewerOf = seen.profile.reviewer!, limits = seen.profile.limits;
    expect(() => reconcileReviews(seen.trace, reviewerOf, limits)).not.toThrow();
    for (const change of [
      (trace: Trace[]) => { trace.splice(at('review_end'), 1); }, (trace: Trace[]) => { trace.splice(at('review_start'), 1); },
      (trace: Trace[]) => { trace[at('review_start')]!.payload.remaining = {model_requests: 8, tool_calls: 7}; }, (trace: Trace[]) => { trace[at('review_start')]!.payload.review = 2; },
      (trace: Trace[]) => { trace.push(trace[at('review_end')]!); }, (trace: Trace[]) => { trace.push(...Array.from({length: 4}, () => trace[at('model_start')]!)); },
    ]) { const trace = structuredClone(seen.trace); change(trace); expect(() => reconcileReviews(trace, reviewerOf, limits)).toThrow(); }
    const json = async <T>(file: string): Promise<T> => JSON.parse(await fs.readFile(file, 'utf8')) as T, record = (value: unknown): string => JSON.stringify(value) + '\n';
    /** Make the hashes, sizes and list of files right again, so that only the content is wrong. */
    const seal = async (dir: string): Promise<void> => {
      const result = await json<Result>(path.join(dir, 'result.json')), names = (await fs.readdir(dir, {recursive: true, withFileTypes: true})).filter(item => item.isFile()).map(item => path.relative(dir, path.join(item.parentPath, item.name))).filter(name => name !== 'result.json').sort();
      result.artifacts = await Promise.all(names.map(async name => { const data = await fs.readFile(path.join(dir, name)); return {path: name, size: data.length, sha256: hash(data), media_type: name.endsWith('.json') ? 'application/json' : name.endsWith('.jsonl') ? 'application/x-ndjson' : 'text/plain'}; }));
      result.counts.trace_bytes = (await fs.stat(path.join(dir, 'trace.jsonl'))).size;
      await fs.writeFile(path.join(dir, 'result.json'), record(result));
    };
    const replace = (file: string, from: string | RegExp, to: string) => async (dir: string): Promise<void> => {
      const target = path.join(dir, file), text = await fs.readFile(target, 'utf8'), changed = text.replace(from, to);
      expect(changed, file).not.toBe(text);
      await fs.writeFile(target, changed);
    };
    /** Change the review itself, and let the parent's trace name the changed result. */
    const inReview = (file: string, from: string, to: string) => async (dir: string): Promise<void> => {
      const child = path.join(dir, 'reviews/1'), before = hash(await fs.readFile(path.join(child, 'result.json')));
      await replace(file, from, to)(child); await seal(child);
      await replace('trace.jsonl', before, hash(await fs.readFile(path.join(child, 'result.json'))))(dir);
    };
    const cases: [string, string, (dir: string) => Promise<unknown>][] = [
      ['nothing', '', async () => {}],
      ['the answer', 'another answer than the review gave', replace('trace.jsonl', /("kind":"tool_end".*)at least 1/, '$1at least 0')],
      ['the charge', 'ended in another way', replace('trace.jsonl', '"charged":{"model_requests":3', '"charged":{"model_requests":2')],
      ['the profile', 'ran with another profile', replace('trace.jsonl', /("kind":"review_start".*"profile_digest":")[a-f0-9]{8}/, '$100000000')],
      ['the result', 'differs from the trace', replace('trace.jsonl', /("result_sha256":")[a-f0-9]{8}/, '$100000000')],
      ['the task', 'ran with another request', inReview('request.json', 'Check service.toml', 'Check servers.toml')],
      ['the parent', 'ran with another request', inReview('request.json', '"parent_request_id":"run"', '"parent_request_id":"other"')],
      ['another review', 'saved reviews differ', dir => fs.cp(path.join(dir, 'reviews/1'), path.join(dir, 'reviews/2'), {recursive: true})],
      ['a missing review', 'saved reviews differ', dir => fs.rm(path.join(dir, 'reviews'), {recursive: true})],
    ];
    await Promise.all(cases.map(async ([name, message, change], index) => {
      const copy = path.join(seen.root, `copy-${index}`);
      await fs.cp(seen.out, copy, {recursive: true});
      await change(copy); await seal(copy);
      if (name === 'nothing') await expect(inspectRun(copy), name).resolves.toBeTruthy(); else await expect(inspectRun(copy), name).rejects.toThrow(message);
    }));
  }, 150000);
});
