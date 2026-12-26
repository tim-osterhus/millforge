#!/usr/bin/env node
/**
 * Offline checks for running Millforge with another Pi version.
 *
 *   facts    --project DIR --artifact TGZ --cache DIR --source-commit SHA --capabilities LIST
 *            Verify the installed files without loading Pi and print a recipe to review.
 *   check    --project DIR --artifact TGZ --cache DIR --recipe-sha256 SHA
 *            Verify the reviewed recipe, exercise the installation and save conformance.json.
 *   select   --project DIR --artifact TGZ --recipe-sha256 SHA --conformance-sha256 SHA --capabilities LIST
 *            Record the operator's decision in selection.json.
 *   exercise --project DIR
 *            Run the same behavior checks on any installation and print the results.
 *
 * --cache is the npm cache that the project was installed from. Records live in
 * DIR/millforge-runtime. Every request goes to a scripted loopback peer.
 * This file names no Pi version and needs no package beyond the installation it checks.
 */
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, writeFileSync} from 'node:fs';
import * as fs from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';

const BASE = 'node_modules/@millrace-ai/millforge';
const PI = 'node_modules/@earendil-works/';
const KEY = 'MILLFORGE_CONFORMANCE_KEY';
const SECRET = 'synthetic-conformance-key';
const sha256 = data => createHash('sha256').update(data).digest('hex');
const sha512 = data => 'sha512-' + createHash('sha512').update(data).digest('base64');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const byName = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const same = (a, b) => { try { assert.deepEqual(a, b); return true; } catch { return false; } };
class Unavailable extends Error {}

function walk(root, rel = '') {
  return readdirSync(path.join(root, rel), {withFileTypes: true}).flatMap(entry => {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    return entry.isDirectory() ? walk(root, child) : [child];
  }).sort(byName);
}

/** Digest every installed file, its executable bit and every link target. */
function treeDigest(root) {
  const total = createHash('sha256');
  for (const rel of walk(root)) {
    const file = path.join(root, rel), st = lstatSync(file);
    total.update(st.isSymbolicLink() ? `${rel}\0link\0${readlinkSync(file)}\n` :
      `${rel}\0${st.mode & 0o111 ? 'x' : '-'}\0${sha256(readFileSync(file))}\n`);
  }
  return total.digest('hex');
}

/** Read the regular files of an npm archive. npm writes ustar with optional pax paths. A repeated path keeps its last entry. */
function archiveFiles(data) {
  const tar = gunzipSync(data), found = new Map();
  let long;
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0;) {
    const field = (start, length) => tar.subarray(at + start, at + start + length).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(field(124, 12), 8), type = field(156, 1) || '0';
    const body = tar.subarray(at + 512, at + 512 + size);
    const name = long ?? [field(345, 155), field(0, 100)].filter(Boolean).join('/');
    long = undefined;
    if (type === 'x') long = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))?.[1];
    else if (type === '0') found.set(path.posix.normalize(name).replace(/^[^/]+\//, ''), sha256(body));
    else if (type !== '5' && type !== 'g') throw new Error(`unsupported archive entry ${name}`);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return found;
}

/** Compare the files of one installed package with the archive its lock entry names. */
function matchArchive(project, name, installed, data) {
  const dir = path.join(project, name), expected = archiveFiles(data);
  // npm installs a packaged .gitignore as .npmignore.
  for (const file of [...expected.keys()].filter(item => /(^|\/)\.gitignore$/.test(item))) {
    const renamed = file.replace(/\.gitignore$/, '.npmignore'), digest = expected.get(file);
    expected.delete(file);
    if (!expected.has(renamed)) expected.set(renamed, digest);
  }
  assert.deepEqual(installed, [...expected.keys()].sort(byName), `${name} has other files than its archive`);
  for (const [file, digest] of expected) assert.equal(sha256(readFileSync(path.join(dir, file))), digest, `${name}/${file} differs from its archive`);
}

/** Assign every installed file to the innermost locked package that holds it. Refuse files that belong to none. */
function ownedFiles(project, names) {
  const owned = new Map(names.map(name => [name, []]));
  for (const rel of walk(path.join(project, 'node_modules'))) {
    const file = 'node_modules/' + rel;
    if (file === 'node_modules/.package-lock.json') continue;
    if (/(^|\/)node_modules\/\.bin\/[^/]+$/.test(file)) {
      const target = path.relative(path.join(project, 'node_modules'), realpathSync(path.join(project, file)));
      assert.ok(lstatSync(path.join(project, file)).isSymbolicLink() && !target.startsWith('..'), `${file} is not a link into this project`);
      continue;
    }
    assert.ok(lstatSync(path.join(project, file)).isFile(), `${file} is not a regular file`);
    let owner = path.posix.dirname(file);
    while (owner !== '.' && !owned.has(owner)) owner = path.posix.dirname(owner);
    assert.ok(owner !== '.', `${file} does not belong to a locked package`);
    owned.get(owner).push(file.slice(owner.length + 1));
  }
  return owned;
}

/** Read an archive from npm's content store by its locked SHA-512. */
function cachedArchive(cache, name, integrity) {
  const hex = Buffer.from(integrity.slice('sha512-'.length), 'base64').toString('hex');
  const file = path.join(cache, '_cacache/content-v2/sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
  assert.ok(existsSync(file), `${name} is not in the npm cache`);
  const data = readFileSync(file);
  assert.equal(sha512(data), integrity, `${name} is damaged in the npm cache`);
  return data;
}

/** Verify the installation from its files alone, then describe it. Pi is not loaded. */
async function identify(project, artifact, cache) {
  const archive = readFileSync(artifact), lock = json(path.join(project, 'package-lock.json')).packages;
  const root = json(path.join(project, 'package.json')), hidden = json(path.join(project, 'node_modules/.package-lock.json')).packages;
  const base = path.join(project, BASE);
  assert.equal(realpathSync(base), base, 'Millforge must be installed as a real directory in this project');
  assert.equal(lock[BASE]?.integrity, sha512(archive), 'the lock does not name this Millforge archive');
  const owned = ownedFiles(project, Object.keys(hidden));
  matchArchive(project, BASE, owned.get(BASE), archive);

  for (const [name, entry] of Object.entries(hidden)) {
    assert.ok(lock[name], `${name} is installed but not locked`);
    for (const key of ['version', 'integrity', 'resolved']) assert.equal(entry[key], lock[name][key], `${name} ${key} differs from the lock`);
    assert.ok(entry.integrity?.startsWith('sha512-'), `${name} has no SHA-512 integrity`);
    assert.equal(json(path.join(project, name, 'package.json')).version, entry.version, `${name} version differs from the lock`);
    if (cache !== undefined && name !== BASE) matchArchive(project, name, owned.get(name), cachedArchive(cache, name, entry.integrity));
  }

  const {packageDigest} = await import(pathToFileURL(path.join(base, 'dist/node/src/runtime-admission.js')));
  const pi = Object.keys(hidden).filter(name => name.includes('@earendil-works/')).sort(byName).map(name => {
    assert.ok(name.startsWith(PI) && !name.slice(PI.length).includes('/'), `second Pi copy at ${name}`);
    const {version, integrity} = hidden[name], short = name.slice('node_modules/'.length);
    assert.equal(root.overrides?.[short], version, `the root override for ${short} must be ${version}`);
    return {name: short, version, integrity, sha256: packageDigest(path.join(project, name))};
  });
  assert.ok(pi.some(item => item.name.endsWith('/pi-coding-agent')), 'Pi is not installed');
  const scripts = Object.entries(hidden).filter(([, entry]) => entry.hasInstallScript).map(([name]) => name);
  return {
    facts: {
      millforge: {version: json(path.join(base, 'package.json')).version, artifact_sha256: sha256(archive),
        files_sha256: packageDigest(path.join(base, 'dist/node/src'))},
      pi: {version: pi.find(item => item.name.endsWith('/pi-coding-agent')).version, packages: pi},
      project: {manifest_sha256: sha256(readFileSync(path.join(project, 'package.json'))),
        lock_sha256: sha256(readFileSync(path.join(project, 'package-lock.json'))), tree_sha256: treeDigest(path.join(project, 'node_modules'))},
      environment: {node: process.versions.node, platform: process.platform, arch: process.arch},
    },
    scripts,
  };
}

/** The installed base names the only check suite it accepts. */
async function suiteOf(project) {
  const {conformanceSuite} = await import(pathToFileURL(path.join(project, BASE, 'dist/node/src/versions.js')));
  assert.equal(sha256(readFileSync(fileURLToPath(import.meta.url))), conformanceSuite.sha256, 'this checker is not the one released with the installed Millforge');
  return conformanceSuite;
}
const suiteId = suite => ({id: suite.id, sha256: suite.sha256});

// Scripted peer -------------------------------------------------------------

/** Each step answers one request: {text}, {tool}, {status}, {hold} or {cut}. */
async function withPeer(steps, api, work) {
  const requests = [], sockets = new Set();
  let closed = 0;
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const index = requests.push({path: request.url, headers: request.headers, body: JSON.parse(raw)}) - 1, step = steps[index];
    response.on('close', () => { if (!response.writableFinished) closed++; });
    if (!step || step.status) {
      response.writeHead(step?.status ?? 599, {'content-type': 'application/json', ...(step?.headers ?? {})});
      response.end(JSON.stringify(step?.error ?? {error: {type: 'api_error', message: 'scripted failure'}}));
      return;
    }
    response.writeHead(200, {'content-type': 'text/event-stream'});
    (api === 'anthropic-messages' ? anthropic : openai)(response, step, index, requests[index].body.model);
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { return await work({origin: `http://127.0.0.1:${server.address().port}`, requests, disconnected: () => closed}); }
  finally { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); }
}
function openai(response, step, index, model) {
  const send = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({id: 'fixture', object: 'chat.completion.chunk', created: 1, model,
    choices: [{index: 0, delta, finish_reason}]})}\n\n`);
  if (step.tool) send({tool_calls: [{index: 0, id: `call-${index}`, type: 'function', function: {name: step.tool[0], arguments: JSON.stringify(step.tool[1])}}]});
  else send({content: step.text ?? step.hold ?? step.cut});
  if (step.hold) return;
  if (step.cut) { response.end(); return; }
  send({}, step.tool ? 'tool_calls' : 'stop');
  response.end('data: [DONE]\n\n');
}
function anthropic(response, step, index, model) {
  const send = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({type, ...data})}\n\n`);
  send('message_start', {message: {id: `message-${index}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: {input_tokens: 5, output_tokens: 0}}});
  send('content_block_start', {index: 0, content_block: step.tool ? {type: 'tool_use', id: `call-${index}`, name: step.tool[0], input: {}} : {type: 'text', text: ''}});
  send('content_block_delta', {index: 0, delta: step.tool ? {type: 'input_json_delta', partial_json: JSON.stringify(step.tool[1])} : {type: 'text_delta', text: step.text ?? step.hold}});
  if (step.hold) return;
  send('content_block_stop', {index: 0});
  send('message_delta', {delta: {stop_reason: step.tool ? 'tool_use' : 'end_turn', stop_sequence: null}, usage: {output_tokens: 3}});
  send('message_stop', {});
  response.end();
}

// Installed CLI -------------------------------------------------------------

const limits = {model_requests: 12, tool_calls: 12, elapsed_seconds: 60, model_timeout_seconds: 30, tool_timeout_seconds: 20,
  input_bytes: 65536, context_bytes: 262144, output_bytes: 65536, tool_output_bytes: 65536, trace_bytes: 1048576};
const text = {format: 'text', required_keys: [], outcome_key: null, outcomes: []};
const outcome = {format: 'json-object', required_keys: ['terminal_result'], outcome_key: 'terminal_result', outcomes: ['COMPLETE']};
const DONE = {text: 'finished'};

/** A portable profile with operator metadata and no pinned Pi version. */
function profile(origin, {mode = 'agent', api = 'openai-completions', tools = [], terminal = text, ...rest} = {}) {
  const open = api === 'openai-completions', {metadata, compat, limits: tighter, ...extra} = rest;
  return {schema: 'millforge-profile/v7', profile_id: 'conformance', revision: 1, mode,
    runtime: {binding_version: 3, requires: [api, mode].sort()},
    model: {provider: 'fixture-provider', api, id: 'fixture-model', base_url: open ? origin + '/v1' : origin, auth: {kind: 'env', name: KEY},
      context_tokens: 32768, max_output_tokens: 1024,
      metadata: {source: 'operator', overrides: {name: 'fixture-model', input: ['text'], cost: null, reasoning: false, thinkingLevelMap: {}, contextWindow: 32768, maxTokens: 4096, ...metadata}},
      compat: open ? {supportsDeveloperRole: false, supportsReasoningEffort: false, supportsFinishReason: true, maxTokensField: 'max_tokens', ...compat} : {...compat}},
    instructions: 'Follow the fixture.', sampling: {temperature: null, top_p: null}, tools, assets: [],
    capabilities: {extensions: [], packages: []}, terminal, ...extra,
    limits: {...limits, ...(mode === 'generate' ? {model_requests: 1, tool_calls: 0} : {}), ...tighter}};
}

class Installation {
  constructor(project, root) {
    this.project = project;
    this.root = root;
    this.cli = path.join(project, BASE, 'dist/node/src/cli.js');
    this.pi = json(path.join(project, PI, 'pi-coding-agent/package.json')).version;
    this.count = 0;
  }
  env(origin) {
    const PATH = process.env.PATH ?? '/usr/bin:/bin';
    return {HOME: this.root, TMPDIR: this.root, PATH, LANG: 'C.UTF-8', TERM: 'xterm-256color', [KEY]: SECRET, MILLFORGE_RUNTIME_TRIAL: origin};
  }
  start(origin, args) {
    const child = spawn(process.execPath, [this.cli, ...args], {cwd: this.root, env: this.env(origin), stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    const done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve({code, stdout, stderr}));
    });
    return {child, done};
  }
  async command(origin, args, code = 0) {
    const result = await this.start(origin, args).done;
    assert.equal(result.code, code, `${args.slice(0, 2).join(' ')} exited ${result.code}: ${result.stderr.slice(0, 400)}`);
    return JSON.parse(code === 2 ? result.stderr : result.stdout);
  }
  /** Write one profile and request. The fixture workspace starts with a single known file. */
  async prepare(origin, document, from) {
    const dir = path.join(this.root, `case-${++this.count}`), workspace = path.join(dir, 'workspace');
    await fs.mkdir(workspace, {recursive: true});
    await fs.writeFile(path.join(workspace, 'input.txt'), 'needle\n');
    const profileDir = from ?? path.join(dir, 'profile');
    if (!from) { await fs.mkdir(profileDir); await fs.writeFile(path.join(profileDir, 'profile.json'), JSON.stringify(document)); }
    const {digest} = await this.command(origin, ['profile', 'validate', profileDir]);
    const agent = document.mode === 'agent';
    await fs.writeFile(path.join(dir, 'request.json'), JSON.stringify({schema: 'millforge-request/v1', request_id: `case-${this.count}`,
      profile_id: document.profile_id, profile_digest: digest, expected_mode: document.mode, task: 'Use the fixture.', context: [],
      workspace: agent ? workspace : null, limits: {}, correlation: {}}));
    return {workspace, run: path.join(dir, 'run'), args: ['run', '--profile', profileDir, '--request', path.join(dir, 'request.json'), '--output-dir', path.join(dir, 'run')]};
  }
  /** Read the saved run without a trial or credential and compare it with what was observed. */
  async inspect(prepared, {origin, requests}) {
    const saved = await this.command('unused', ['inspect', '--run', prepared.run]);
    const trace = readFileSync(path.join(prepared.run, 'trace.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const {result, capture} = {result: saved.result, capture: json(path.join(prepared.run, 'capture.json'))};
    assert.equal(trace.filter(item => item.kind === 'http_attempt').length, requests.length, 'recorded and physical request counts differ');
    assert.equal(result.counts.model_requests, trace.filter(item => item.kind === 'model_start').length);
    assert.deepEqual([capture.versions.pi, capture.runtime.pi.version, capture.runtime.state, capture.runtime.trial_origin], [this.pi, this.pi, 'trial', origin]);
    assert.ok(!JSON.stringify([saved, trace]).includes(SECRET), 'a saved record contains the credential');
    return {result, capture, trace, ends: trace.filter(item => item.kind === 'tool_end').map(item => item.payload)};
  }
  async run(steps, options, code = 0) {
    const api = options.api ?? 'openai-completions';
    return withPeer(steps, api, async peer => {
      const prepared = await this.prepare(peer.origin, profile(peer.origin, options));
      const result = await this.start(peer.origin, prepared.args).done;
      assert.equal(result.code, code, `run exited ${result.code}: ${result.stderr.slice(0, 400)}`);
      const saved = await this.inspect(prepared, peer);
      assert.deepEqual(JSON.parse(result.stdout), saved.result);
      return {...prepared, ...saved, requests: peer.requests};
    });
  }
}
const inWorkspace = (run, name) => path.join(run.workspace, name);
const lastMessage = request => JSON.stringify(request.body.messages.at(-1));
/** Every string value in a message, without its field names. */
const strings = value => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
const onPath = name => (process.env.PATH ?? '').split(path.delimiter).some(dir => dir && existsSync(path.join(dir, name)));
async function until(check, what, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 25)); }
  throw new Error(`timed out waiting for ${what}`);
}

// Checks --------------------------------------------------------------------

async function repair(host, api) {
  const run = await host.run([{tool: ['write', {path: 'rejected'}]}, {tool: ['write', {path: 'corrected', content: 'once'}]}, DONE], {api, tools: ['write']});
  assert.deepEqual(run.ends.map(end => end.status), ['failed', 'completed']);
  assert.match(run.ends[0].text, /content/i);
  assert.ok(strings(run.requests[1].body.messages.at(-1)).includes(run.ends[0].text), 'the model did not receive the argument error');
  assert.ok(!existsSync(inWorkspace(run, 'rejected')), 'a rejected write had an effect');
  assert.equal(readFileSync(inWorkspace(run, 'corrected'), 'utf8'), 'once');
  assert.equal(run.requests.length, 3);
  assert.equal(run.result.output, 'finished');
}
async function generate(host, api) {
  const run = await host.run([DONE], {api, mode: 'generate'});
  assert.equal(run.requests.length, 1);
  assert.ok(!run.requests[0].body.tools?.length, 'generate exposed tools');
  assert.equal(run.result.output, 'finished');
  assert.equal(run.result.counts.tool_calls, 0);
}

const checks = {
  'generate.one-request': host => generate(host, 'openai-completions'),
  'agent.repair': host => repair(host, 'openai-completions'),
  async 'agent.tool-results'(host) {
    if (!onPath('rg')) throw new Unavailable('ripgrep is not on PATH');
    const cases = [
      ['bash', {command: 'grep absent input.txt'}, 'failed', /exited with code 1/],
      ['bash', {command: 'grep needle input.txt'}, 'completed', /needle/],
      ['bash', {command: 'grep needle missing.txt'}, 'failed', /missing\.txt[\s\S]*exited with code 2/],
      ['bash', {command: 'printf x >> marker && grep absent input.txt && printf y >> marker'}, 'failed', /exited with code 1/],
      ['bash', {command: 'false'}, 'failed', /exited with code 1/],
      ['grep', {pattern: 'absent', path: 'input.txt'}, 'completed', /no matches/i],
    ];
    const run = await host.run([...cases.map(([name, args]) => ({tool: [name, args]})), DONE], {tools: ['bash', 'grep']});
    cases.forEach(([, , status, pattern], index) => {
      assert.equal(run.ends[index].status, status);
      assert.match(run.ends[index].text, pattern);
      assert.match(lastMessage(run.requests[index + 1]).replaceAll('\\n', '\n'), pattern);
      assert.ok(!('output_sha256' in run.ends[index]));
    });
    assert.equal(readFileSync(inWorkspace(run, 'marker'), 'utf8'), 'x', 'a command ran more or less than once');
    assert.equal(run.requests.length, cases.length + 1);
  },
  async 'agent.arguments'(host) {
    const run = await host.run([{tool: ['write', {path: 'number', content: 7}]}, {tool: ['read', {path: 'input.txt', limit: '1'}]}, {tool: ['read', {}]}, DONE], {tools: ['read', 'write']});
    const wrote = run.ends[0].status === 'completed', file = inWorkspace(run, 'number');
    // Either answer is sound. A refusal with an effect, or a success without one, is not.
    assert.equal(existsSync(file), wrote);
    if (wrote) assert.equal(readFileSync(file, 'utf8'), '7');
    if (run.ends[1].status === 'completed') assert.match(run.ends[1].text, /needle/);
    assert.equal(run.ends[2].status, 'failed');
    assert.match(run.ends[2].text, /path/);
    return `number as text ${run.ends[0].status}, text as number ${run.ends[1].status}`;
  },
  async 'agent.no-tools'(host) {
    const run = await host.run([DONE], {tools: []});
    assert.equal(run.requests.length, 1);
    assert.ok(!run.requests[0].body.tools?.length);
    assert.equal(run.result.output, 'finished');
  },
  async 'terminal.outcomes'(host) {
    const accepted = await host.run([{text: '{"terminal_result":"COMPLETE"}'}], {terminal: outcome});
    assert.deepEqual([accepted.result.domain_outcome, accepted.result.output], ['COMPLETE', {terminal_result: 'COMPLETE'}]);
    for (const [reply, message] of [['{"terminal_result":"output"}', /^domain outcome for terminal_result is unsupported$/], ['not json', /./]]) {
      const run = await host.run([{text: reply}], {terminal: outcome}, 3);
      assert.equal(run.result.diagnostic.code, 'INVALID_TERMINAL');
      assert.match(run.result.diagnostic.message, message);
      assert.deepEqual([run.result.output, run.result.domain_outcome, run.requests.length], [null, null, 1]);
    }
  },
  async 'request.controls'(host) {
    const options = {tools: ['read'], sampling: {temperature: 0.5, top_p: 0.9}, reasoning: 'high', compat: {supportsReasoningEffort: true},
      metadata: {reasoning: true, thinkingLevelMap: {high: 'high'}}};
    const {body} = (await host.run([DONE], options)).requests[0];
    assert.deepEqual([body.model, body.stream, body.temperature, body.top_p, body.max_tokens, body.reasoning_effort], ['fixture-model', true, 0.5, 0.9, 1024, 'high']);
    assert.deepEqual(body.tools.map(tool => tool.function.name), ['read']);
  },
  async 'provider.failures'(host) {
    for (const step of [{status: 500}, {status: 429, headers: {'retry-after': '0'}}, {cut: 'partial'}]) {
      const run = await host.run([step, DONE], {tools: ['read']}, 3);
      assert.equal(run.requests.length, 1, 'a failed request was retried');
      assert.equal(run.result.output, null);
      assert.ok(['PROVIDER_ERROR', 'INVALID_FINISH', 'LIMIT_EXHAUSTED'].includes(run.result.diagnostic.code), run.result.diagnostic.code);
    }
  },
  async 'request.limit'(host) {
    const run = await host.run([{tool: ['write', {path: 'once', content: 'x'}]}, DONE], {tools: ['write'], limits: {model_requests: 1}}, 3);
    assert.equal(run.requests.length, 1);
    assert.equal(run.result.diagnostic.code, 'LIMIT_EXHAUSTED');
    assert.equal(readFileSync(inWorkspace(run, 'once'), 'utf8'), 'x');
  },
  async 'invocation.cancel'(host) {
    for (const kind of ['stream', 'tool']) {
      const command = 'while :; do printf x >> heartbeat; sleep 0.05; done';
      const step = kind === 'stream' ? {hold: 'partial'} : {tool: ['bash', {command}]};
      await withPeer([step, DONE], 'openai-completions', async peer => {
        const prepared = await host.prepare(peer.origin, profile(peer.origin, {tools: ['bash']})), heartbeat = inWorkspace(prepared, 'heartbeat');
        const {child, done} = host.start(peer.origin, prepared.args);
        await until(() => kind === 'stream' ? peer.requests.length === 1 : existsSync(heartbeat), `${kind} to start`);
        await new Promise(resolve => setTimeout(resolve, 200));
        child.kill('SIGINT');
        const ended = await done;
        assert.equal(ended.code, 130, ended.stderr.slice(0, 400));
        const {result} = await host.inspect(prepared, peer);
        assert.deepEqual([result.status, result.closure.worker, result.closure.tools, result.closure.writers], ['cancelled', 'closed', 'closed', 'closed']);
        assert.equal(peer.requests.length, 1);
        if (kind === 'stream') await until(() => peer.disconnected() === 1, 'the peer connection to close');
        else {
          const size = lstatSync(heartbeat).size;
          await new Promise(resolve => setTimeout(resolve, 300));
          assert.equal(lstatSync(heartbeat).size, size, 'a tool kept writing after cancellation');
        }
      });
    }
  },
  'anthropic.generate': host => generate(host, 'anthropic-messages'),
  async 'anthropic.agent'(host) {
    await repair(host, 'anthropic-messages');
    // Pi can answer this refusal by sending the request again without strict tools.
    const error = {type: 'error', error: {type: 'invalid_request_error', message: 'Too many strict tools (1) in this request'}};
    const run = await host.run([{status: 400, error}, DONE], {api: 'anthropic-messages', tools: ['write'], compat: {supportsStrictTools: true}}, 3);
    assert.equal(run.requests[0].body.tools[0].strict, true, 'strict tools were not requested');
    assert.equal(run.requests.length, 1, 'an uncounted fallback request was sent');
  },
  async 'catalog.binding'(host) {
    const used = [];
    for (const api of ['openai-completions', 'anthropic-messages']) {
      await withPeer([DONE], api, async peer => {
        const {model, dir, document} = await catalogProfile(host, peer, api, 'generate');
        const prepared = await host.prepare(peer.origin, document, dir);
        const ran = await host.start(peer.origin, prepared.args).done;
        assert.equal(ran.code, 0, ran.stderr.slice(0, 400));
        const {capture, trace} = await host.inspect(prepared, peer), route = api === 'anthropic-messages' ? '/v1/messages' : '/chat/completions';
        const recorded = new URL(trace.find(item => item.kind === 'http_attempt').payload.url);
        assert.deepEqual(capture.runtime.catalog, document.model.metadata.snapshot);
        // The record names the catalog's endpoint. Only the trial peer received the request.
        assert.equal(recorded.origin + recorded.pathname, model.baseUrl.replace(/\/$/, '') + route);
        assert.equal(peer.requests[0].path, recorded.pathname + recorded.search);
        assert.equal(peer.requests[0].body.model, model.id);

        document.model.metadata.snapshot.model_sha256 = sha256('another catalog entry');
        const drifted = await host.prepare(peer.origin, document);
        assert.equal((await host.command(peer.origin, drifted.args, 2)).code, 'CATALOG_DRIFT');
        assert.equal(peer.requests.length, 1);
        assert.ok(!existsSync(drifted.run));
        used.push(`${model.provider}/${model.id}`);
      });
    }
    return used.join(', ');
  },
  async 'tui.session'(host) {
    for (const api of ['openai-completions', 'anthropic-messages']) for (const source of ['operator', 'catalog']) {
      await withPeer([{text: 'FIRST_REPLY'}, {hold: 'HELD_REPLY'}], api, async peer => {
        const {dir, document} = source === 'catalog' ? await catalogProfile(host, peer, api, 'agent') : {document: profile(peer.origin, {api, tools: ['read']})};
        await terminalSession(host, peer, await host.prepare(peer.origin, document, dir));
      });
    }
  },
};

/** Convert a v2 profile that uses a model from the installed catalog. */
async function catalogProfile(host, peer, api, mode) {
  const data = path.join(host.project, PI, 'pi-ai/dist/providers/data');
  const model = readdirSync(data).filter(name => /^[a-z0-9-]+\.json$/.test(name)).sort(byName).flatMap(name =>
    Object.values(json(path.join(data, name))[api] ?? {}))
    .find(item => item.type === 'chat' && /^https:\/\/[^{}]+$/.test(item.baseUrl) && item.contextWindow >= 32768 && item.maxTokens >= 1024);
  if (!model) throw new Unavailable(`no catalog model uses ${api}`);
  const source = profile(peer.origin, {api, mode, tools: mode === 'agent' ? ['read'] : []}), root = path.join(host.root, `catalog-${++host.count}`);
  Object.assign(source, {schema: 'millforge-profile/v2', runtime: {pi_version: '1.4.0', binding_version: 2}});
  source.model = {...source.model, provider: model.provider, id: model.id, base_url: model.baseUrl, compat: {}, metadata: {source: 'pinned-catalog', overrides: {}}};
  await fs.mkdir(path.join(root, 'v2'), {recursive: true});
  await fs.writeFile(path.join(root, 'v2/profile.json'), JSON.stringify(source));
  const dir = path.join(root, 'v7');
  await host.command(peer.origin, ['profile', 'convert', path.join(root, 'v2'), dir, '--id', 'catalog']);
  return {model, dir, document: json(path.join(dir, 'profile.json'))};
}

/** Every running process. A PID can be used again, so `start` tells two processes with the same PID apart. */
function processes() {
  let rows;
  if (process.platform === 'linux') {
    rows = readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(name => {
      let stat;
      try { stat = readFileSync(`/proc/${name}/stat`, 'utf8'); } catch { return []; } // It has just ended.
      // The command name is in parentheses and can contain anything. See proc_pid_stat(5) for the rest.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return [{pid: Number(name), state: fields[0], ppid: Number(fields[1]), pgid: Number(fields[2]), tty: fields[4] === '0' ? '' : fields[4], start: fields[19]}];
    });
  } else {
    const {stdout} = spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,stat=,tty=,lstart='], {env: {LC_ALL: 'C'}, encoding: 'utf8', maxBuffer: 16 << 20});
    rows = (stdout ?? '').trim().split('\n').map(line => {
      const [pid, ppid, pgid, state, tty, ...start] = line.trim().split(/\s+/);
      return {pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), state, tty: /^\?+$/.test(tty) ? '' : tty, start: start.join(' ')};
    });
  }
  if (!rows.some(row => row.pid === process.pid)) throw new Error('the running processes cannot be listed');
  return rows.filter(row => !/^[ZX]/.test(row.state));
}
/**
 * Follow a child that leads its own session, and everything it starts. Each look returns those still running.
 * A process that leaves its group or terminal stays known once a look has seen it below a known parent.
 */
function follow(root) {
  const known = new Map();
  let first = true;
  return () => {
    const rows = processes(), live = new Set(), pids = new Set(), groups = new Set(), terminals = new Set();
    for (let size = -1; size !== live.size;) {
      size = live.size;
      for (const row of rows) {
        if (live.has(row) || !(first && row.pid === root || known.get(row.pid) === row.start || pids.has(row.ppid) || groups.has(row.pgid) || terminals.has(row.tty))) continue;
        live.add(row); known.set(row.pid, row.start); pids.add(row.pid); groups.add(row.pgid);
        if (row.tty) terminals.add(row.tty);
      }
    }
    first = false;
    return [...live];
  };
}
/** End followed processes within a few seconds. Report whether all of them are gone. */
async function end(look, which = () => true) {
  try {
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      const sent = new Set();
      for (const stop = Date.now() + 2000; Date.now() < stop;) {
        const live = look().filter(which);
        if (!live.length) return true;
        for (const {pid} of live) if (!sent.has(pid)) { sent.add(pid); try { process.kill(pid, signal); } catch { /* The next look decides. */ } }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    return !look().filter(which).length;
  } catch { return false; }
}

/** Drive the TUI in a real terminal: a reply, an interrupted reply, exit and restored settings. */
async function terminalSession(host, peer, prepared) {
  const script = ['/usr/bin/script', '/bin/script'].find(file => existsSync(file));
  if (!script) throw new Unavailable('the script command is not installed');
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`, note = name => quote(path.join(prepared.workspace, name));
  // The shell waits for the last look, so that a process which the TUI left on this terminal is still seen.
  const command = `cd ${quote(prepared.workspace)}; stty rows 32 cols 100; stty -g > ${note('before')}; ` +
    `${quote(process.execPath)} ${quote(host.cli)} tui --profile ${quote(prepared.args[2])}; echo $? > ${note('exit')}; stty -g > ${note('after')}; ` +
    `i=0; while [ ! -e ${note('looked')} ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done`;
  const args = process.platform === 'darwin' ? ['-q', '/dev/null', '/bin/sh', '-c', command] : ['-qefc', command, '/dev/null'];
  // Node's own pipe is a socket, which macOS `script` rejects as standard input. `cat` provides a plain one.
  const env = host.env(peer.origin), child = spawn('/bin/sh', ['-c', 'cat | "$@"', 'sh', script, ...args], {cwd: host.root, env, detached: true, stdio: ['pipe', 'pipe', 'pipe']});
  const read = name => readFileSync(inWorkspace(prepared, name), 'utf8');
  let screen = '', closed = false, failure;
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { screen += data; });
  child.stdin.on('error', () => {}); // The session can end first. The checks below report that.
  for (const event of ['close', 'error']) child.once(event, () => { closed = true; });
  const look = follow(child.pid), wait = (check, what, ms) => until(() => { if (stopped) throw new Error(`interrupted by ${stopped}`); return check(); }, what, ms);
  let watch;
  try {
    look();
    watch = setInterval(() => { try { look(); } catch { /* The looks below report it. */ } }, 200);
    await wait(() => screen.includes('in-memory session'), 'the TUI to start');
    child.stdin.write('hello\r');
    await wait(() => screen.includes('FIRST_REPLY'), 'the first reply');
    child.stdin.write('again\r');
    await wait(() => screen.includes('HELD_REPLY'), 'the held reply');
    child.stdin.write('\x1b');
    await wait(() => peer.disconnected() === 1, 'Escape to stop the request');
    look();
    child.stdin.write('/quit\r');
    await wait(() => { look(); return existsSync(inWorkspace(prepared, 'after')); }, 'the TUI to exit');
    look();
    writeFileSync(inWorkspace(prepared, 'looked'), '');
    child.stdin.end();
    await wait(() => !look().length, 'every process of the TUI to exit', 5000);
  } catch (error) { failure = `${error.message}: ${screen.replace(/[^\x20-\x7e]+/g, ' ').slice(-400)}`; }
  clearInterval(watch);
  // End the session first, while `script` can still reap it. A TUI that ignores SIGHUP outlives its terminal.
  await end(look, row => row.pgid !== child.pid);
  child.stdin.end();
  await until(() => closed, 'the terminal to close', 2000).catch(() => {});
  const ended = await end(look);
  if (!ended) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Reported below. */ }
  await until(() => closed, 'the terminal to close', 1000).catch(() => {});
  if (!ended || !closed) failure = `processes of the terminal session may still run. ${failure ?? ''}`;
  if (failure) throw new Error(failure);
  assert.equal(read('exit').trim(), '0');
  assert.equal(read('after'), read('before'), 'terminal settings were not restored');
  assert.equal(peer.requests.length, 2);
}

/** The signal that asked the checker to stop. It ends what it started first, and then reports no results. */
let stopped;
async function exercise(project, wanted) {
  const root = realpathSync(await fs.mkdtemp(path.join(tmpdir(), 'millforge-conformance-'))), results = [];
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'], stop = signal => { stopped = signal; };
  for (const signal of signals) process.on(signal, stop);
  try {
    const host = new Installation(project, root);
    for (const id of wanted) {
      if (stopped) break;
      try { results.push({id, status: 'passed', detail: await checks[id](host) ?? ''}); }
      catch (error) {
        results.push({id, status: error instanceof Unavailable ? 'unavailable' : 'failed', detail: String(error.message).replaceAll(root, '.').slice(0, 1000)});
      }
      console.error(`${results.at(-1).status.padEnd(11)} ${id} ${results.at(-1).detail}`);
    }
  } finally {
    await fs.rm(root, {recursive: true, force: true});
    for (const signal of signals) process.off(signal, stop);
  }
  if (stopped) throw new Error(`interrupted by ${stopped}`);
  return results;
}

// Commands ------------------------------------------------------------------

function parse(args, names) {
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]?.replace(/^--/, '');
    assert.ok(names.includes(name) && args[i].startsWith('--') && options[name] === undefined && args[i + 1] !== undefined, `unexpected option ${args[i]}`);
    options[name] = args[i + 1];
  }
  for (const name of names) assert.ok(options[name] !== undefined, `--${name} is required`);
  options.project = realpathSync(options.project);
  return options;
}
const names = value => { const found = value.split(',').filter(Boolean).sort(byName); assert.equal(new Set(found).size, found.length, 'repeated capability'); return found; };

/** Read a reviewed file only if it is exactly the one the operator named. */
function reviewed(project, name, digest) {
  const raw = readFileSync(path.join(project, 'millforge-runtime', name));
  assert.equal(sha256(raw), digest, `${name} is not the reviewed file`);
  return JSON.parse(raw);
}
function save(project, name, value) {
  const file = path.join(project, 'millforge-runtime', name), data = JSON.stringify(value, null, 2) + '\n';
  // Replace an earlier record in one step. A new report makes an older selection invalid.
  writeFileSync(file + '.new', data, {mode: 0o600});
  renameSync(file + '.new', file);
  console.log(JSON.stringify({file, sha256: sha256(data)}));
}
function sameInstallation(recipe, facts) {
  const {source_commit: _source, ...pi} = recipe.pi;
  for (const [name, expected] of Object.entries({millforge: recipe.millforge, pi, project: recipe.project, environment: recipe.environment})) {
    assert.ok(same(expected, facts[name]), `${name} differs from the recipe`);
  }
}

const commands = {
  async facts(args) {
    const options = parse(args, ['project', 'artifact', 'cache', 'source-commit', 'capabilities']);
    assert.match(options['source-commit'], /^[a-f0-9]{40}$/, 'full Pi source commit required');
    const {facts, scripts} = await identify(options.project, options.artifact, options.cache), suite = await suiteOf(options.project);
    const capabilities = names(options.capabilities);
    for (const name of capabilities) assert.ok(Object.hasOwn(suite.checks, name), `${name} has no offline check`);
    if (scripts.length) console.error(`Packages with install scripts that must not have run: ${scripts.join(', ')}`);
    const {version, packages} = facts.pi;
    console.log(JSON.stringify({schema: 'millforge-runtime-recipe/v1', millforge: facts.millforge,
      pi: {version, source_commit: options['source-commit'], packages}, project: facts.project, environment: facts.environment,
      capabilities, suite: suiteId(suite)}, null, 2));
  },
  async check(args) {
    const options = parse(args, ['project', 'artifact', 'cache', 'recipe-sha256']), started_at = new Date().toISOString();
    const recipe = reviewed(options.project, 'recipe.json', options['recipe-sha256']);
    sameInstallation(recipe, (await identify(options.project, options.artifact, options.cache)).facts);
    const suite = await suiteOf(options.project);
    assert.deepEqual(recipe.suite, suiteId(suite), 'the recipe names another check suite');
    const wanted = [...new Set(recipe.capabilities.flatMap(name => suite.checks[name]))];
    const results = [{id: 'install.identity', status: 'passed', detail: ''}, ...await exercise(options.project, wanted.filter(id => id !== 'install.identity'))];
    // The checks must not have changed the installation they describe.
    sameInstallation(recipe, (await identify(options.project, options.artifact)).facts);
    save(options.project, 'conformance.json', {schema: 'millforge-runtime-conformance/v1', recipe_sha256: options['recipe-sha256'], suite: suiteId(suite),
      started_at, ended_at: new Date().toISOString(), observed: {pi_version: recipe.pi.version, ...recipe.environment}, checks: results});
    return results.every(item => item.status === 'passed') ? 0 : 1;
  },
  async select(args) {
    const options = parse(args, ['project', 'artifact', 'recipe-sha256', 'conformance-sha256', 'capabilities']);
    const recipe = reviewed(options.project, 'recipe.json', options['recipe-sha256']);
    const report = reviewed(options.project, 'conformance.json', options['conformance-sha256']);
    const suite = await suiteOf(options.project), capabilities = names(options.capabilities);
    assert.ok(same(report.suite, suiteId(suite)) && report.recipe_sha256 === options['recipe-sha256'], 'the report does not describe this recipe and suite');
    const passed = new Set(report.checks.filter(item => item.status === 'passed').map(item => item.id));
    assert.ok(capabilities.length, 'select at least one capability');
    for (const name of capabilities) {
      assert.ok(recipe.capabilities.includes(name), `${name} is outside the reviewed recipe`);
      const missing = suite.checks[name].filter(id => !passed.has(id));
      assert.ok(!missing.length, `${name} did not pass ${missing.join(', ')}`);
    }
    const {projectSnapshot} = await import(pathToFileURL(path.join(options.project, BASE, 'dist/node/src/runtime-admission.js')));
    const components = projectSnapshot(options.project);
    sameInstallation(recipe, (await identify(options.project, options.artifact)).facts);
    assert.deepEqual(projectSnapshot(options.project), components, 'the installation changed while it was read');
    save(options.project, 'selection.json', {schema: 'millforge-runtime-selection/v1', recipe_sha256: options['recipe-sha256'],
      conformance_sha256: options['conformance-sha256'], capabilities, selected_at: new Date().toISOString(), components});
  },
  async exercise(args) {
    const options = parse(args, ['project']), results = await exercise(options.project, Object.keys(checks));
    console.log(JSON.stringify(results, null, 2));
    return results.every(item => item.status === 'passed') ? 0 : 1;
  },
};

try {
  const [name, ...args] = process.argv.slice(2);
  assert.ok(Object.hasOwn(commands, name ?? ''), 'expected facts, check, select or exercise');
  process.exitCode = await commands[name](args) ?? 0;
} catch (error) {
  console.error(JSON.stringify({error: String(error.message).split('\n')[0]}));
  process.exitCode = 2;
}
