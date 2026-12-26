/** What the parent ends when its worker is lost. A small script stands in for the worker. */
import {type ChildProcess, type ForkOptions, spawn} from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import type {Obj} from '../src/contracts.js';
import {runInvocation} from '../src/lifecycle.js';
import {groupExists} from '../src/process-group.js';
import {command, featureProfile, temporary} from './support/features.js';

const worker = vi.hoisted(() => ({file: ''}));
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  return {...actual, fork: (_file: URL, args: string[], options: ForkOptions) => actual.fork(worker.file, args, options)};
});
const roots: string[] = [], children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  for (const root of roots.splice(0)) await fs.rm(root, {recursive: true, force: true});
});

it('ends the running server of a lost worker, and no group that was reported as gone', async () => {
  const root = await temporary(roots), dir = path.join(root, 'profile'), request = path.join(root, 'request.json'), profile = featureProfile('http://127.0.0.1:1');
  // The first group stands for a later process that got the number of a server which had already ended.
  const [reused, running] = [0, 1].map(() => { const child = spawn('/bin/sleep', ['60'], {detached: true, stdio: 'ignore'}); children.push(child); return child.pid!; });
  worker.file = path.join(root, 'worker.mjs');
  await fs.writeFile(worker.file, `for (const message of ${JSON.stringify([{started: reused}, {gone: reused}, {started: running}])}) process.send(message);
process.send({last: true}, () => process.exit(1));`);
  await fs.writeFile(path.join(root, 'profile.json'), JSON.stringify(profile));
  const created = await command(['profile', 'create', dir, '--from', path.join(root, 'profile.json')]);
  await fs.writeFile(request, JSON.stringify({schema: 'millforge-request/v1', request_id: 'lost', profile_id: profile.profile_id, profile_digest: (JSON.parse(created.stdout) as Obj).digest,
    expected_mode: 'agent', task: 'Use the fixture.', context: [], workspace: root, limits: {}, correlation: {}}));
  await expect(runInvocation({profile: dir, request, outputDir: path.join(root, 'out'), env: {HOME: root, PATH: process.env.PATH}})).rejects.toMatchObject({code: 'CLOSURE_UNCERTAIN', message: 'worker exited without normal closure'});
  expect([groupExists(reused!), groupExists(running!)]).toEqual([true, false]);
}, 20000);
