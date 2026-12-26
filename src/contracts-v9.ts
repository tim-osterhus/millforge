/** Portable agent profile with selected Pi extensions (v8) and its records (v9). Pure data checks that never look for an SDK. */
import {
  type Json, type Obj, type Request, type Result, type Trace, bytes, canonical, choice, digest, exact, integer, list, object,
  refuse, tools, uniqueStrings,
} from './contracts.js';
import {
  type CaptureV8, type ProfileV7, requiredCapabilities, validateCaptureV8, validateProfileV7, validateResultV8, validateTraceV8,
} from './contracts-v8.js';

/**
 * Every extension a profile can select. Each one is a reviewed factory with fixed options and exact registrations.
 * The capability name keeps it on the default SDK until it has offline checks for another one.
 */
export const extensions = {
  'millforge-tool-observer/v1': {
    capability: 'tool-observer', field: 'tool_observer', package: '@millrace-ai/millforge', factory: 'createToolObserver',
    tools: [], handlers: ['tool_execution_end'],
  },
  'pi-compaction/v1': {
    capability: 'compaction', field: 'compaction', package: '@millrace-ai/millforge', factory: 'createCompactionGuard',
    tools: [], handlers: ['session_before_compact', 'session_compact', 'session_compact_failed', 'context'],
  },
  'pi-tool-search/v1': {
    capability: 'tool-search', field: 'tool_search', package: '@earendil-works/pi-coding-agent', factory: 'createToolSearchExtension',
    tools: ['tool_search'], handlers: [],
  },
} as const;
export type ExtensionId = keyof typeof extensions;
const extensionIds = Object.keys(extensions) as ExtensionId[];

export interface ProfileV8 extends Omit<ProfileV7, 'schema' | 'mode' | 'runtime' | 'capabilities'> {
  schema: 'millforge-profile/v8';
  mode: 'agent';
  runtime: Omit<ProfileV7['runtime'], 'requires'> & {requires: string[]};
  capabilities: {extensions: ExtensionId[]; packages: []};
  /** Tools the model must find with `tool_search` before it can call them. */
  tool_search?: {deferred: string[]};
  /** Flag a call once this many calls in a row have failed in the same way. */
  tool_observer?: {repeated_failures: number};
  /** Let Pi summarize older messages before a request that would not leave `reserve_tokens` free. */
  compaction?: CompactionPolicy;
}
export interface CompactionPolicy {
  reserve_tokens: number;
  /** Recent messages that stay as they are, in Pi's token estimate. */
  keep_recent_tokens: number;
  /** Most model requests that all summaries of one run may use. They also count as model requests of the run. */
  summary_requests: number;
}
export const skipReasons = ['FINAL_RESERVE', 'FINISHED', 'SUMMARY_LIMIT', 'TRIGGER'] as const;
export type SkipReason = typeof skipReasons[number];
/** What the observer saw at the end of one call. `failures` counts equal failures in a row, including this one. */
export type Observation = {status: 'observed' | 'failed'; failures: number | null; flagged: boolean; code: string | null};
export type DeclaredTool = {name: string; schema_sha256: string; description_sha256: string};
export interface CaptureV9 extends Omit<CaptureV8, 'schema'> {
  schema: 'millforge-capture/v9';
  extensions: Obj[];
  deferred_tools: DeclaredTool[];
}
export type ResultV9 = Omit<Result, 'schema'> & {schema: 'millforge-result/v9'};
export type TraceV9 = Omit<Trace, 'schema'> & {schema: 'millforge-trace/v9'};

const same = (a: unknown, b: unknown): boolean => canonical(a as Json) === canonical(b as Json);
export const sorted = (names: readonly string[]): string[] => [...names].sort();
export const selects = (profile: ProfileV8, id: ExtensionId): boolean => profile.capabilities.extensions.includes(id);
export const deferredTools = (profile: ProfileV8): string[] => profile.tool_search?.deferred ?? [];
/** Tools declared in the first request, before any search. */
export const initialTools = (profile: ProfileV8): string[] =>
  [...profile.tools, ...profile.capabilities.extensions.flatMap(id => [...extensions[id].tools])];

/** The v7 form with every native tool and no extension. The common checks and the provider binding use it. */
export function portableProfile(profile: ProfileV8): ProfileV7 {
  const {tool_search: _search, tool_observer: _observer, compaction: _compaction, ...common} = profile;
  return {...common, schema: 'millforge-profile/v7', tools: [...profile.tools, ...deferredTools(profile)],
    runtime: {...profile.runtime, requires: requiredCapabilities(profile)}, capabilities: {extensions: [], packages: []}};
}

export function validateProfileV8(value: unknown): ProfileV8 {
  const p = object(value);
  if (p.schema !== 'millforge-profile/v8') refuse('unsupported schema version', 'UNSUPPORTED_VERSION');
  const capabilities = exact(p.capabilities, ['extensions', 'packages']);
  if (list(capabilities.packages, 0).length) refuse('packages are not supported', 'UNSUPPORTED_CAPABILITY');
  const selected = uniqueStrings(capabilities.extensions, extensionIds.length, item => {
    if (!extensionIds.includes(item as ExtensionId)) refuse('unknown extension', 'UNSUPPORTED_CAPABILITY');
    return item as string;
  }) as ExtensionId[];
  if (!selected.length || !same(selected, sorted(selected))) refuse('list at least one extension, in alphabetical order');
  for (const id of extensionIds) {
    const {field} = extensions[id];
    if (selected.includes(id) !== (p[field] !== undefined)) refuse(`${field} must be present exactly when ${id} is selected`);
  }
  if (p.mode !== 'agent') refuse('extensions need agent mode', 'UNSUPPORTED_CAPABILITY');
  if (object(p.model).api === 'openai-responses') refuse('extensions support Chat Completions and Anthropic Messages only', 'UNSUPPORTED_CAPABILITY');
  const own = uniqueStrings(p.tools, tools.length, item => choice(item, tools));
  if (p.tool_search !== undefined) {
    const deferred = uniqueStrings(exact(p.tool_search, ['deferred']).deferred, tools.length, item => choice(item, tools));
    if (!deferred.length || deferred.some(name => own.includes(name))) refuse('deferred must name at least one tool that is not in tools');
  }
  if (p.tool_observer !== undefined) integer(exact(p.tool_observer, ['repeated_failures']).repeated_failures, 2, 16);
  if (p.compaction !== undefined) {
    const policy = exact(p.compaction, ['reserve_tokens', 'keep_recent_tokens', 'summary_requests']), {context_tokens: window} = object(p.model);
    if (window === null) refuse('compaction needs model.context_tokens');
    const reserve = integer(policy.reserve_tokens, 1), keep = integer(policy.keep_recent_tokens, 1);
    integer(policy.summary_requests, 1, 16);
    if (reserve + keep >= integer(window)) refuse('reserve_tokens and keep_recent_tokens must leave room in model.context_tokens');
  }
  const profile = p as unknown as ProfileV8;
  // `requires` follows from the profile, so an author cannot understate it.
  const requires = sorted([...requiredCapabilities(profile), ...selected.map(id => extensions[id].capability)]);
  if (!same(object(p.runtime).requires, requires)) refuse('runtime.requires must list exactly what this profile uses');
  validateProfileV7(portableProfile(profile));
  return profile;
}

function declaredTools(value: unknown, names: readonly string[]): DeclaredTool[] {
  const found = list(value, 64).map(item => {
    const tool = exact(item, ['name', 'schema_sha256', 'description_sha256']);
    digest(tool.schema_sha256); digest(tool.description_sha256);
    return tool as unknown as DeclaredTool;
  });
  if (!same(sorted(found.map(tool => tool.name)), sorted(names))) refuse('captured tools differ from the profile');
  return found;
}
/** Restate a v9 capture as v8: every native tool in profile order, without the extension blocks. */
function portableCapture(capture: CaptureV9, profile: ProfileV8): CaptureV8 {
  const {extensions: _extensions, deferred_tools: deferred, ...common} = capture;
  const schemas = new Map([...capture.tool_schemas.map(item => [item.name, item.sha256] as const),
    ...deferred.map(item => [item.name, item.schema_sha256] as const)]);
  const names = portableProfile(profile).tools;
  return {...common, schema: 'millforge-capture/v8', tool_names: names,
    tool_schemas: names.map(name => ({name, sha256: schemas.get(name) ?? refuse('captured schema is missing')})),
    runtime: {...capture.runtime, capabilities: capture.runtime.capabilities.filter(name => !featureCapabilities.has(name))}};
}
const featureCapabilities = new Set<string>(extensionIds.map(id => extensions[id].capability));

/** What a capture must record about each selected extension. */
export const extensionRecord = (id: ExtensionId): Obj => {
  const {package: name, factory, tools: registered, handlers} = extensions[id];
  return {id, package: name, factory, tools: [...registered], handlers: [...handlers]};
};

export function validateCaptureV9(value: unknown, profile: ProfileV8, request: Request, profileDigest: string): CaptureV9 {
  const capture = object(value);
  if (capture.schema !== 'millforge-capture/v9') refuse('record/profile family mismatch', 'UNSUPPORTED_VERSION');
  if (!same(capture.extensions, profile.capabilities.extensions.map(extensionRecord))) refuse('captured extensions differ from the profile');
  declaredTools(capture.deferred_tools, deferredTools(profile));
  const names = uniqueStrings(capture.tool_names, 64);
  if (!same(sorted(names), sorted(initialTools(profile)))) refuse('captured tools differ from the profile');
  const schemas = list(capture.tool_schemas, 64).map(item => exact(item, ['name', 'sha256']));
  for (const item of schemas) digest(item.sha256);
  if (!same(schemas.map(item => item.name), names)) refuse('captured schema order mismatch');
  const needed = object(capture.runtime).capabilities;
  if (!Array.isArray(needed) || profile.runtime.requires.some(name => !needed.includes(name))) refuse('captured runtime lacks a required capability');
  const candidate = capture as unknown as CaptureV9;
  validateCaptureV8(portableCapture(candidate, profile), portableProfile(profile), request, profileDigest);
  return candidate;
}

export function validateTraceV9(value: unknown, profile: ProfileV8, request: Request, capture: CaptureV9): TraceV9 {
  const trace = object(value);
  if (trace.schema !== 'millforge-trace/v9') refuse('record/profile family mismatch', 'UNSUPPORTED_VERSION');
  const {payload: found, kind, ...envelope} = trace, all = [...initialTools(profile), ...deferredTools(profile)];
  let payload = object(found), common = kind;
  if (kind === 'provider_payload') {
    const {declared_tools: declared, declared_bytes: size, ...rest} = payload;
    if (uniqueStrings(declared, 64).some(name => !all.includes(name))) refuse('a request declared a tool outside the profile');
    integer(size);
    payload = rest;
  } else if (kind === 'tools_exposed') {
    // The common checks validate the envelope and the call ID.
    const event = exact(payload, ['call_id', 'names', 'system_prompt_sha256']);
    const names = uniqueStrings(event.names, 64);
    if (!names.length || names.some(name => !deferredTools(profile).includes(name))) refuse('a search exposed a tool outside the profile');
    digest(event.system_prompt_sha256);
    common = 'tool_end';
    payload = {call_id: event.call_id!, status: 'completed', text: '', truncated: false};
  } else if (kind === 'tool_observation') {
    const {call_id, ...rest} = exact(payload, ['call_id', 'status', 'failures', 'flagged', 'code']), threshold = profile.tool_observer?.repeated_failures;
    const observed = rest.status === 'observed' && rest.code === null && Number.isSafeInteger(rest.failures) && Number(rest.failures) >= 0;
    const failed = rest.status === 'failed' && rest.failures === null && ['CANCELLED', 'ERROR', 'TIMEOUT'].includes(String(rest.code));
    if (threshold === undefined || !(observed || failed) || rest.flagged !== (observed && Number(rest.failures) >= threshold)) refuse('invalid tool observation');
    common = 'tool_end';
    payload = {call_id: call_id!, status: 'completed', text: '', truncated: false};
  }
  else if (kind === 'compaction_skipped' || kind === 'compaction_start') {
    if (!profile.compaction) refuse('a compaction without a policy');
    const {trigger, requests, remaining, ...rest} = payload;
    choice(trigger, ['manual', 'overflow', 'threshold']); integer(requests, 1, 2); integer(remaining);
    if (kind === 'compaction_skipped') choice(exact(rest, ['reason']).reason, skipReasons);
    else {
      const start = exact(rest, ['tokens_before', 'split_turn', 'summarized_messages']);
      integer(start.tokens_before); integer(start.summarized_messages, 1);
      if (typeof start.split_turn !== 'boolean' || trigger !== 'threshold') refuse('invalid compaction start');
    }
  } else if (kind === 'compaction_end') {
    const end = exact(payload, ['status', 'summary_sha256', 'summary_bytes']);
    if (choice(end.status, ['completed', 'failed']) === 'completed') { digest(end.summary_sha256); integer(end.summary_bytes, 1); }
    else if (end.summary_sha256 !== null || end.summary_bytes !== null) refuse('a failed compaction has no summary');
  }
  if (String(kind).startsWith('compaction_')) { common = 'output_partial'; payload = {text: ''}; }
  const checked = {...portableProfile(profile), tools: all};
  validateTraceV8({...envelope, kind: common!, payload, schema: 'millforge-trace/v8'}, checked, request, portableCapture(capture, profile));
  return trace as unknown as TraceV9;
}

export function validateResultV9(value: unknown, profile: ProfileV8, request: Request, capture: CaptureV9): ResultV9 {
  const result = object(value);
  if (result.schema !== 'millforge-result/v9') refuse('record/profile family mismatch', 'UNSUPPORTED_VERSION');
  validateResultV8({...result, schema: 'millforge-result/v8'}, portableProfile(profile), request, portableCapture(capture, profile));
  return result as unknown as ResultV9;
}

/** Follow exposure through a saved trace: each request declares exactly the tools exposed before it, and nothing else ran. */
export function reconcileExposure(trace: readonly Trace[], profile: ProfileV8): void {
  let declared = new Set(initialTools(profile)), next = new Set(declared), search: string | undefined, name = '', ended: Obj | undefined, summarizing = false;
  for (const {kind, payload} of trace) {
    if (kind !== 'tools_exposed' && kind !== 'tool_end') ended = undefined;
    if (kind === 'compaction_start' || kind === 'compaction_end') summarizing = kind === 'compaction_start';
    if (kind === 'provider_payload' && summarizing) {
      if ((payload.declared_tools as string[]).length) refuse('a summary request declared tools');
    } else if (kind === 'provider_payload') {
      declared = new Set(next);
      if (!same(sorted(payload.declared_tools as string[]), sorted([...declared]))) refuse('a request declared other tools than the trace exposed');
    } else if (kind === 'tool_start') {
      name = String(payload.name);
      search = name === 'tool_search' ? String(payload.call_id) : undefined;
    } else if (kind === 'tool_end') {
      if (!declared.has(name) && payload.status === 'completed') refuse('an undeclared tool completed');
      ended = payload;
    } else if (kind === 'tools_exposed') {
      const names = payload.names as string[];
      if (search === undefined || payload.call_id !== search || ended?.call_id !== search || ended.status !== 'completed' ||
          names.some(item => next.has(item))) refuse('tools were exposed outside a completed search');
      next = new Set([...next, ...names]);
      ended = undefined;
    }
  }
}

/** Follow compaction through a saved trace: the budget at each decision, and exactly the planned summary requests. */
export function reconcileCompactions(trace: readonly Trace[], profile: ProfileV8, requestLimit: number): void {
  if (!profile.compaction) return;
  let used = 0, spent = 0, running: {requests: number; first: number} | undefined, resumed = true;
  for (const {kind, payload} of trace) {
    if (kind === 'model_start') { used++; if (!running) resumed = true; }
    if (kind === 'compaction_skipped' || kind === 'compaction_start') {
      const requests = Number(payload.requests), left = requestLimit - used;
      if (running || payload.remaining !== left) refuse('a compaction decision differs from the saved requests');
      const allowed = left > requests && spent + requests <= profile.compaction.summary_requests;
      if (kind === 'compaction_start') {
        if (!allowed) refuse('a compaction exceeded its budget');
        running = {requests, first: used};
        spent += requests;
      } else if (payload.reason === 'FINAL_RESERVE' && left > requests || payload.reason === 'SUMMARY_LIMIT' && spent + requests <= profile.compaction.summary_requests) {
        refuse('a compaction was skipped without the recorded reason');
      }
    } else if (kind === 'compaction_end') {
      if (!running) refuse('orphan compaction end');
      const sent = used - running.first;
      if (sent > running.requests || payload.status === 'completed' && sent !== running.requests) refuse('a compaction used another number of requests');
      resumed = payload.status !== 'completed';
      running = undefined;
    } else if (running && !['model_start', 'provider_payload', 'http_attempt', 'model_end', 'output_partial'].includes(kind)) {
      if (kind === 'terminal' && payload.status !== 'completed') running = undefined;
      else refuse('a compaction did not finish');
    } else if (kind === 'terminal' && payload.status === 'completed' && !resumed) refuse('no request followed a compaction');
  }
}
export type FailureRun = {key: string; count: number};
/** Continue or end a run of equal failures: the same tool and the same first 4,096 characters of its result. */
export function nextFailure(previous: FailureRun | undefined, name: string, failed: boolean, text: string): FailureRun | undefined {
  if (!failed) return undefined;
  const key = name + '\0' + text.slice(0, 4096);
  return {key, count: previous?.key === key ? previous.count + 1 : 1};
}
export type Advisories = {repeated_failures: Obj[]; observer_failures: number};
/** Repeat the observer's count from the saved calls. Every call has one observation, unless the run was stopped. */
export function reconcileObservations(trace: readonly Trace[], profile: ProfileV8): Advisories | undefined {
  if (!profile.tool_observer) return undefined;
  const found: Advisories = {repeated_failures: [], observer_failures: 0}, completed = trace.some(item => item.kind === 'terminal' && item.payload.status === 'completed');
  let run: FailureRun | undefined, name = '', ended: Obj | undefined;
  for (const {kind, payload} of trace) {
    if (kind === 'tool_start') name = String(payload.name);
    if (kind === 'tool_end') ended = payload;
    else if (kind === 'tool_observation') {
      if (!ended || ended.call_id !== payload.call_id) refuse('an observation does not follow its tool call');
      const expected = nextFailure(run, name, ended.status !== 'completed', String(ended.text));
      ended = undefined;
      run = payload.status === 'observed' ? expected : undefined;
      if (payload.status === 'failed') found.observer_failures++;
      else if (payload.failures !== (expected?.count ?? 0)) refuse('an observation differs from the saved tool calls');
      if (payload.flagged) found.repeated_failures.push({call_id: payload.call_id!, name, failures: payload.failures!});
    } else if (ended && kind !== 'tools_exposed') {
      if (completed) refuse('a tool call has no observation');
      ended = undefined;
    }
  }
  return found;
}

/** Names and encoded size of the tools in one outgoing request. */
export function requestTools(payload: Obj): {names: string[]; size: number} {
  const declared = payload.tools === undefined ? [] : list(payload.tools, 256);
  const names = declared.map(item => {
    const tool = object(item), body = tool.function ?? tool.custom;
    return String(body === undefined ? tool.name : object(body).name);
  });
  return {names, size: declared.length ? bytes(JSON.stringify(declared)) : 0};
}
