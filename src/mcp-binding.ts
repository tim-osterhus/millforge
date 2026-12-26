/** Machine-local identity of one stdio MCP server. A profile names the server, and this file says what runs here. */
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {type Json, absolute, canonical, choice, digest, exact, list, parseJson, refuse, text, uniqueStrings} from './contracts.js';
import {type McpBindingRecord, type McpSelection, environmentName, mcpServerName} from './contracts-v9.js';
import {hash, regularFile} from './profile.js';

interface PinnedFile {path: string; sha256: string}
/** The admitted server. `environment` has the selected values, so this object never goes into a record. */
export interface AdmittedMcp {sha256: string; command: PinnedFile; args: string[]; files: PinnedFile[]; environment: Record<string, string>}
const reserved = ['PATH', 'HOME', 'TMPDIR', 'LANG'];

const isFile = (file: string): Promise<boolean> => fs.stat(file).then(found => found.isFile(), () => false);
async function fileDigest(file: string): Promise<string> {
  const sum = createHash('sha256');
  for await (const chunk of createReadStream(file)) sum.update(chunk as Buffer);
  return sum.digest('hex');
}
/** The digest covers what a symbolic link points to, so a link that changes its target is noticed too. */
async function checkFile({path: file, sha256}: PinnedFile): Promise<void> {
  if (!await isFile(file)) refuse(`${file} is not a file`, 'UNSUPPORTED_CAPABILITY');
  if (await fileDigest(file).catch(() => '') !== sha256) refuse(`${file} differs from the MCP binding`, 'UNSUPPORTED_CAPABILITY');
}
/** Compare every pinned file with the binding. Runs before each start of the server. */
export async function verifyMcp(server: AdmittedMcp): Promise<void> {
  await Promise.all([server.command, ...server.files].map(checkFile));
}

/** Read the binding for the selected server. Nothing runs here. */
export async function admitMcp(selection: McpSelection | undefined, file: string | undefined, env: NodeJS.ProcessEnv): Promise<AdmittedMcp | undefined> {
  if (!selection) return file === undefined ? undefined : refuse('this profile selects no MCP server, so it takes no MCP binding');
  if (file === undefined) refuse(`the MCP server ${selection.server} needs a binding file (--mcp-binding)`);
  const raw = await regularFile(path.resolve(file)), value = exact(parseJson(raw), ['schema', 'server', 'command', 'args', 'files', 'environment'], [], 'MCP binding');
  choice(value.schema, ['millforge-mcp-binding/v1'], 'MCP binding schema');
  if (mcpServerName(value.server) !== selection.server) refuse('the MCP binding is for another server');
  const pinned = (item: Json): PinnedFile => {
    const found = exact(item, ['path', 'sha256'], [], 'pinned file');
    return {path: absolute(found.path), sha256: digest(found.sha256)};
  };
  const command = pinned(value.command!), files = list(value.files, 64).map(pinned), args = list(value.args, 64).map(item => text(item, 4096, 'MCP argument'));
  for (const arg of args) {
    if (path.isAbsolute(arg) && !files.some(item => item.path === arg) && await isFile(arg)) refuse(`${arg} is a file argument and must be pinned in files`);
  }
  const environment: Record<string, string> = {};
  for (const name of uniqueStrings(value.environment, 16, environmentName)) {
    if (reserved.includes(name)) refuse(`Millforge sets ${name} for the MCP server`);
    environment[name] = env[name] ?? refuse(`the MCP server needs the environment variable ${name}`, 'AUTH_UNAVAILABLE');
  }
  const server = {sha256: hash(raw), command, args, files, environment};
  await verifyMcp(server);
  return server;
}

/** What a capture records about the binding. Arguments and environment values stay out, because they can be private. */
export const bindingRecord = ({sha256, command, args, files, environment}: AdmittedMcp): McpBindingRecord =>
  ({sha256, command: {...command}, args_sha256: hash(canonical(args)), files: files.map(file => ({...file})), environment: Object.keys(environment)});
