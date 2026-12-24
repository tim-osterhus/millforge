/** Finite Python context delivery reuses the inline R1 record and tool contracts. */
import {createHash} from 'node:crypto';
import {
  type Obj, type Request, type Result, type Trace, bytes, canonical, choice, digest, exact, id,
  object, refuse, text,
} from './contracts.js';
import {
  type CaptureV5, type ProfileV4, type PythonCapture, validateCaptureV5, validateProfileV4,
  validateResultV5, validateTraceV5,
} from './contracts-v5.js';
import {recordProducers} from './versions.js';

export const contextBridgeProtocol = 'context-preload/v1';
export const contextBridgeSha256 = '1e967b15303bc6474312446af45c0f1cecc7e74cc0c72b87d9079b742f24b1cc';
export const contextCollectorSha256 = 'c70d24ccbcdebca437391c510d0569277cf2748aa8517a99b3afb0d0a75b242b';
export const maxContextItems = 64;
export const maxPreloadBytes = 1_048_576;
export const maxContextFrame = 1_572_864;
export const preloadProblems = ['CANCELLED', 'TIMEOUT', 'OUTPUT_LIMIT', 'TOOL_ERROR'] as const;
export type PreloadProblem = typeof preloadProblems[number];
export type PreloadDisposition = {
  dispatch: 'not_sent' | 'sent' | 'unknown';
  inventory_sha256: string | null;
  problem: PreloadProblem | null;
};
type ContextItem = {index: number; size_bytes: number; sha256: string};
export type RequestContext = {delivery: 'python-preload/v1'; items: ContextItem[]; inventory_sha256: string};

export interface ProfileV5 extends Omit<ProfileV4, 'schema'> {
  schema: 'millforge-profile/v5';
}
export type PythonContextCapture = PythonCapture & {bridge_protocol: typeof contextBridgeProtocol};
export interface CaptureV6 extends Omit<CaptureV5, 'schema' | 'python'> {
  schema: 'millforge-capture/v6';
  python: PythonContextCapture;
  request_context: RequestContext;
}
export type ResultV6 = Omit<Result, 'schema'> & {schema: 'millforge-result/v6'};
export type TraceV6 = Omit<Trace, 'schema'> & {schema: 'millforge-trace/v6'};

const inlineCapabilities = {extensions: ['python-exec/v1'], packages: []};
const contextCapabilities = {extensions: ['python-exec/v1', 'python-context/v1'], packages: []};
const activePreloadProblem = (value: unknown): PreloadProblem | null =>
  value === null ? null : choice(value, preloadProblems);

export function validatePreloadDisposition(value: Obj, declaredDigest: string): PreloadDisposition {
  const dispatch = choice(value.dispatch, ['not_sent', 'sent', 'unknown']);
  const inventory_sha256 = value.inventory_sha256 === null ? null : digest(value.inventory_sha256);
  const problem = activePreloadProblem(value.problem);
  if (problem === null ? dispatch !== 'sent' || inventory_sha256 !== declaredDigest : inventory_sha256 !== null) {
    refuse('invalid Python context delivery disposition');
  }
  return {dispatch, inventory_sha256, problem};
}

function inlineProfile(profile: ProfileV5): ProfileV4 {
  return {...profile, schema: 'millforge-profile/v4', capabilities: inlineCapabilities};
}

function inlineCapture(capture: CaptureV6): CaptureV5 {
  const {request_context: _context, python: {bridge_protocol: _protocol, ...python}, ...common} = capture;
  return {...common, schema: 'millforge-capture/v5', python};
}

export function validateProfileV5(value: unknown): ProfileV5 {
  const profile = object(value);
  if (profile.schema !== 'millforge-profile/v5') refuse('unsupported schema version', 'UNSUPPORTED_VERSION');
  const capabilities = exact(profile.capabilities, ['extensions', 'packages']);
  if (canonical(capabilities) !== canonical(contextCapabilities)) {
    refuse('unsupported v5 capability tuple', 'UNSUPPORTED_CAPABILITY');
  }
  const candidate = profile as unknown as ProfileV5;
  validateProfileV4(inlineProfile(candidate));
  return candidate;
}

export function validateContextInputs(context: string[]): void {
  if (context.length > maxContextItems || context.reduce((total, value) => total + bytes(text(value, maxPreloadBytes, 'Python context')), 0) > maxPreloadBytes) {
    refuse('Python context preload exceeds input limits', 'CONTEXT_LIMIT');
  }
}

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function describeContext(context: string[]): RequestContext {
  validateContextInputs(context);
  const items = context.map((value, index) => ({index, size_bytes: bytes(value), sha256: sha(value)}));
  return {delivery: 'python-preload/v1', items, inventory_sha256: sha(canonical(items))};
}

export function contextPrompt(task: string, context: RequestContext): string {
  return task + '\n\nMillforge context inventory (UTF-8 bytes, zero-based):\n' + canonical(context.items) +
    '\nUse millforge_context_slice(index, start, end) in python_exec to read bytes. The end offset is exclusive.';
}

export function validateCaptureV6(value: unknown, profile: ProfileV5, request: Request, profileDigest: string): CaptureV6 {
  const capture = object(value);
  if (capture.schema !== 'millforge-capture/v6' ||
      !(recordProducers.pythonContext as readonly unknown[]).includes(object(capture.versions).millforge)) {
    refuse('unsupported Python context record producer or family', 'UNSUPPORTED_VERSION');
  }
  const context = exact(capture.request_context, ['delivery', 'items', 'inventory_sha256']);
  if (canonical(context) !== canonical(describeContext(request.context))) refuse('Python context inventory mismatch');
  const python = object(capture.python);
  if (python.bridge_protocol !== contextBridgeProtocol || python.bridge_sha256 !== contextBridgeSha256 ||
      python.collector_sha256 !== contextCollectorSha256) refuse('Python context sidecar identity mismatch');
  const candidate = capture as unknown as CaptureV6;
  validateCaptureV5(inlineCapture(candidate), inlineProfile(profile), request, profileDigest);
  return candidate;
}

export function validateTraceV6(value: unknown, profile: ProfileV5, request: Request, capture: CaptureV6): TraceV6 {
  const trace = exact(value, ['schema', 'request_id', 'sequence', 'elapsed_ms', 'kind', 'payload']);
  if (trace.schema !== 'millforge-trace/v6') refuse('record/profile family mismatch', 'UNSUPPORTED_VERSION');
  if (trace.kind === 'context_preload') {
    const payload = exact(trace.payload, ['call_id', 'dispatch', 'inventory_sha256', 'problem']);
    id(payload.call_id);
    validatePreloadDisposition(payload, capture.request_context.inventory_sha256);
    // Reuse the common trace envelope validation for this additional record kind.
    validateTraceV5({...trace, schema: 'millforge-trace/v5', kind: 'capture', payload: {
      profile_digest: request.profile_digest,
    }}, inlineProfile(profile), request, inlineCapture(capture));
  } else {
    validateTraceV5({...trace, schema: 'millforge-trace/v5'}, inlineProfile(profile), request, inlineCapture(capture));
  }
  return trace as unknown as TraceV6;
}

export function validateResultV6(value: unknown, profile: ProfileV5, request: Request, capture: CaptureV6): ResultV6 {
  const result = object(value);
  if (result.schema !== 'millforge-result/v6') refuse('record/profile family mismatch', 'UNSUPPORTED_VERSION');
  validateResultV5({...result, schema: 'millforge-result/v5'}, inlineProfile(profile), request, inlineCapture(capture));
  return result as unknown as ResultV6;
}
