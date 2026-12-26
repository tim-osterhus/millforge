/** Check the installed Pi packages before anything loads them. This module never imports Pi. */
import {createHash} from 'node:crypto';
import {lstatSync, readdirSync, readFileSync} from 'node:fs';
import * as fs from 'node:fs/promises';
import {findPackageJSON} from 'node:module';
import * as path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {
  type Json, type Obj, type Profile, type RuntimeEvidence, MillforgeError, canonical, choice, digest, exact, list, object,
  parseJson, refuse, relative, sourcePin, text, uniqueStrings,
} from './contracts.js';
import {type CatalogBinding, exactVersion, hasChecks, trialOrigin} from './contracts-v8.js';
import {conformanceSuite, defaultPi, millforgeVersion, piVersion} from './versions.js';

const scope = '@earendil-works/';
const entryPackages = [scope + 'pi-ai', scope + 'pi-coding-agent'];
const entryPoints = [
  ...entryPackages,
  ...['anthropic-messages', 'openai-completions', 'openai-responses'].map(api => `${scope}pi-ai/api/${api}`),
];
const trialKey = 'MILLFORGE_CONFORMANCE_KEY', trialSecret = 'synthetic-conformance-key';
const recheck = 'Check and select this installation again, or reinstall the default.';

export interface Component {path: string; stat_sha256: string}
export interface RuntimeAdmission {
  evidence: RuntimeEvidence;
  /** Where the components live and what their files looked like when they were checked. */
  root: string;
  components: Component[];
}
export interface RuntimeNeed {
  /** Capabilities the launch will use. Names outside the check suite only ever run on the default. */
  capabilities: readonly string[];
  /** Exact Pi version fixed by the profile, or null for a portable profile without a pin. */
  pi_version: string | null;
  portable: boolean;
  credential_env: string | null;
  catalog?: {provider: string; api: string; id: string; expected: CatalogBinding};
}
interface PiPackage {name: string; version: string; dir: string}

const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
const byPath = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

/** Every file of one package, sorted. Its nested packages are separate packages. */
function files(root: string, rel = ''): string[] {
  return readdirSync(path.join(root, rel), {withFileTypes: true}).flatMap(entry => {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (child === 'node_modules') return [];
    return entry.isDirectory() ? files(root, child) : [child];
  }).sort(byPath);
}

/** Digest the files that Node can load from one package. */
export function packageDigest(dir: string): string {
  const total = createHash('sha256');
  for (const rel of files(dir).filter(name => /\.(?:js|mjs|cjs|json|node|wasm)$/.test(name))) {
    total.update(`${rel}\0${sha256(readFileSync(path.join(dir, rel)))}\n`);
  }
  return total.digest('hex');
}

/** Describe a file or tree by metadata alone. Any write, replacement or permission change alters it. */
function statDigest(root: string, rel: string): string {
  const total = createHash('sha256');
  const visit = (item: string): void => {
    const st = lstatSync(path.join(root, item), {bigint: true});
    total.update(`${item}\0${st.mode} ${st.size} ${st.ino} ${st.mtimeNs} ${st.ctimeNs}\n`);
    if (st.isDirectory()) for (const name of readdirSync(path.join(root, item)).sort(byPath)) visit(`${item}/${name}`);
  };
  visit(rel);
  return total.digest('hex');
}

/** One component per installed package, plus the project files that decided the installation. */
function componentPaths(project: string): string[] {
  const found = readdirSync(path.join(project, 'node_modules')).flatMap(name => name.startsWith('@')
    ? readdirSync(path.join(project, 'node_modules', name)).map(child => `node_modules/${name}/${child}`)
    : [`node_modules/${name}`]);
  return ['package.json', 'package-lock.json', ...found].sort(byPath);
}

/** Snapshot a whole npm project. The external checker saves this as part of a selection. */
export function projectSnapshot(project: string): Component[] {
  return componentPaths(project).map(item => ({path: item, stat_sha256: statDigest(project, item)}));
}

async function manifestOf(file: string): Promise<Obj> {
  return object(parseJson(await fs.readFile(file)));
}

/** Follow every Pi package from the module that imports it, starting with Millforge itself. */
async function piGraph(): Promise<PiPackage[]> {
  const found = new Map<string, PiPackage>();
  const queue = entryPackages.map(name => ({name, from: import.meta.url, optional: false}));
  for (let next = queue.shift(); next; next = queue.shift()) {
    const {name, from, optional} = next;
    let file: string | undefined;
    try { file = findPackageJSON(name, from); } catch { /* Reported below with the package name. */ }
    // npm leaves out optional packages that belong to another platform.
    if (!file && optional) continue;
    if (!file) refuse(`${name} is not installed. Reinstall Millforge in a new prefix.`, 'RUNTIME_DRIFT');
    file = await fs.realpath(file);
    const dir = path.dirname(file), seen = found.get(name);
    if (seen) {
      if (seen.dir !== dir) refuse(`${name} is installed twice. Reinstall with one matched set of Pi packages.`, 'RUNTIME_DRIFT');
      continue;
    }
    const manifest = await manifestOf(file);
    if (manifest.name !== name) refuse(`${name} resolves to another package. Reinstall Millforge in a new prefix.`, 'RUNTIME_DRIFT');
    found.set(name, {name, version: exactVersion(manifest.version), dir});
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const dependency of Object.keys(object(manifest[field] ?? {}))) {
        if (dependency.startsWith(scope)) queue.push({name: dependency, from: pathToFileURL(file).href, optional: field === 'optionalDependencies'});
      }
    }
  }
  const packages = [...found.values()].sort((a, b) => byPath(a.name, b.name));
  const version = found.get(scope + 'pi-coding-agent')!.version;
  const mixed = packages.find(item => item.version !== version);
  if (mixed) refuse(`${mixed.name} ${mixed.version} does not match Pi ${version}. Reinstall with one matched set of Pi packages.`, 'RUNTIME_DRIFT');
  for (const specifier of entryPoints) {
    const owner = specifier.startsWith(scope + 'pi-ai') ? scope + 'pi-ai' : specifier;
    let inside = false;
    try {
      const file = await fs.realpath(fileURLToPath(import.meta.resolve(specifier)));
      inside = file.startsWith(found.get(owner)!.dir + path.sep);
    } catch { /* A missing export is reported like a misplaced one. */ }
    if (!inside) refuse(`${specifier} is not provided by this Pi ${version} installation.`, 'RUNTIME_DRIFT');
  }
  return packages;
}

const catalogFile = (packageDir: string, provider: string): string => {
  if (!/^[a-z0-9-]+$/.test(provider)) refuse('catalog provider is unavailable', 'UNSUPPORTED_CAPABILITY');
  return path.join(packageDir, 'dist', 'providers', 'data', provider + '.json');
};

/** Identify one catalog model from the installed package data. No SDK code runs. */
export async function readCatalogBinding(provider: string, api: string, id: string, packageDir?: string): Promise<CatalogBinding> {
  const dir = packageDir ?? path.dirname(findPackageJSON(scope + 'pi-ai', import.meta.url) ??
    refuse('Pi catalog is not installed', 'UNSUPPORTED_CAPABILITY'));
  let raw: Buffer;
  try { raw = await fs.readFile(catalogFile(dir, provider)); }
  catch (error) {
    if (error instanceof MillforgeError) throw error;
    return refuse(`the installed Pi has no catalog for ${provider}`, 'UNSUPPORTED_CAPABILITY');
  }
  const models = Object.entries(object(object(parseJson(raw))[api] ?? {}))
    .filter(([key, value]) => key === `chat:${id}` && object(value).id === id);
  if (models.length !== 1) refuse(`the installed Pi catalog has no ${provider} model ${id} for ${api}`, 'UNSUPPORTED_CAPABILITY');
  return {catalog_sha256: sha256(raw), model_sha256: sha256(canonical(models[0]![1]))};
}

/** Describe what a profile needs from the SDK. */
export function runtimeNeed(profile: Profile): RuntimeNeed {
  if (profile.schema === 'millforge-profile/v7' || profile.schema === 'millforge-profile/v8') {
    const {model} = profile, expected = model.metadata.snapshot;
    return {capabilities: profile.runtime.requires, pi_version: profile.runtime.pi_version ?? null, portable: true,
      credential_env: model.auth.kind === 'env' ? model.auth.name : null,
      ...(expected ? {catalog: {provider: model.provider, api: model.api, id: model.id, expected}} : {})};
  }
  return {capabilities: [], pi_version: profile.runtime.pi_version, portable: false, credential_env: null};
}

/** Auth commands and the optimizer are qualified on the default SDK only. */
export const defaultOnly = (feature: string): RuntimeNeed =>
  ({capabilities: [feature], pi_version: null, portable: false, credential_env: null});

interface Recipe {
  millforge: {version: string; files_sha256: string};
  pi: {version: string; source_commit: string; packages: {name: string; version: string; sha256: string}[]};
  project: {manifest_sha256: string; lock_sha256: string; tree_sha256: string};
  environment: {node: string; platform: string; arch: string};
  capabilities: string[];
}

function suiteMatches(value: unknown, record: string): void {
  if (canonical(exact(value, ['id', 'sha256'])) !== canonical({id: conformanceSuite.id, sha256: conformanceSuite.sha256})) {
    refuse(`${record} does not come from the check suite for Millforge ${millforgeVersion}.`, 'RUNTIME_UNAPPROVED');
  }
}

function readRecipe(raw: Buffer): Recipe {
  const recipe = exact(parseJson(raw), ['schema', 'millforge', 'pi', 'project', 'environment', 'capabilities', 'suite']);
  if (recipe.schema !== 'millforge-runtime-recipe/v1') refuse('unsupported recipe schema', 'UNSUPPORTED_VERSION');
  const base = exact(recipe.millforge, ['version', 'artifact_sha256', 'files_sha256']);
  exactVersion(base.version); digest(base.artifact_sha256); digest(base.files_sha256);
  const pi = exact(recipe.pi, ['version', 'source_commit', 'packages']);
  exactVersion(pi.version);
  if (typeof pi.source_commit !== 'string' || !/^[a-f0-9]{40}$/.test(pi.source_commit)) refuse('full Pi source commit required');
  for (const item of list(pi.packages, 64)) {
    const entry = exact(item, ['name', 'version', 'integrity', 'sha256']);
    text(entry.name, 128, 'Pi package name', false); exactVersion(entry.version); digest(entry.sha256);
    if (typeof entry.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity)) refuse('SHA-512 package integrity required');
    delete entry.integrity;
  }
  const project = exact(recipe.project, ['manifest_sha256', 'lock_sha256', 'tree_sha256']);
  for (const item of Object.values(project)) digest(item);
  const environment = exact(recipe.environment, ['node', 'platform', 'arch']);
  for (const item of Object.values(environment)) text(item, 128, 'environment', false);
  uniqueStrings(recipe.capabilities, 32, item => text(item, 64, 'capability', false));
  suiteMatches(recipe.suite, 'The recipe');
  return recipe as unknown as Recipe;
}

/** Read one approval file. A missing or malformed file means there is no approval. */
async function approvalFile<T>(state: string, name: string, version: string, read: (raw: Buffer) => T): Promise<{value: T; sha256: string}> {
  let raw: Buffer;
  try { raw = await fs.readFile(path.join(state, name)); }
  catch {
    return refuse(`Pi ${version} is not approved here. ${path.join(state, name)} is missing. Check and select this installation, or use the default one.`,
      'RUNTIME_UNAPPROVED');
  }
  try { return {value: read(raw), sha256: sha256(raw)}; }
  catch (error) {
    if (error instanceof MillforgeError && error.code === 'RUNTIME_UNAPPROVED') throw error;
    return refuse(`${path.join(state, name)} is not a valid approval file. Check and select this installation again.`, 'RUNTIME_UNAPPROVED');
  }
}

/** Compare the recipe with everything that can be checked without reading the whole tree. */
function matchRecipe(recipe: Recipe, packages: PiPackage[], millforge: string): void {
  if (recipe.millforge.version !== millforgeVersion || recipe.millforge.files_sha256 !== millforge) {
    refuse(`The installed Millforge files differ from the approved recipe. ${recheck}`, 'RUNTIME_DRIFT');
  }
  for (const [key, actual] of [['node', process.versions.node], ['platform', process.platform], ['arch', process.arch]] as const) {
    if (recipe.environment[key] !== actual) {
      refuse(`This installation was approved for ${key} ${recipe.environment[key]}, not ${actual}. Check and select it again.`, 'RUNTIME_DRIFT');
    }
  }
  const expected = recipe.pi.packages.map(item => `${item.name}@${item.version}`);
  const actual = packages.map(item => `${item.name}@${item.version}`);
  if (canonical(expected) !== canonical(actual)) refuse(`The installed Pi packages differ from the approved recipe. ${recheck}`, 'RUNTIME_DRIFT');
}

/** The operator's selection: which capabilities passed, and what every component looked like then. */
async function readSelection(project: string, version: string, recipe: {value: Recipe; sha256: string}) {
  const state = path.join(project, 'millforge-runtime');
  const conformance = await approvalFile(state, 'conformance.json', version, raw => {
    const report = exact(parseJson(raw), ['schema', 'recipe_sha256', 'suite', 'started_at', 'ended_at', 'observed', 'checks']);
    if (report.schema !== 'millforge-runtime-conformance/v1') refuse('unsupported conformance schema');
    suiteMatches(report.suite, 'The conformance report');
    const passed = new Set<string>();
    for (const item of list(report.checks, 128)) {
      const check = exact(item, ['id', 'status', 'detail']);
      if (choice(check.status, ['passed', 'failed', 'unavailable']) === 'passed') passed.add(text(check.id, 64, 'check', false));
    }
    return {recipe: digest(report.recipe_sha256), passed};
  });
  const selection = await approvalFile(state, 'selection.json', version, raw => {
    const saved = exact(parseJson(raw), ['schema', 'recipe_sha256', 'conformance_sha256', 'capabilities', 'selected_at', 'components']);
    if (saved.schema !== 'millforge-runtime-selection/v1') refuse('unsupported selection schema');
    const components = list(saved.components, 20000).map(item => {
      const entry = exact(item, ['path', 'stat_sha256']);
      return {path: relative(entry.path), stat_sha256: digest(entry.stat_sha256)};
    });
    return {recipe: digest(saved.recipe_sha256), conformance: digest(saved.conformance_sha256), components,
      capabilities: uniqueStrings(saved.capabilities, 32, item => text(item, 64, 'capability', false))};
  });
  if (conformance.value.recipe !== recipe.sha256 || selection.value.recipe !== recipe.sha256 ||
      selection.value.conformance !== conformance.sha256) {
    refuse('The recipe, conformance report and selection do not belong together. Check and select this installation again.', 'RUNTIME_UNAPPROVED');
  }
  for (const name of selection.value.capabilities) {
    const checks = (conformanceSuite.checks as Readonly<Record<string, readonly string[]>>)[name];
    if (!checks || !recipe.value.capabilities.includes(name) || checks.some(check => !conformance.value.passed.has(check))) {
      refuse(`${name} was selected without its required checks. Check and select this installation again.`, 'RUNTIME_UNAPPROVED');
    }
  }
  return {conformance, selection};
}

/** Refuse if a component changed since it was checked. This reads metadata only. */
export function recheckRuntime({root, components}: Pick<RuntimeAdmission, 'root' | 'components'>): void {
  for (const component of components) {
    let actual: string | undefined;
    try { actual = statDigest(root, component.path); } catch { /* A missing component changed too. */ }
    if (actual !== component.stat_sha256) refuse(`${component.path} changed after it was checked. ${recheck}`, 'RUNTIME_DRIFT');
  }
}

/** Decide whether this installation may load Pi for the requested work. */
export async function admitRuntime(need: RuntimeNeed, env: NodeJS.ProcessEnv): Promise<RuntimeAdmission> {
  const trial = env.MILLFORGE_RUNTIME_TRIAL;
  if (trial !== undefined) {
    if (!trialOrigin.test(trial)) refuse('MILLFORGE_RUNTIME_TRIAL must name a loopback origin');
    if (!need.portable) refuse('A runtime trial accepts only portable profiles.', 'UNSUPPORTED_CAPABILITY');
    // This also keeps stored OAuth connections out of a trial.
    const unchecked = need.capabilities.find(name => !hasChecks(name));
    if (unchecked) refuse(`A runtime trial cannot use ${unchecked}.`, 'UNSUPPORTED_CAPABILITY');
    if (need.credential_env !== null && (need.credential_env !== trialKey || env[trialKey] !== trialSecret)) {
      refuse(`A runtime trial accepts only the synthetic ${trialKey}.`, 'AUTH_UNAVAILABLE');
    }
  }
  const own = await fs.realpath(path.dirname(findPackageJSON(import.meta.url)!));
  const millforge = packageDigest(path.join(own, 'dist', 'node', 'src'));
  const packages = await piGraph();
  const version = packages[0]!.version;
  if (need.pi_version !== null && need.pi_version !== version) {
    refuse(`This profile needs Pi ${need.pi_version}, but this installation has Pi ${version}. Use the matching Millforge installation.`, 'UNSUPPORTED_VERSION');
  }

  const isDefault = version === piVersion;
  let measured: {name: string; version: string; sha256: string}[], sourceCommit: string;
  let approval: RuntimeEvidence['approval'] = null, capabilities = [...need.capabilities];
  let root = path.parse(own).root, components: Component[];
  // Take the metadata snapshot before reading contents, so a later write cannot pass both checks.
  const measure = (snapshot = true) => {
    if (snapshot) components = [path.join(own, 'dist', 'node', 'src'), ...packages.map(item => item.dir)].map(dir => {
      const rel = path.relative(root, dir).split(path.sep).join('/');
      return {path: rel, stat_sha256: statDigest(root, rel)};
    });
    return packages.map(item => ({name: item.name, version: item.version, sha256: packageDigest(item.dir)}));
  };

  if (isDefault) {
    measured = measure();
    const changed = measured.find(item => (defaultPi as Readonly<Record<string, string>>)[item.name] !== item.sha256);
    if (changed || measured.length !== Object.keys(defaultPi).length) {
      refuse(`${changed?.name ?? 'The Pi package set'} does not match the released Pi ${piVersion} files. Reinstall Millforge in a new prefix.`, 'RUNTIME_DRIFT');
    }
    sourceCommit = sourcePin;
  } else {
    if (!need.portable) {
      refuse(`${need.capabilities[0] ?? 'This profile'} runs only on the default Pi ${piVersion} installation.`, 'UNSUPPORTED_CAPABILITY');
    }
    const project = path.resolve(own, '..', '..', '..');
    if (path.join(project, 'node_modules', '@millrace-ai', 'millforge') !== own) {
      refuse(`Pi ${version} needs its own npm project with Millforge installed as a dependency.`, 'RUNTIME_UNAPPROVED');
    }
    const outside = packages.find(item => !item.dir.startsWith(path.join(project, 'node_modules') + path.sep));
    if (outside) refuse(`${outside.name} resolves outside this npm project. Reinstall with one matched set of Pi packages.`, 'RUNTIME_DRIFT');
    const recipe = await approvalFile(path.join(project, 'millforge-runtime'), 'recipe.json', version, readRecipe);
    matchRecipe(recipe.value, packages, millforge);
    sourceCommit = recipe.value.pi.source_commit;
    if (trial !== undefined) {
      measured = measure();
    } else {
      const {conformance, selection} = await readSelection(project, version, recipe);
      ({components, capabilities} = selection.value);
      root = project;
      const extra = componentPaths(project).find(name => !components.some(item => item.path === name));
      if (extra) refuse(`${extra} was added after approval. ${recheck}`, 'RUNTIME_DRIFT');
      recheckRuntime({root, components});
      measured = measure(false);
      approval = {recipe_sha256: recipe.sha256, conformance_sha256: conformance.sha256, selection_sha256: selection.sha256,
        lock_sha256: recipe.value.project.lock_sha256, tree_sha256: recipe.value.project.tree_sha256};
    }
    if (canonical(measured as unknown as Json) !== canonical(recipe.value.pi.packages as unknown as Json)) {
      refuse(`The installed Pi files differ from the recipe. ${recheck}`, 'RUNTIME_DRIFT');
    }
    for (const [name, expected] of [['package.json', recipe.value.project.manifest_sha256], ['package-lock.json', recipe.value.project.lock_sha256]] as const) {
      if (sha256(await fs.readFile(path.join(project, name))) !== expected) refuse(`${name} differs from the recipe. ${recheck}`, 'RUNTIME_DRIFT');
    }
  }
  const missing = need.capabilities.find(name => !capabilities.includes(name) || !isDefault && !hasChecks(name));
  if (missing) refuse(`${missing} is not approved for Pi ${version}. Use the default installation for it.`, 'UNSUPPORTED_CAPABILITY');

  let catalog: CatalogBinding | null = null;
  if (need.catalog) {
    const {provider, api, id, expected} = need.catalog;
    try { catalog = await readCatalogBinding(provider, api, id, packages.find(item => item.name === scope + 'pi-ai')!.dir); }
    catch (error) { if (!(error instanceof MillforgeError)) throw error; }
    if (!catalog || canonical(catalog) !== canonical(expected)) {
      refuse(`The installed catalog entry for ${provider}/${id} differs from this profile's snapshot. Review it with millforge profile recatalog.`, 'CATALOG_DRIFT');
    }
  }
  return {root, components: components!,
    evidence: {state: trial !== undefined ? 'trial' : isDefault ? 'default' : 'approved', millforge_sha256: millforge,
      pi: {version, source_commit: sourceCommit, packages: measured}, capabilities: [...capabilities].sort(), approval, catalog, trial_origin: trial ?? null}};
}

/** In a trial, model requests keep their selected URL in the records but only ever reach the loopback peer. */
export function trialFetch(origin: string): typeof globalThis.fetch {
  return async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return globalThis.fetch(origin + url.pathname + url.search, {...init, redirect: 'error'});
  };
}
