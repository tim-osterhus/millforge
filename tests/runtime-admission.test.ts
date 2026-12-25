/**
 * Admission against small fake SDK packages. Their modules throw when loaded, so every
 * accepted case also shows that admission never runs SDK code. These are not real Pi versions.
 */
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {cp, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import * as path from 'node:path';
import {pathToFileURL} from 'node:url';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {type Obj, type Profile, canonical} from '../src/contracts.js';
import {createProfile} from '../src/profile.js';
import {type RuntimeAdmission, type RuntimeNeed, admitRuntime, defaultOnly, runtimeNeed} from '../src/runtime-admission.js';
import {conformanceSuite, millforgeVersion} from '../src/versions.js';

// Each case starts several Node processes.
vi.setConfig({testTimeout: 60_000});

const version = '9.8.7', source = 'c'.repeat(40);
const base = 'node_modules/@millrace-ai/millforge', scope = '@earendil-works/';
const sha = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const catalog = {'openai-completions': {'chat:one': {id: 'one', baseUrl: 'https://example.invalid/v1'}}};
const portable: RuntimeNeed = {capabilities: ['agent', 'openai-completions'], pi_version: null, portable: true, credential_env: null};
const roots: string[] = [];
async function temporary(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'millforge-admission-')));
  roots.push(root);
  return root;
}
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, {recursive: true, force: true}); });

async function sdkPackage(project: string, name: string, dependencies: string[], at = `node_modules/${scope}${name}`, over: Obj = {}) {
  const dir = path.join(project, at), throws = 'throw new Error("SDK code was loaded");\n';
  await mkdir(path.join(dir, 'dist/api'), {recursive: true});
  await writeFile(path.join(dir, 'dist/index.js'), throws);
  for (const api of ['anthropic-messages', 'openai-completions', 'openai-responses']) await writeFile(path.join(dir, `dist/api/${api}.js`), throws);
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({name: scope + name, version, type: 'module',
    exports: {'.': './dist/index.js', './api/*': './dist/api/*.js'},
    dependencies: Object.fromEntries(dependencies.map(item => [scope + item, version])), ...over}));
  if (name === 'pi-ai') {
    await mkdir(path.join(dir, 'dist/providers/data'), {recursive: true});
    await writeFile(path.join(dir, 'dist/providers/data/example.json'), JSON.stringify(catalog));
  }
}

/** One npm project holding the built Millforge files and three fake SDK packages. */
async function project(): Promise<string> {
  const root = path.join(await temporary(), 'project');
  await mkdir(path.join(root, base, 'dist/node'), {recursive: true});
  await cp(path.resolve('dist/node/src'), path.join(root, base, 'dist/node/src'), {recursive: true});
  await cp(path.resolve('package.json'), path.join(root, base, 'package.json'));
  await sdkPackage(root, 'pi-telemetry', []);
  await sdkPackage(root, 'pi-ai', ['pi-telemetry']);
  await sdkPackage(root, 'pi-coding-agent', ['pi-ai']);
  await writeFile(path.join(root, 'package.json'), '{}');
  await writeFile(path.join(root, 'package-lock.json'), '{}');
  return root;
}
function inside<T>(root: string, body: string): T {
  const built = pathToFileURL(path.join(root, base, 'dist/node/src/runtime-admission.js')).href;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `import * as module from ${JSON.stringify(built)}; ${body}`], {encoding: 'utf8'})) as T;
}
type Outcome = {admitted: RuntimeAdmission} | {code: string; message: string};
const admit = (root: string, need: RuntimeNeed = portable, env: Record<string, string> = {}): Outcome => inside(root,
  `const out = await module.admitRuntime(${JSON.stringify(need)}, ${JSON.stringify(env)}).then(admitted => ({admitted}), ({code, message}) => ({code, message})); console.log(JSON.stringify(out));`);

interface Approval {
  recipe?: (value: Obj) => void;
  conformance?: (value: Obj) => void;
  selection?: (value: Obj) => void;
}
/** Write approval files that match the project, then let a test change one before the next is bound to it. */
async function approve(root: string, change: Approval = {}): Promise<void> {
  const {packages, files, components} = inside<{packages: Obj[]; files: string; components: Obj[]}>(root, `
    const packages = ['pi-ai', 'pi-coding-agent', 'pi-telemetry'].map(name => ({name: '${scope}' + name, version: '${version}',
      integrity: 'sha512-' + 'A'.repeat(86) + '==', sha256: module.packageDigest(${JSON.stringify(root)} + '/node_modules/${scope}' + name)}));
    console.log(JSON.stringify({packages, files: module.packageDigest(${JSON.stringify(path.join(root, base, 'dist/node/src'))}), components: module.projectSnapshot(${JSON.stringify(root)})}));`);
  const dir = path.join(root, 'millforge-runtime'), zero = '0'.repeat(64), suite = {id: conformanceSuite.id, sha256: conformanceSuite.sha256};
  await mkdir(dir);
  const save = async (name: keyof Approval, value: Obj): Promise<string> => {
    change[name]?.(value);
    const raw = JSON.stringify(value);
    await writeFile(path.join(dir, `${name}.json`), raw);
    return sha(raw);
  };
  const environment = {node: process.versions.node, platform: process.platform, arch: process.arch};
  const capabilities = ['agent', 'openai-completions', 'pinned-catalog', 'tui'];
  const recipe_sha256 = await save('recipe', {schema: 'millforge-runtime-recipe/v1',
    millforge: {version: millforgeVersion, artifact_sha256: zero, files_sha256: files}, pi: {version, source_commit: source, packages},
    project: {manifest_sha256: sha('{}'), lock_sha256: sha('{}'), tree_sha256: zero}, environment, capabilities, suite});
  const passed = [...new Set(capabilities.flatMap(name => conformanceSuite.checks[name as keyof typeof conformanceSuite.checks]))];
  const conformance_sha256 = await save('conformance', {schema: 'millforge-runtime-conformance/v1', recipe_sha256, suite,
    started_at: '2026-01-01T00:00:00.000Z', ended_at: '2026-01-01T00:01:00.000Z', observed: {pi_version: version, ...environment},
    checks: passed.map(id => ({id, status: 'passed', detail: ''}))});
  await save('selection', {schema: 'millforge-runtime-selection/v1', recipe_sha256, conformance_sha256, capabilities,
    selected_at: '2026-01-01T00:02:00.000Z', components});
}

describe('the default installation', () => {
  it('needs no approval and measures every Pi package', async () => {
    const dir = path.join(await temporary(), 'profile'), {profile} = await createProfile(dir, 'profiles/agent/profile.json');
    const {evidence, components} = await admitRuntime(runtimeNeed(profile), {});
    expect(evidence).toMatchObject({state: 'default', approval: null, catalog: null, pi: {version: '1.4.0'}});
    expect(evidence.pi.packages).toHaveLength(7);
    expect(components).toHaveLength(8);
  });
});

describe('an alternate installation', () => {
  it('is admitted from its own approval files without loading the SDK', async () => {
    const root = await project();
    await approve(root);
    const outcome = admit(root);
    expect(outcome).toMatchObject({admitted: {root, evidence: {state: 'approved', capabilities: ['agent', 'openai-completions', 'pinned-catalog', 'tui'],
      pi: {version, source_commit: source}, catalog: null}}});
  });

  it('refuses without approval, and says which file is missing', async () => {
    const root = await project();
    expect(admit(root)).toMatchObject({code: 'RUNTIME_UNAPPROVED', message: expect.stringContaining('recipe.json')});
    await approve(root);
    for (const name of ['selection', 'conformance']) {
      await rm(path.join(root, 'millforge-runtime', `${name}.json`));
      expect(admit(root)).toMatchObject({code: 'RUNTIME_UNAPPROVED', message: expect.stringContaining(`${name}.json`)});
    }
  });

  it.each<[string, Approval]>([
    ['a recipe for another suite', {recipe: value => { value.suite = {id: conformanceSuite.id, sha256: 'e'.repeat(64)}; }}],
    ['a report for another suite', {conformance: value => { value.suite = {id: 'other', sha256: conformanceSuite.sha256}; }}],
    ['a report about another recipe', {conformance: value => { value.recipe_sha256 = 'e'.repeat(64); }}],
    ['a selection of another report', {selection: value => { value.conformance_sha256 = 'e'.repeat(64); }}],
    ['a failed check', {conformance: value => { (value.checks as Obj[])[3]!.status = 'failed'; }}],
    ['an unavailable check', {conformance: value => { (value.checks as Obj[])[3]!.status = 'unavailable'; }}],
    ['a missing check', {conformance: value => { (value.checks as Obj[]).pop(); }}],
    ['a capability outside the recipe', {recipe: value => { value.capabilities = ['agent', 'openai-completions']; }}],
    ['a capability without checks', {recipe: value => { (value.capabilities as string[]).push('oauth'); }, selection: value => { (value.capabilities as string[]).push('oauth'); }}],
    ['an unknown field', {selection: value => { value.force = true; }}],
  ])('refuses %s', async (_name, change) => {
    const root = await project();
    await approve(root, change);
    expect(admit(root)).toMatchObject({code: 'RUNTIME_UNAPPROVED'});
  });

  it.each<[string, Approval]>([
    ['another Node version', {recipe: value => { (value.environment as Obj).node = '1.0.0'; }}],
    ['another platform', {recipe: value => { (value.environment as Obj).platform = 'plan9'; }}],
    ['other Millforge files', {recipe: value => { (value.millforge as Obj).files_sha256 = 'e'.repeat(64); }}],
    ['another package set', {recipe: value => { ((value.pi as Obj).packages as Obj[]).pop(); }}],
    ['other Pi files', {recipe: value => { ((value.pi as Obj).packages as Obj[])[0]!.sha256 = 'e'.repeat(64); }}],
    ['another lock', {recipe: value => { (value.project as Obj).lock_sha256 = 'e'.repeat(64); }}],
  ])('refuses an approval for %s', async (_name, change) => {
    const root = await project();
    await approve(root, change);
    expect(admit(root)).toMatchObject({code: 'RUNTIME_DRIFT'});
  });

  it('refuses files that changed after approval, even with the same size and time', async () => {
    const root = await project(), target = path.join(root, 'node_modules', scope, 'pi-ai/dist/index.js');
    await approve(root);
    const {atimeMs, mtimeMs} = await stat(target);
    writeFileSync(target, readFileSync(target, 'utf8').replace('SDK', 'KDS'));
    await utimes(target, atimeMs / 1000, mtimeMs / 1000);
    expect(admit(root)).toMatchObject({code: 'RUNTIME_DRIFT', message: expect.stringContaining('pi-ai changed')});
  });

  it('refuses a changed lock and a new package', async () => {
    const root = await project();
    await approve(root);
    await mkdir(path.join(root, 'node_modules/extra'));
    expect(admit(root)).toMatchObject({code: 'RUNTIME_DRIFT', message: expect.stringContaining('extra was added')});
    await rm(path.join(root, 'node_modules/extra'), {recursive: true});
    await writeFile(path.join(root, 'package-lock.json'), '{"changed":true}');
    expect(admit(root)).toMatchObject({code: 'RUNTIME_DRIFT', message: expect.stringContaining('package-lock.json changed')});
  });

  it('needs no optional Pi package that npm left out', async () => {
    const root = await project();
    await sdkPackage(root, 'pi-telemetry', [], undefined, {optionalDependencies: {[scope + 'pi-other-platform']: version}});
    await approve(root);
    expect(admit(root)).toHaveProperty('admitted');
  });

  it('refuses a split, mixed, incomplete, renamed or outside package graph', async () => {
    const nested = `node_modules/${scope}pi-coding-agent/node_modules/${scope}pi-ai`;
    const cases: [string, string, (root: string) => Promise<unknown>][] = [
      ['RUNTIME_DRIFT', 'installed twice', root => sdkPackage(root, 'pi-ai', ['pi-telemetry'], nested)],
      ['RUNTIME_DRIFT', 'does not match Pi', root => sdkPackage(root, 'pi-telemetry', [], undefined, {version: '9.8.6'})],
      ['RUNTIME_DRIFT', 'is not installed', root => rm(path.join(root, 'node_modules', scope, 'pi-telemetry'), {recursive: true})],
      ['RUNTIME_DRIFT', 'another package', root => sdkPackage(root, 'pi-telemetry', [], undefined, {name: 'renamed'})],
      ['RUNTIME_DRIFT', 'pi-ai/api/anthropic-messages is not provided', root => sdkPackage(root, 'pi-ai', ['pi-telemetry'], undefined, {exports: {'.': './dist/index.js'}})],
      ['RUNTIME_DRIFT', 'outside this npm project', async root => {
        const from = path.join(root, 'node_modules', scope, 'pi-telemetry'), to = path.join(root, '..', 'pi-telemetry');
        await rename(from, to); await symlink(to, from);
      }],
    ];
    for (const [code, message, change] of cases) {
      const root = await project();
      await change(root);
      expect(admit(root)).toMatchObject({code, message: expect.stringContaining(message)});
    }
  });

  it('keeps other work on the default installation', async () => {
    const root = await project();
    await approve(root);
    const legacy: RuntimeNeed = {...portable, capabilities: [], portable: false, pi_version: '1.4.0'};
    expect(admit(root, legacy)).toMatchObject({code: 'UNSUPPORTED_VERSION'});
    expect(admit(root, {...portable, pi_version: '1.4.0'})).toMatchObject({code: 'UNSUPPORTED_VERSION'});
    expect(admit(root, {...portable, pi_version: version})).toHaveProperty('admitted');
    expect(admit(root, {...portable, capabilities: ['anthropic-messages']})).toMatchObject({code: 'UNSUPPORTED_CAPABILITY'});
    for (const feature of ['oauth', 'optimize']) expect(admit(root, defaultOnly(feature))).toMatchObject({code: 'UNSUPPORTED_CAPABILITY'});
  });

  it('compares a bound catalog entry with the installed data', async () => {
    const root = await project();
    await approve(root);
    const file = path.join(root, 'node_modules', scope, 'pi-ai/dist/providers/data/example.json');
    const expected = {catalog_sha256: sha(await readFile(file)), model_sha256: sha(canonical(catalog['openai-completions']['chat:one']))};
    const need: RuntimeNeed = {...portable, catalog: {provider: 'example', api: 'openai-completions', id: 'one', expected}};
    expect(admit(root, need)).toMatchObject({admitted: {evidence: {catalog: expected}}});
    for (const change of [{expected: {...expected, model_sha256: 'e'.repeat(64)}}, {id: 'two'}, {provider: 'absent'}]) {
      expect(admit(root, {...need, catalog: {...need.catalog!, ...change}})).toMatchObject({code: 'CATALOG_DRIFT'});
    }
  });
});

describe('a runtime trial', () => {
  const MILLFORGE_RUNTIME_TRIAL = 'http://127.0.0.1:4000';
  it('runs a reviewed recipe before its approval, without real credentials', async () => {
    const root = await project();
    expect(admit(root, portable, {MILLFORGE_RUNTIME_TRIAL})).toMatchObject({code: 'RUNTIME_UNAPPROVED'});
    await approve(root);
    await rm(path.join(root, 'millforge-runtime/selection.json'));
    expect(admit(root, portable, {MILLFORGE_RUNTIME_TRIAL})).toMatchObject({admitted: {evidence: {state: 'trial', approval: null, trial_origin: MILLFORGE_RUNTIME_TRIAL}}});
    expect(admit(root, {...portable, credential_env: 'OPENAI_API_KEY'}, {MILLFORGE_RUNTIME_TRIAL})).toMatchObject({code: 'AUTH_UNAVAILABLE'});
    const synthetic = {...portable, credential_env: 'MILLFORGE_CONFORMANCE_KEY'};
    expect(admit(root, synthetic, {MILLFORGE_RUNTIME_TRIAL, MILLFORGE_CONFORMANCE_KEY: 'a real key'})).toMatchObject({code: 'AUTH_UNAVAILABLE'});
    expect(admit(root, synthetic, {MILLFORGE_RUNTIME_TRIAL, MILLFORGE_CONFORMANCE_KEY: 'synthetic-conformance-key'})).toHaveProperty('admitted');
    expect(admit(root, {...portable, portable: false}, {MILLFORGE_RUNTIME_TRIAL})).toMatchObject({code: 'UNSUPPORTED_CAPABILITY'});
    for (const origin of ['http://127.0.0.1:4000/', 'http://localhost:4000', 'https://127.0.0.1:4000', 'http://127.0.0.1:4000@example.com', '']) {
      expect(admit(root, portable, {MILLFORGE_RUNTIME_TRIAL: origin})).toMatchObject({code: 'INVALID_INPUT'});
    }
  });
});

describe('a runtime trial on the default installation', () => {
  it('cannot use a stored OAuth connection', async () => {
    const need = {...portable, capabilities: ['agent', 'oauth', 'openai-responses']};
    await expect(admitRuntime(need, {MILLFORGE_RUNTIME_TRIAL: 'http://127.0.0.1:4000'})).rejects.toMatchObject({code: 'UNSUPPORTED_CAPABILITY'});
    await expect(admitRuntime(need, {})).resolves.toMatchObject({evidence: {state: 'default', trial_origin: null}});
  });
});

describe('the released check suite', () => {
  it('is pinned to the checker in this repository', async () => {
    const checker = await readFile('conformance/pi-runtime.mjs', 'utf8');
    expect(sha(checker)).toBe(conformanceSuite.sha256);
    const ids = new Set(Object.values(conformanceSuite.checks).flat());
    ids.delete('install.identity');
    for (const id of ids) expect(checker).toMatch(new RegExp(`(?:async )?'${id.replace('.', '\\.')}'(?::|\\(host\\))`));
  });
  it('derives a portable need from the profile alone', () => {
    const profile = {schema: 'millforge-profile/v7', runtime: {binding_version: 3, requires: ['agent', 'openai-completions']},
      model: {auth: {kind: 'env', name: 'KEY'}, metadata: {source: 'operator', overrides: {}}}} as unknown as Profile;
    expect(runtimeNeed(profile)).toEqual({...portable, credential_env: 'KEY'});
  });
});
