import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {describe, expect, it} from 'vitest';
import {inspectRun} from '../src/artifacts.js';
import type {Obj, Request} from '../src/contracts.js';
import {type Script, type Step, events, toolNames} from './support/features.js';
import {answers, ask, isReview, policy, read, report, review, reviewer, run} from './support/reviewer.js';

describe('the finite reviewer', () => {
  it('finds a known problem in a separate read-only run, at a recorded cost', async () => {
    const [seen, alone] = await Promise.all([run([ask(), ...review, report], {tools: ['read', 'write']}), run([report], {tools: ['read', 'write']}, {extensions: []})]);
    expect([seen.code, alone.code], seen.stderr + alone.stderr).toEqual([0, 0]);
    expect([seen.result!.output, alone.result!.output]).toEqual(['Not ready: retry_limit is 0.', 'Ready.']);
    expect([seen.bodies.length, alone.bodies.length]).toEqual([5, 1]);
    expect(seen.bodies.map(isReview)).toEqual([false, true, true, true, false]);
    expect(seen.bodies.map(body => toolNames(body).join())).toEqual(['read,write,review', 'read', 'read', 'read', 'read,write,review']);
    // The reviewer gets its instructions and the task, and nothing of the parent's conversation.
    expect(JSON.stringify(seen.bodies[1])).toContain('Check service.toml against rules.md.');
    expect(JSON.stringify(seen.bodies[1])).not.toMatch(/Use the fixture|Follow the fixture/);
    // The parent gets the answer, and not the files that the reviewer read.
    expect(JSON.stringify(seen.bodies[4])).not.toContain('name = \\"queue');
    expect(seen.result!.counts).toMatchObject({model_requests: 2, tool_calls: 1, usage: {input_tokens: 10, output_tokens: 6}});
    expect(seen.inspected!.reviews).toMatchObject([{review: 1, status: 'completed', code: null, model_requests: 3, tool_calls: 2, usage: {input_tokens: 15, output_tokens: 9}}]);
    expect(events(seen, 'review_start')).toMatchObject([{review: 1, reserved: {model_requests: 3, tool_calls: 3}, remaining: {model_requests: 7, tool_calls: 7}}]);
    const child = path.join(seen.out, 'reviews', '1'), request = JSON.parse(await fs.readFile(path.join(child, 'request.json'), 'utf8')) as Request;
    expect(request).toMatchObject({correlation: {parent_request_id: 'run', review: '1'}, context: []});
    expect(seen.inspected!.reviews).toMatchObject([{request_id: request.request_id}]);
    expect((await inspectRun(child)).result).toMatchObject({schema: 'millforge-result/v8', status: 'completed', closure: {worker: 'closed', tools: 'closed'}});
    expect((await fs.readdir(seen.out)).sort()).toEqual(['capture.json', 'profile', 'request.json', 'result.json', 'reviews', 'trace.jsonl']);
  }, 150000);

  it('works on the Anthropic route with a selected key and the observer', async () => {
    const seen = await run([ask(), ...review, report], {model: {auth: {kind: 'env', name: 'FIXTURE_KEY'}}, tool_observer: {repeated_failures: 2}},
      {api: 'anthropic-messages', extensions: [reviewer, 'millforge-tool-observer/v1'], env: {FIXTURE_KEY: 'fixture-secret-value'}});
    expect(seen.code, seen.stderr).toBe(0);
    expect(seen.result!.output).toBe('Not ready: retry_limit is 0.');
    expect(events(seen, 'tool_observation')).toMatchObject([{status: 'observed', failures: 0}]);
    for (const file of ['trace.jsonl', 'reviews/1/trace.jsonl', 'reviews/1/request.json']) expect(await fs.readFile(path.join(seen.out, file), 'utf8')).not.toContain('fixture-secret-value');
  }, 150000);

  it('keeps a credential in a task out of the review and its records', async () => {
    const seen = await run([ask('Check whether fixture-secret-value is right.'), {text: 'Checked.'}, {text: 'done'}], {model: {auth: {kind: 'env', name: 'FIXTURE_KEY'}}}, {env: {FIXTURE_KEY: 'fixture-secret-value'}});
    expect(seen.code, seen.stderr).toBe(0);
    expect(JSON.stringify(seen.bodies[1])).toContain('Check whether [redacted] is right.');
    for (const file of ['trace.jsonl', 'reviews/1/trace.jsonl', 'reviews/1/request.json', 'reviews/1/capture.json']) expect(await fs.readFile(path.join(seen.out, file), 'utf8'), file).not.toContain('fixture-secret-value');
  }, 150000);

  it('reserves requests and calls, charges what was used, and keeps one request for the answer', async () => {
    const quick: Step = {text: 'Looks right.'}, own = (change: Obj): Obj => ({reviewer: {...policy, ...change, limits: {...policy.limits, ...change.limits as Obj}}});
    const [requests, calls, count] = await Promise.all([
      // 1 + 1 used of 5, then 3 are left for a review of 2 or more requests and the answer.
      run([ask(), quick, ask(), {text: 'done'}], {limits: {model_requests: 5}}),
      run([ask(), read('rules.md'), quick, ask(), {text: 'done'}], {limits: {tool_calls: 5}}),
      run([ask(), quick, ask(), {text: 'done'}], own({reviews: 1})),
    ]);
    expect([requests.code, calls.code, count.code], requests.stderr + calls.stderr + count.stderr).toEqual([0, 0, 0]);
    expect(answers(requests)).toEqual([['completed', 'Looks right.'], ['failed', 'No review was started: it needs 3 model requests and one more for the answer. 2 are left.']]);
    expect(answers(calls)).toEqual([['completed', 'Looks right.'], ['failed', 'No review was started: it needs 3 tool calls. 2 are left.']]);
    expect(answers(count)).toEqual([['completed', 'Looks right.'], ['failed', 'No review was started: this run allows 1.']]);
    expect([requests, calls, count].map(seen => events(seen, 'review_start').length)).toEqual([1, 1, 1]);
    // The parent's own limit also counts the review: 1 + 3 of 4 requests leave none for a third request.
    const spent = await run([ask(), ...review, read('rules.md'), {text: 'too late'}], {limits: {model_requests: 5}});
    expect([spent.result!.status, spent.result!.diagnostic?.code, spent.bodies.length]).toEqual(['failed', 'LIMIT_EXHAUSTED', 5]);
  }, 150000);

  it('gives a failed review back as a failed call', async () => {
    const attempt = (script: Script, change: Obj = {}) => run([ask(), ...script, {text: 'done'}], change), small = {reviewer: {...policy, limits: {...policy.limits, result_bytes: 10}}};
    const seen = await Promise.all([
      attempt([{tools: [['review', {task: 'again'}]]}]), attempt([{tools: [['write', {path: 'a', content: 'b'}]]}], {tools: ['read', 'write']}),
      attempt([read('rules.md'), read('rules.md'), read('rules.md')]), attempt([{status: 500}]), attempt([{text: 'More than ten bytes.'}], small),
    ]);
    expect(seen.map(item => item.code), seen.map(item => item.stderr).join('')).toEqual([0, 0, 0, 0, 0]);
    const ended = (code: string) => `The review ended without an answer: ${code}.`;
    expect(seen.map(item => answers(item)[0])).toEqual([['failed', ended('INVALID_INPUT')], ['failed', ended('INVALID_INPUT')], ['failed', ended('LIMIT_EXHAUSTED')], ['failed', ended('INVALID_FINISH')],
      ['failed', 'The review\'s answer was refused because it has 20 bytes. The limit is 10.']]);
    expect(seen.map(item => (item.inspected!.reviews as Obj[])[0]!.model_requests)).toEqual([1, 1, 3, 1, 1]);
    await expect(fs.access(path.join(seen[1]!.workspace, 'a'))).rejects.toThrow();
  }, 150000);

  it('ends a slow review at its own deadline and goes on', async () => {
    const seen = await run([ask(), read('rules.md'), {hold: true}, {text: 'done'}], {limits: {elapsed_seconds: 120, model_timeout_seconds: 60, tool_timeout_seconds: 60}, reviewer: {...policy, limits: {...policy.limits, elapsed_seconds: 20}}});
    expect(seen.code, seen.stderr).toBe(0);
    // The model's own timeout ends at the same moment, so either can be the recorded cause.
    expect(answers(seen)).toEqual([['failed', expect.stringMatching(/^The review ended without an answer: (TIMEOUT|INVALID_FINISH)\.$/)]]);
    expect(seen.inspected!.reviews).toMatchObject([{model_requests: 2, tool_calls: 1, usage: null}]);
    expect(seen.result!.counts).toMatchObject({model_requests: 2, tool_calls: 1});
  }, 150000);
});
