import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {type Obj, type Request, type Result, MillforgeError, validateProfile} from '../src/contracts.js';
import {type ReviewReply, type SavedReview, checkAnswer} from '../src/contracts-review.js';
import type {ProfileV8} from '../src/contracts-v9.js';
import {OwnedReviews, Reviewer, reviewInputs} from '../src/reviews.js';
import {featureProfile, temporary} from './support/features.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, {recursive: true, force: true}); });
const policy = {instructions: 'You review configuration.', tools: ['read'], reviews: 2, limits: {model_requests: 3, tool_calls: 3, elapsed_seconds: 15, result_bytes: 2000}};
const reviewer = 'millforge-reviewer/v1';

describe('review ownership', () => {
  const profile = validateProfile(featureProfile('http://127.0.0.1:9', {reviewer: policy}, [reviewer], ['reviewer'])) as unknown as ProfileV8;
  const parent: Request = {schema: 'millforge-request/v1', request_id: 'parent', profile_id: 'features', profile_digest: '0'.repeat(64), expected_mode: 'agent', task: 't', context: [], workspace: '/tmp', limits: {}, correlation: {}};
  const owned = async (launch: (signal: AbortSignal) => Promise<Result>) => {
    const dir = await temporary(roots);
    return {dir, reviews: new OwnedReviews({dir, profile, limits: profile.limits, request: parent, run: async ({outputDir, signal}) => { await fs.mkdir(outputDir); return launch(signal); }})};
  };
  it('charges the reservation when a review saved nothing', async () => {
    const {dir, reviews} = await owned(async () => { throw new MillforgeError('AUTH_UNAVAILABLE', 'no key'); });
    expect(await reviews.start(1, 'task')).toEqual({status: 'lost', code: 'AUTH_UNAVAILABLE', output: null, result_sha256: null, charged: {model_requests: 3, tool_calls: 3}});
    expect([await fs.readdir(path.join(dir, 'reviews')), reviews.artifacts, reviews.uncertain]).toEqual([[], [], false]);
    const second = await owned(async () => { throw new MillforgeError('CLOSURE_UNCERTAIN', 'left'); });
    expect(await second.reviews.start(1, 'task')).toMatchObject({status: 'lost', code: 'CLOSURE_UNCERTAIN'});
    expect([await fs.readdir(path.join(second.dir, 'reviews')), second.reviews.uncertain, second.reviews.unrecorded]).toEqual([['1'], true, true]);
  });
  it('runs one review at a time, in order, and none after closing', async () => {
    const {reviews} = await owned(signal => new Promise((_, reject) => { const stop = () => reject(new MillforgeError('CANCELLED', 'stopped')); if (signal.aborted) stop(); else signal.addEventListener('abort', stop, {once: true}); }));
    await expect(reviews.start(2, 'task')).rejects.toThrow('not admitted');
    const first = reviews.start(1, 'task');
    await expect(reviews.start(2, 'task')).rejects.toThrow('not admitted');
    expect(reviews.running).toBe(true);
    await reviews.close();
    expect(await first).toMatchObject({status: 'lost', code: 'CANCELLED'});
    // The request for a review can arrive after the run was stopped.
    expect(await reviews.start(2, 'task')).toMatchObject({status: 'lost', code: 'CANCELLED'});
  });
  it('refuses an overlapping or oversized review before a launch', async () => {
    let finish!: (reply: ReviewReply) => void, tool!: {execute: (id: string, args: Obj) => Promise<unknown>};
    const launched: string[] = [], events: string[] = [], time = {left: 60000}, failures: string[] = [];
    const own = new Reviewer({profile, limits: profile.limits, request: parent, signal: new AbortController().signal, started: () => ({model_requests: 1, tool_calls: 1}), timeLeft: () => time.left, emit: kind => { events.push(kind); }, redact: value => String(value).replaceAll('secret-key', '[redacted]'), fail: error => { failures.push(error.code); },
      launcher: {start: (_review, task) => { launched.push(task); return new Promise(resolve => { finish = resolve; }); }, cancel: () => {}}});
    (own.factory as unknown as (pi: Obj) => void)({registerTool: (found: typeof tool) => { tool = found; }} as unknown as Obj);
    const first = tool.execute('a', {task: 'one'});
    await expect(tool.execute('b', {task: 'two'})).rejects.toThrow('another review is running');
    finish({status: 'completed', code: null, output: 'fine', result_sha256: '0'.repeat(64), charged: {model_requests: 1, tool_calls: 0}});
    expect(await first).toMatchObject({content: [{text: 'fine'}]});
    await expect(tool.execute('c', {task: 'é'.repeat(4001)})).rejects.toThrow('1 to 8000 bytes');
    time.left = 19999;
    await expect(tool.execute('d', {task: 'late'})).rejects.toThrow('too little time');
    time.left = 60000;
    const last = tool.execute('e', {task: 'three secret-key'});
    finish({status: 'lost', code: 'CLOSURE_UNCERTAIN', output: null, result_sha256: null, charged: {model_requests: 3, tool_calls: 3}});
    await expect(last).rejects.toThrow('CLOSURE_UNCERTAIN');
    expect([launched, events, failures, await own.close(), own.used]).toEqual([['one', 'three [redacted]'], ['review_start', 'review_end', 'review_start', 'review_end'], ['CLOSURE_UNCERTAIN'], false, {model_requests: 4, tool_calls: 3}]);
  });
  it('accepts only the answer that follows from the review', () => {
    const own = profile.reviewer!, saved = (change: Partial<SavedReview>): SavedReview => ({review: 1, profile_digest: '', task: '', status: 'completed', code: null, result_sha256: '', charged: {model_requests: 1, tool_calls: 0}, ...change});
    const completed = {status: 'completed', code: null}, stopped = {status: 'cancelled', code: 'CANCELLED'}, failed = (text: string) => ({answer: {status: 'failed', text}}), fine = {answer: {status: 'completed', text: 'fine'}};
    const lost = {status: 'lost' as const, code: 'CLOSURE_UNCERTAIN'}, slow = {status: 'timeout' as const, code: 'TIMEOUT'};
    expect(() => {
      checkAnswer(saved(fine), 'fine', own, completed); checkAnswer(saved({...slow, ...failed('The review ended without an answer: TIMEOUT.')}), null, own, completed);
      checkAnswer(saved(failed('stopped')), 'fine', own, stopped); checkAnswer(saved(lost), null, own, {status: 'failed', code: 'CLOSURE_UNCERTAIN'});
    }).not.toThrow();
    for (const [review, output, parent] of [[saved(fine), 'other', completed], [saved(fine), 'other', stopped], [saved(failed('fine')), 'fine', completed], [saved({}), 'fine', completed], [saved({...slow, ...fine}), null, completed],
      [saved({...slow, ...failed('No problem found.')}), null, completed], [saved(lost), null, stopped], [saved({answer: {status: 'completed', text: 'x'.repeat(2001)}}), 'x'.repeat(2001), completed]] as const) {
      expect(() => checkAnswer(review, output, own, parent), JSON.stringify(review).slice(0, 200)).toThrow();
    }
  });
  it('derives the same inputs from the saved profile', () => {
    const again = JSON.parse(JSON.stringify(profile)) as ProfileV8, inputs = reviewInputs(profile, profile.limits, parent, 1, 'task');
    expect(reviewInputs(again, profile.limits, parent, 1, 'task')).toEqual(inputs);
    expect(JSON.parse(inputs.raw.toString())).toMatchObject({schema: 'millforge-profile/v7', tools: ['read'], assets: [], capabilities: {extensions: [], packages: []}, limits: {model_requests: 3, tool_calls: 3, elapsed_seconds: 15, model_timeout_seconds: 10}});
  });
});

describe('a profile with a reviewer', () => {
  const create = (change: Obj = {}, extensions = [reviewer], capabilities = ['reviewer']) => validateProfile(featureProfile('http://127.0.0.1:9', {tools: ['read', 'bash'], reviewer: policy, ...change}, extensions, capabilities));
  const own = (change: Obj, limits: Obj = {}): Obj => ({reviewer: {...policy, ...change, limits: {...policy.limits, ...limits}}});
  it('accepts only a smaller, read-only role', () => {
    expect(() => create()).not.toThrow();
    for (const change of [own({tools: ['bash']}), own({tools: ['grep']}), own({tools: []}), own({instructions: ' '}), own({reviews: 0}), own({reviews: 5}), own({model: 'other'}),
      own({}, {model_requests: 7}), own({}, {tool_calls: 8}), own({}, {elapsed_seconds: 16}), own({}, {elapsed_seconds: 5}), own({}, {result_bytes: 65537})]) expect(() => create(change), JSON.stringify(change)).toThrow();
    expect(() => validateProfile(featureProfile('http://127.0.0.1:9', {}, [reviewer], ['reviewer']))).toThrow('reviewer must be present');
  });
  it('is refused with tool search, compaction and MCP', () => {
    for (const [id, extra] of [['pi-tool-search/v1', {tool_search: {deferred: ['grep']}}], ['pi-compaction/v1', {compaction: {reserve_tokens: 2000, keep_recent_tokens: 1000, summary_requests: 1}}],
      ['pi-mcp-stdio/v1', {mcp: {server: 'notes', tool: 'lookup', tool_sha256: '0'.repeat(64), result_bytes: 100}}]] as [string, Obj][]) {
      expect(() => create(extra, [reviewer, id], ['reviewer', id.slice(3, -3)])).toThrow('only be combined with the tool observer');
    }
  });
});
