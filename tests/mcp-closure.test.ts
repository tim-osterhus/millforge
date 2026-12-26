/** Millforge's report when a server process cannot be ended. No real process can be made to stay, so its group is reported as present. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import type {AgentSession, McpExtensionOptions} from '@earendil-works/pi-coding-agent';
import {McpHost} from '../src/mcp-host.js';
import * as groups from '../src/process-group.js';
import {temporary} from './support/features.js';

vi.mock('../src/process-group.js', async original => ({...await original<typeof groups>(), groupExists: vi.fn(() => true)}));
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, {recursive: true, force: true}); });

it('reports a server that is still there, and does not start another one beside it', async () => {
  const root = await temporary(roots), failures: string[] = [], started: number[] = [], script = path.join(root, 'server.mjs');
  await fs.writeFile(script, 'process.stdin.resume();');
  const host = new McpHost({selection: {server: 'parts', tool: 'lookup_part', tool_sha256: '0'.repeat(64), result_bytes: 1}, server: {sha256: '', command: {path: process.execPath, sha256: ''}, args: [script], files: [], environment: {}},
    home: root, callSeconds: 5, signal: new AbortController().signal, emit: () => {}, fail: error => failures.push(error.code), started: pid => started.push(pid), gone: () => failures.push('gone')});
  vi.spyOn(host, 'admit').mockResolvedValueOnce();
  let options: McpExtensionOptions = {};
  host.extension({createMcpExtension: (value: McpExtensionOptions) => { options = value; }} as never);
  const open = () => options.createTransport!({} as never, root, undefined as never);
  await open().start();
  expect(started).toHaveLength(1);
  await expect(open().start()).rejects.toMatchObject({code: 'CLOSURE_UNCERTAIN'});
  expect(failures).toEqual(['CLOSURE_UNCERTAIN']);
  expect(await host.close({extensionRunner: {emit: async () => undefined}} as unknown as AgentSession)).toBe(false);
  expect(() => process.kill(started[0]!, 0)).toThrow();
}, 20000);
