/** Loads the extensions a profile selected, and nothing else, through public Pi. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {AgentSession, ExtensionFactory, LoadExtensionsResult, ResourceLoader, ToolDefinition} from '@earendil-works/pi-coding-agent';
import {type Json, type Obj, canonical, object, refuse} from './contracts.js';
import {type DeclaredTool, type ExtensionId, type ProfileV8, deferredTools, extensionRecord, extensions, initialTools, sorted} from './contracts-v9.js';
import {hash} from './profile.js';

type Pi = typeof import('@earendil-works/pi-coding-agent');
const inlinePath = (id: ExtensionId): string => `<inline:${id}>`;
const same = (a: unknown, b: unknown): boolean => canonical(a as Json) === canonical(b as Json);

/** Each factory may register exactly what the profile contract lists for it. */
export function assertExtensions(result: LoadExtensionsResult, selected: readonly ExtensionId[]): LoadExtensionsResult {
  const changed = (what: string): never => refuse(`${what} differs from the reviewed extension`, 'UNSUPPORTED_CAPABILITY');
  if (result.errors.length || result.warnings?.length || !same(result.extensions.map(item => item.path), selected.map(inlinePath))) changed('extension set');
  result.extensions.forEach((item, index) => {
    const id = selected[index]!, expected = extensions[id];
    if (item.resolvedPath !== item.path || item.hidden || item.replaceable) changed(`${id} identity`);
    if (!same([...item.tools.keys()], expected.tools)) changed(`${id} tools`);
    if (!same([...item.handlers.keys()], expected.handlers)) changed(`${id} handlers`);
    if (!same([...item.commands.keys()], expected.commands)) changed(`${id} commands`);
    if (item.flags.size || item.shortcuts.size || item.messageRenderers.size || (item.toolRenderers?.length ?? 0) !== expected.renderers ||
        item.entryRenderers?.size || item.markdownTransformer) changed(`${id} registrations`);
  });
  const {pendingProviderRegistrations: a, pendingNativeProviderRegistrations: b, pendingVirtualModelRegistrations: c} = result.runtime;
  if (a.length || b.length || c.length) changed('model registration');
  return result;
}

/** A resource loader that holds only the selected factories. Its directory must stay empty, so Pi finds nothing else. */
export async function loadExtensions(pi: Pi, home: string, factories: ReadonlyMap<ExtensionId, ExtensionFactory>): Promise<Pick<ResourceLoader, 'getExtensions' | 'reload'>> {
  const root = path.join(home, 'extensions'), selected = [...factories.keys()];
  await fs.mkdir(root, {mode: 0o700});
  const settingsManager = pi.SettingsManager.inMemory({}, {projectTrusted: false});
  const loader = new pi.DefaultResourceLoader({cwd: root, agentDir: root, settingsManager, noExtensions: true, noSkills: true,
    noPromptTemplates: true, noThemes: true, noContextFiles: true, additionalExtensionPaths: [],
    extensionFactories: [...factories].map(([name, factory]) => ({name, factory})),
    extensionsOverride: result => assertExtensions(result, selected)});
  const reload = async (): Promise<void> => {
    await loader.reload();
    assertExtensions(loader.getExtensions(), selected);
    if (settingsManager.isProjectTrusted() || (await fs.readdir(root)).length) refuse('extension loading was not isolated', 'UNSUPPORTED_CAPABILITY');
  };
  await reload();
  return {getExtensions: () => loader.getExtensions(), reload};
}

/** The native definitions of the deferred tools. Only `tool_search` can declare them to the model. */
export function deferredDefinitions(pi: Pi, names: readonly string[], cwd: string): ToolDefinition[] {
  const factories = {read: pi.createReadToolDefinition, edit: pi.createEditToolDefinition, write: pi.createWriteToolDefinition,
    grep: pi.createGrepToolDefinition, find: pi.createFindToolDefinition, ls: pi.createLsToolDefinition};
  return names.map(name => {
    const create = factories[name as keyof typeof factories] as ((cwd: string) => unknown) | undefined;
    if (!create) refuse(`${name} cannot be deferred`, 'UNSUPPORTED_CAPABILITY');
    return {...create(cwd) as ToolDefinition, exposure: 'deferred'};
  });
}

function describe(session: AgentSession, name: string): DeclaredTool {
  const tool = session.getToolDefinition(name) ?? refuse(`${name} is not registered`, 'UNSUPPORTED_CAPABILITY');
  return {name, schema_sha256: hash(canonical(tool.parameters as Json)), description_sha256: hash(tool.description)};
}
/** Check the registry of a new session against the profile and describe it for the capture. */
export function extensionCapture(session: AgentSession, profile: ProfileV8): Obj {
  const initial = initialTools(profile), deferred = deferredTools(profile), all = session.getAllTools();
  const exposure = new Map(all.map(tool => [tool.name, tool.exposure]));
  if (!same(sorted(all.map(tool => tool.name)), sorted([...initial, ...deferred])) || !same(sorted(session.getActiveToolNames()), sorted(initial)) ||
      profile.tools.some(name => exposure.get(name) !== 'direct') || deferred.some(name => exposure.get(name) !== 'deferred')) {
    refuse('registered tools differ from the profile', 'UNSUPPORTED_CAPABILITY');
  }
  return {extensions: profile.capabilities.extensions.map(extensionRecord), deferred_tools: deferred.map(name => describe(session, name)) as unknown as Obj[]};
}

/**
 * Which tools the model may call. A search adds names, and they become callable once a request has declared them.
 * Pi already refuses undeclared names. This is the second check, at the point of execution.
 */
export class ToolExposure {
  private current: Set<string>;
  private next: Set<string>;
  private readonly hidden: Set<string>;
  constructor(profile: ProfileV8) {
    this.current = new Set(initialTools(profile));
    this.next = new Set(this.current);
    this.hidden = new Set(deferredTools(profile));
  }
  known(name: string): boolean { return this.next.has(name) || this.hidden.has(name); }
  declared(name: string): boolean { return this.current.has(name); }
  /** Check the tools of an outgoing request and make them callable. */
  request(names: readonly string[]): void {
    if (!same(sorted(names), sorted([...this.next]))) refuse('a request declares tools that the profile has not exposed', 'INCOMPATIBLE_ROUTE');
    this.current = new Set(this.next);
  }
  /** Names a completed search loaded. */
  loaded(result: unknown): string[] {
    const details = object(object(result).details), names = (details.loaded ?? []) as string[];
    if (!Array.isArray(names) || names.some(name => !this.hidden.has(name) || this.next.has(name))) refuse('a search loaded a tool outside the profile', 'TOOL_ERROR');
    for (const name of names) this.next.add(name);
    return names;
  }
}
