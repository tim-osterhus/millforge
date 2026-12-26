/**
 * campaign-peer.mjs BASE_BIN OPTIMIZER_BIN ROOT NAME...: campaigns for the terminal journey, against scripted loopback models.
 *
 * It writes ROOT/millforge-optimize, which passes every command to the installed optimizer except `run`. An installed
 * optimizer runs campaigns only with deployed containment, so `run` comes back here, where the installed method runs with
 * the optimizer's own test peers for Podman and its broker. Each work item is a real `millforge run` of the installed base.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createServer} from 'node:http';
import {pathToFileURL} from 'node:url';
import {makeHarness} from '../../optional/optimization/tests/fixtures/fake-process.mjs';

const [baseBin, optimizerBin, root, ...names] = process.argv.slice(2), base = await fs.realpath(baseBin), optimizer = await fs.realpath(optimizerBin);
const prefix = base.slice(0, base.indexOf('/node_modules/'));
const modules = name => import(new URL(`./${name}.js`, pathToFileURL(optimizer)).href);
const [contracts, store, method, lifecycle] = await Promise.all(['contracts', 'store', 'method', 'lifecycle'].map(modules));
const {hash, read, tree, write} = contracts;
await fs.mkdir(root, {recursive: true});
const listen = async handler => { const server = createServer(handler); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return `http://127.0.0.1:${server.address().port}`; };
const body = async request => { const chunks = []; for await (const chunk of request) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks)); };
const guidance = {general_proposal: 'Answer briefly.', domain_proposal: 'Name the torque.', compose_proposal: 'Name the bin first.'};
const actualBase = {cli_path: base, cli_sha256: hash(await read(base)), prefix_path: prefix, tree_sha256: (await tree(prefix, Number.MAX_SAFE_INTEGER, true)).digest, artifact_sha256: hash('installed for this journey'), package_version: '0.2.3', pi_version: '1.4.0'};
const campaigns = new Map();

/** `hold` never answers a work item, so that the campaign keeps running until it is cancelled. */
async function create(id, hold) {
  const entry = {id, runs: 0, held: 0, session: 0, active: null, seen: new Map()};
  const endpoint = await listen(async (request, response) => {
    const value = await body(request), tools = value.tools ?? [], asked = JSON.stringify(value.messages.at(-1));
    const session = asked.includes('session question');
    if (session) entry.session++;
    // The broker counts every request, also one that is held. The optimizer compares its count with the run's own.
    else assert.equal(await entry.active.broker.infer(entry.active.request, tools.length ? 'target' : 'proposal', entry.active.campaign), true);
    if (hold && !session) { entry.held++; response.writeHead(200, {'content-type': 'text/event-stream'}); response.write(': held\n\n'); return; }
    const system = JSON.stringify(value.messages[0]);
    if (!session) entry.seen.set(entry.active.work, system);
    const delta = session ? {role: 'assistant', content: 'SESSION_ANSWER'} : !tools.length ? {role: 'assistant', content: JSON.stringify({instruction_text: guidance[entry.active.work], tools: ['read'], assets: [], rationale: 'Observed contrast.'})} :
      value.messages.at(-1).role === 'tool' ? {role: 'assistant', content: 'finished'} : {role: 'assistant', tool_calls: [{index: 0, id: 'call', type: 'function', function: {name: 'read', arguments: '{"path":"input.txt"}'}}]};
    response.writeHead(200, {'content-type': 'text/event-stream'});
    for (const [part, finish] of [[delta, null], [{}, delta.tool_calls ? 'tool_calls' : 'stop']]) response.write('data: ' + JSON.stringify({id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{index: 0, delta: part, finish_reason: finish}]}) + '\n\n');
    response.end('data: [DONE]\n\n');
  });
  const harness = await makeHarness(path.join(root, id), {...contracts, ...store}, {
    id, endpoint: endpoint + '/v1', sharedBase: actualBase, taskText: 'Name the bin of the valve.',
    evaluate: async deliverables => [true, (await read(path.join(deliverables, 'observed.txt'))).toString().includes(guidance.compose_proposal)],
    // What a container would do: the captured base command, with its mounted paths read as the host's.
    runWorker: async ({spec, signal, mounts, work, broker}) => {
      const original = await read(mounts['/request.json']), request = JSON.parse(original), workspace = mounts['/workspace'], file = path.join(root, id, 'translated', `${work}.json`);
      await write(file, original.toString().replace('"workspace":"/workspace"', '"workspace":' + JSON.stringify(workspace)));
      const argv = spec.args.slice(spec.args.indexOf(harness.campaign.execution.image_digest) + 2).map(arg => {
        if (arg === '/request.json') return file;
        const mount = Object.keys(mounts).find(key => arg === key || arg.startsWith(key + '/'));
        return mount ? mounts[mount] + arg.slice(mount.length) : arg;
      });
      const claim = [...harness.claims.values()].find(item => item.request_id === request.request_id);
      entry.active = {work, broker, request: request.request_id, campaign: claim.campaign_digest};
      const result = await lifecycle.runProcess({...spec, executable: process.execPath, args: argv, cwd: workspace}, signal);
      if (entry.seen.has(work) && request.expected_mode === 'agent') await write(path.join(workspace, 'observed.txt'), entry.seen.get(work));
      return result;
    },
  });
  const deps = {...harness.deps, now: () => performance.now(), runProcess: (spec, signal, cleanup) => spec.args[0] === base ? lifecycle.runProcess(spec, signal, cleanup) : harness.deps.runProcess(spec, signal)};
  Object.assign(entry, {harness, deps, dir: path.join(root, `${id}-campaign`)});
  campaigns.set(entry.dir, entry);
  return entry;
}

const control = await listen(async (request, response) => {
  const done = value => response.end(JSON.stringify(value) + '\n');
  if (request.url === '/state') { done(Object.fromEntries([...campaigns.values()].map(({id, runs, held, session, seen}) => [id, {runs, held, session, works: [...seen.keys()]}]))); return; }
  const {campaign, approval} = await body(request), entry = campaigns.get(campaign), controller = new AbortController();
  // The answer to `run` is still sent, once the cancelled campaign has closed.
  if (request.url === '/cancel') { entry.cancel(); done({}); return; }
  entry.runs++; entry.cancel = () => controller.abort();
  try { const result = await method.runCampaign(campaign, approval, {...entry.deps, signal: controller.signal}); done({code: result.exit, stdout: contracts.canonical(result) + '\n', stderr: ''}); }
  catch (error) { done({code: 2, stdout: '', stderr: JSON.stringify({code: error.code ?? 'IO_ERROR', message: error.message}) + '\n'}); }
});

const bin = path.join(root, 'millforge-optimize');
await fs.writeFile(bin, `#!${process.execPath}
const args = process.argv.slice(2), at = name => args[args.indexOf(name) + 1];
if (args[0] !== 'run') process.exitCode = await (await import(${JSON.stringify(pathToFileURL(optimizer).href)})).main(args);
else {
  const ask = url => fetch(${JSON.stringify(control)} + url, {method: 'POST', body: JSON.stringify({campaign: at('--campaign'), approval: at('--approval')})});
  process.on('SIGTERM', () => void ask('/cancel'));
  const {code, stdout, stderr} = await (await ask('/run')).json();
  process.stdout.write(stdout); process.stderr.write(stderr); process.exitCode = code;
}
`, {mode: 0o755});

// One named `declined` has already finished when it is opened.
const created = await Promise.all(names.map(name => create(name, !['journey', 'declined'].includes(name))));
const declined = created.find(({id}) => id === 'declined'), loaded = declined && await store.prepareCampaign(declined.harness.author, declined.dir, base, declined.deps);
const finished = declined && method.runCampaign(loaded.dir, await declined.harness.approve(loaded), declined.deps).then(result => ({exit: result.exit, recommendation: result.report?.recommendation ?? null}));
process.stdout.write(JSON.stringify({bin, control, campaigns: Object.fromEntries(created.map(({id, harness, dir}) => [id, {author: harness.author, dir, profile: path.join(harness.root, 'baseline'), destination: harness.campaign.adoption_destination}]))}) + '\n');
if (finished) process.stdout.write(JSON.stringify(await finished) + '\n');
