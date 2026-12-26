/** Runs with a scripted reviewer that compares two files. */
import {afterEach} from 'vitest';
import * as fs from 'node:fs/promises';
import type {Obj} from '../../src/contracts.js';
import type {ProfileV8} from '../../src/contracts-v9.js';
import {type Api, type Body, type Launch, type Script, type Step, command, events, featureProfile, invoke, lastText, peer, temporary} from './features.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, {recursive: true, force: true}); });

export const policy = {instructions: 'You review configuration. Name each wrong value.', tools: ['read'], reviews: 2, limits: {model_requests: 3, tool_calls: 3, elapsed_seconds: 40, result_bytes: 2000}};
/** Time for three processes to start one after another on a busy host. */
const patient = {elapsed_seconds: 150, model_timeout_seconds: 60, tool_timeout_seconds: 60};
export const files = {'service.toml': 'name = "queue"\nretry_limit = 0\n', 'rules.md': 'retry_limit must be at least 1.\n'};
export const reviewer = 'millforge-reviewer/v1', ask = (task = 'Check service.toml against rules.md.'): Step => ({tools: [['review', {task}]]});
export const read = (file: string): Step => ({tools: [['read', {path: file}]]});
/** Reviews by comparing the two files, so its answer depends on what it read. */
export const finding = (body: Body): Step => ({text: /retry_limit = 0/.test(JSON.stringify(body.messages)) && /at least 1/.test(lastText(body)) ? 'retry_limit is 0, but rules.md needs at least 1.' : 'No problem found.'});
export const review: Script = [read('service.toml'), read('rules.md'), finding];
export const report = (body: Body): Step => ({text: /needs at least 1/.test(lastText(body)) ? 'Not ready: retry_limit is 0.' : 'Ready.'});
export const isReview = (body: Body): boolean => JSON.stringify(body).includes('You review configuration');

export async function run(script: Script, change: Obj = {}, more: Partial<Launch> & {api?: Api; extensions?: string[]} = {}) {
  const {api = 'openai-completions', extensions = [reviewer], ...launch} = more, scripted = await peer(api, script);
  try {
    const profile = featureProfile(scripted.origin, {...extensions.includes(reviewer) ? {reviewer: policy} : {}, ...change, limits: {...patient, ...change.limits as Obj | undefined}}, extensions, extensions.map(id => id.replace(/^(pi|millforge)-|\/v1$/g, '')), api);
    const found = await invoke({profile, files, root: await temporary(roots), ...launch});
    return {...found, bodies: scripted.bodies, profile: profile as unknown as ProfileV8, inspected: found.result && JSON.parse((await command(['inspect', '--run', found.out])).stdout) as Obj};
  } finally { await scripted.close(); }
}
export const answers = (seen: Awaited<ReturnType<typeof run>>) => events(seen, 'tool_end').map(({status, text}) => [status, text]);
