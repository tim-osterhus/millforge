/** Portable ordinary profile (v7) and its records (v8). Pure data checks that never look for an SDK. */
import {
  type Capture, type Obj, type Request, type Result, type Trace, canonical, choice, digest, exact, list, object, refuse,
  sourcePin, text, uniqueStrings, validateResult, validateTrace,
} from './contracts.js';
import {type CaptureV3, type ProfileV2, validateCaptureV3, validateProfileV2} from './contracts-v2.js';
import {conformanceSuite, defaultPi, piVersion, recordProducers} from './versions.js';

export const trialOrigin = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/;
/** Another Pi version can be used only for capabilities that have offline checks. */
export const hasChecks = (name: string): boolean => Object.hasOwn(conformanceSuite.checks, name);

/** Everything a portable profile can ask an SDK for. A new name needs a new Millforge release. */
export const runtimeCapabilities = [
  'agent', 'anthropic-messages', 'generate', 'oauth', 'openai-completions', 'openai-responses', 'pinned-catalog',
] as const;
export type RuntimeCapability = typeof runtimeCapabilities[number];
export type CatalogBinding = {catalog_sha256: string; model_sha256: string};

type Metadata = ProfileV2['model']['metadata'] & {snapshot?: CatalogBinding};
export interface ProfileV7 extends Omit<ProfileV2, 'schema' | 'runtime' | 'model'> {
  schema: 'millforge-profile/v7';
  runtime: {binding_version: 3; requires: RuntimeCapability[]; pi_version?: string};
  model: Omit<ProfileV2['model'], 'metadata'> & {metadata: Metadata};
}

/** What the launch checks measured. An approval is present only for an operator-selected SDK. */
export type RuntimeEvidence = {
  state: 'default' | 'approved' | 'trial';
  millforge_sha256: string;
  pi: {version: string; source_commit: string; packages: {name: string; version: string; sha256: string}[]};
  capabilities: string[];
  approval: null | {
    recipe_sha256: string; conformance_sha256: string; selection_sha256: string; lock_sha256: string; tree_sha256: string;
  };
  catalog: CatalogBinding | null;
  /** Loopback peer that received every model request of a trial, whatever URL the profile selected. */
  trial_origin: string | null;
};
export interface CaptureV8 extends Omit<CaptureV3, 'schema'> {
  schema: 'millforge-capture/v8';
  runtime: RuntimeEvidence;
}
export type ResultV8 = Omit<Result, 'schema'> & {schema: 'millforge-result/v8'};
export type TraceV8 = Omit<Trace, 'schema'> & {schema: 'millforge-trace/v8'};

export function exactVersion(value: unknown): string {
  const version = text(value, 64, 'exact version', false);
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) refuse('exact version required');
  return version;
}
function commit(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/.test(value)) refuse('full source commit required');
  return value;
}

/** Requirements follow from the profile, so an author cannot understate them. */
export function requiredCapabilities(profile: Pick<ProfileV2, 'mode' | 'model'>): RuntimeCapability[] {
  return [
    profile.mode, profile.model.api,
    ...(profile.model.metadata.source === 'pinned-catalog' ? ['pinned-catalog' as const] : []),
    ...(profile.model.auth.kind === 'oauth' ? ['oauth' as const] : []),
  ].sort();
}

/** The ordinary v2 form of a portable profile. Only the runtime block and catalog snapshot differ. */
export function ordinaryProfile(profile: ProfileV7): ProfileV2 {
  const {snapshot: _snapshot, ...metadata} = profile.model.metadata;
  return {...profile, schema: 'millforge-profile/v2', runtime: {pi_version: '1.4.0', binding_version: 2},
    model: {...profile.model, metadata}};
}

function catalogBinding(value: unknown): CatalogBinding {
  const binding = exact(value, ['catalog_sha256', 'model_sha256']);
  for (const item of Object.values(binding)) digest(item);
  return binding as unknown as CatalogBinding;
}

export function validateProfileV7(value: unknown): ProfileV7 {
  const p = object(value);
  if (p.schema !== 'millforge-profile/v7') refuse('unsupported schema version', 'UNSUPPORTED_VERSION');
  const runtime = exact(p.runtime, ['binding_version', 'requires'], ['pi_version']);
  if (runtime.binding_version !== 3) refuse('unsupported runtime binding', 'UNSUPPORTED_VERSION');
  if (runtime.pi_version !== undefined) exactVersion(runtime.pi_version);
  for (const name of list(runtime.requires, 32)) {
    if (!(runtimeCapabilities as readonly unknown[]).includes(name)) refuse('unknown runtime capability', 'UNSUPPORTED_CAPABILITY');
  }
  const metadata = object(object(p.model).metadata);
  if (metadata.source === 'pinned-catalog') catalogBinding(metadata.snapshot);
  else if (metadata.snapshot !== undefined) refuse('operator metadata cannot carry a catalog snapshot');
  const profile = p as unknown as ProfileV7;
  validateProfileV2(ordinaryProfile(profile));
  if (canonical(runtime.requires!) !== canonical(requiredCapabilities(profile))) {
    refuse('runtime.requires must list exactly what this profile uses');
  }
  return profile;
}

export function validateRuntimeEvidence(value: unknown, profile: ProfileV7): RuntimeEvidence {
  const runtime = exact(value, ['state', 'millforge_sha256', 'pi', 'capabilities', 'approval', 'catalog', 'trial_origin']);
  const state = choice(runtime.state, ['default', 'approved', 'trial']);
  digest(runtime.millforge_sha256);
  const pi = exact(runtime.pi, ['version', 'source_commit', 'packages']);
  const version = exactVersion(pi.version);
  commit(pi.source_commit);
  let previous = '';
  for (const item of list(pi.packages, 64)) {
    const entry = exact(item, ['name', 'version', 'sha256']);
    const name = text(entry.name, 128, 'Pi package name', false);
    if (!/^@earendil-works\/[a-z0-9-]+$/.test(name) || name <= previous || entry.version !== version) {
      refuse('Pi package list must be sorted, unique and share one version');
    }
    previous = name;
    digest(entry.sha256);
  }
  if (!previous) refuse('measured Pi packages required');
  const capabilities = uniqueStrings(runtime.capabilities, 32, item => text(item, 64, 'capability', false));
  if (profile.runtime.requires.some(name => !capabilities.includes(name))) refuse('captured runtime lacks a required capability');
  const released = Object.entries(defaultPi).map(([name, sha256]) => ({name, version: piVersion, sha256}));
  const isDefault = version === piVersion && pi.source_commit === sourcePin && canonical(pi.packages!) === canonical(released);
  // Version 1.4.0 always means the released files. Only a trial can run on either kind of installation.
  if (isDefault ? state === 'approved' : state === 'default' || version === piVersion) refuse('runtime state and Pi identity mismatch');
  if (state !== 'default' && !capabilities.every(hasChecks)) refuse('captured runtime claims a capability without offline checks');
  if (state === 'trial' ? typeof runtime.trial_origin !== 'string' || !trialOrigin.test(runtime.trial_origin) : runtime.trial_origin !== null) {
    refuse('trial origin and runtime state mismatch');
  }
  if ((state === 'approved') !== (runtime.approval !== null)) refuse('runtime approval and state mismatch');
  if (runtime.approval !== null) {
    const approval = exact(runtime.approval,
      ['recipe_sha256', 'conformance_sha256', 'selection_sha256', 'lock_sha256', 'tree_sha256']);
    for (const item of Object.values(approval)) digest(item);
  }
  if (canonical(runtime.catalog!) !== canonical(profile.model.metadata.snapshot ?? null)) refuse('captured catalog binding mismatch');
  if (profile.runtime.pi_version !== undefined && profile.runtime.pi_version !== version) refuse('captured Pi differs from the profile pin');
  return runtime as unknown as RuntimeEvidence;
}

/** Restate a v8 capture as v3 after checking every field that v3 fixes to one SDK. */
function ordinaryCapture(capture: CaptureV8): CaptureV3 {
  const {runtime: _runtime, ...common} = capture;
  const metadata = object(common.binding.model_metadata);
  return {...common, schema: 'millforge-capture/v3', versions: {...common.versions, pi: piVersion},
    binding: {...common.binding, source_pin: sourcePin,
      model_metadata: {...metadata, source: {...object(metadata.source), source_pin: sourcePin}}}};
}

export function validateCaptureV8(value: unknown, profile: ProfileV7, request: Request, profileDigest: string): CaptureV8 {
  const capture = object(value);
  const versions = object(capture.versions);
  if (capture.schema !== 'millforge-capture/v8' ||
      !(recordProducers.portable as readonly unknown[]).includes(versions.millforge)) {
    refuse('unsupported portable record producer or family', 'UNSUPPORTED_VERSION');
  }
  const runtime = validateRuntimeEvidence(capture.runtime, profile);
  const binding = object(capture.binding);
  const source = object(object(binding.model_metadata).source);
  if (versions.pi !== runtime.pi.version || binding.source_pin !== runtime.pi.source_commit ||
      source.source_pin !== runtime.pi.source_commit || source.catalog_sha256 !== (runtime.catalog?.catalog_sha256 ?? null)) {
    refuse('capture differs from its measured runtime');
  }
  const candidate = capture as unknown as CaptureV8;
  validateCaptureV3(ordinaryCapture(candidate), ordinaryProfile(profile), request, profileDigest);
  return candidate;
}

export function validateTraceV8(value: unknown, profile: ProfileV7, request: Request, capture: CaptureV8): TraceV8 {
  const trace = object(value);
  if (trace.schema !== 'millforge-trace/v8') refuse('record/profile family mismatch', 'UNSUPPORTED_VERSION');
  validateTrace({...trace, schema: 'millforge-trace/v3'}, ordinaryProfile(profile), request, ordinaryCapture(capture));
  return trace as unknown as TraceV8;
}

export function validateResultV8(value: unknown, profile: ProfileV7, request: Request, capture: CaptureV8): ResultV8 {
  const result = object(value);
  if (result.schema !== 'millforge-result/v8') refuse('record/profile family mismatch', 'UNSUPPORTED_VERSION');
  validateResult({...result, schema: 'millforge-result/v3'}, ordinaryProfile(profile), request, ordinaryCapture(capture));
  return result as unknown as ResultV8;
}
