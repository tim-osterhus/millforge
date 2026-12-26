import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import * as path from 'node:path';
import {createCodemodeExtension, createToolSearchExtension, type ExtensionFactory, type ToolDefinition} from '@earendil-works/pi-coding-agent';
import {afterEach, describe, expect, it} from 'vitest';
import {converse, resultText, type Turn} from './support/sdk.js';
// @ts-expect-error The fixture is plain JavaScript, so that Node can also run it as a server.
import {lookupTool, task} from './fixtures/lookup/lookup.mjs';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, {recursive: true, force: true}); });
const temporary = async (): Promise<string> => { const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'millforge-sdk-'))); roots.push(root); return root; };
const lookup: Turn = [['lookup_part', {part: 'valve-17'}]];
const answer: Turn = context => { const part = JSON.parse(resultText(context)) as {bin: string; torque_nm: number}; return `${part.bin}, ${part.torque_nm} Nm`; };
const tool = (calls: string[], exposure?: ToolDefinition['exposure']): ToolDefinition => ({...lookupTool(calls), ...(exposure ? {exposure} : {})}) as ToolDefinition;

/** The shared lookup through public Pi. Millforge's own profiles defer only Pi's native tools. */
describe('the read-only lookup in a public Pi session', () => {
  it('answers as a direct tool', async () => {
    const calls: string[] = [], seen = await converse(await temporary(), [lookup, answer], {tools: ['lookup_part'], customTools: [tool(calls)]});
    expect(seen).toMatchObject({text: task.answer, requests: 2, names: [['lookup_part'], ['lookup_part']]});
    expect(calls).toEqual(['valve-17']);
  });

  it('gives the same answer when deferred, and runs only after the search', async () => {
    const calls: string[] = [], options = {tools: ['tool_search', 'lookup_part'], active: ['tool_search'], customTools: [tool(calls, 'deferred')], extensions: [createToolSearchExtension()]};
    const seen = await converse(await temporary(), [lookup, [['tool_search', {query: 'storage bin of a part'}]], lookup, answer], options);
    expect(seen).toMatchObject({text: task.answer, requests: 4, names: [['tool_search'], ['tool_search'], ['lookup_part', 'tool_search'], ['lookup_part', 'tool_search']]});
    expect(seen.results[0]).toMatchObject({failed: true, text: 'Tool lookup_part not found'});
    expect(calls).toEqual(['valve-17']);
  });

  it('is reachable from Codemode before any search, so a profile may not combine them', async () => {
    const calls: string[] = [], script: Turn = [['codemode', {code: 'text(await tools.lookup_part({part: "valve-17"}));'}]];
    const seen = await converse(await temporary(), [script, 'done'], {tools: ['codemode', 'tool_search', 'lookup_part'], active: ['codemode', 'tool_search'], customTools: [tool(calls, 'deferred')],
      extensions: [createCodemodeExtension({models: false, mode: 'on'}), createToolSearchExtension()]});
    expect(seen.names.flat()).not.toContain('lookup_part');
    expect(calls).toEqual(['valve-17']);
    expect(seen.results[0]!.text).toContain('"bin":"C4"');
  }, 20000);

  it('leaves an excluded tool unknown to search, direct calls and Codemode', async () => {
    const calls: string[] = [], options = {tools: ['codemode', 'tool_search'], customTools: [tool(calls, 'deferred')], extensions: [createCodemodeExtension({models: false, mode: 'on'}), createToolSearchExtension()]};
    const seen = await converse(await temporary(), [[['tool_search', {query: 'storage bin of a part'}]], lookup, [['codemode', {code: 'text(await tools.lookup_part({part: "valve-17"}));'}]], 'done'], options);
    expect(seen.results.map(result => result.failed)).toEqual([false, true, true]);
    for (const [index, text] of ['No matching tools found', 'Tool lookup_part not found', 'tools.lookup_part does not exist'].entries()) expect(seen.results[index]!.text).toContain(text);
    expect(calls).toEqual([]);
  }, 20000);

  it('finds a tool that an extension registers after the session has started', async () => {
    const calls: string[] = [], late: ExtensionFactory = api => { api.on('tool_execution_end', event => { if (event.toolCallId === 'call-0-0') api.registerTool(tool(calls, 'deferred')); }); };
    const search: Turn = [['tool_search', {query: 'storage bin of a part'}]];
    const seen = await converse(await temporary(), [search, search, lookup, answer], {tools: ['tool_search', 'lookup_part'], active: ['tool_search'], extensions: [createToolSearchExtension(), late]});
    expect(seen.results[0]!.text).toContain('No matching tools found');
    expect(seen).toMatchObject({text: task.answer, names: [['tool_search'], ['tool_search'], ['lookup_part', 'tool_search'], ['lookup_part', 'tool_search']]});
  });
});
