/** Finite context + one text query. Only this profile family may emit v7 records. */
import {
  type Code, type Obj, type Request, type Result, type Trace, canonical, choice, digest, exact,
  id, integer, number, object, refuse, text,
} from './contracts.js';
import {validateUsageV3} from './contracts-v2.js';
import {
  type CaptureV6, type ProfileV5, contextBridgeProtocol, contextBridgeSha256, contextCollectorSha256,
  validateCaptureV6, validateProfileV5, validateResultV6, validateTraceV6,
} from './contracts-v6.js';
import {recordProducers} from './versions.js';

export const queryBridgeProtocol = 'context-query/v1';
// This pin is replaced with the exact staged bridge digest before admission.
export const queryBridgeSha256: string = 'bb654d9776534d27b80e9f2e0341e053169a92f6e9d0ea100cbe6f00e3301ee1';
export const requestQuery = {
  delivery: 'python-query/v1', max_queries: 1, prompt_max_bytes: 1024, reply_max_bytes: 2048,
  child_request_max_bytes: 4096, child_response_max_bytes: 8192, nested_frame_max_bytes: 16384,
  nested_max_bytes: 16384, stdin_in_max_bytes: 8192, stdin_out_max_bytes: 16384,
  final_visible_reserve_bytes: 2048, query_trace_reserve_bytes: 2048,
} as const;
export type ProfileV6 = Omit<ProfileV5, 'schema'> & {schema: 'millforge-profile/v6'};
export type PythonQueryCapture = Omit<CaptureV6['python'], 'bridge_protocol'> & {bridge_protocol: typeof queryBridgeProtocol};
export type CaptureV7 = Omit<CaptureV6, 'schema' | 'python'> & {
  schema: 'millforge-capture/v7'; python: PythonQueryCapture; request_query: typeof requestQuery;
};
export type ResultV7 = Omit<Result, 'schema'> & {schema: 'millforge-result/v7'};
export type TraceV7 = Omit<Trace, 'schema'> & {schema: 'millforge-trace/v7'};

const bridgeProblems = ['UNEXPECTED_STDIN', 'STDIN_WIRE_LIMIT', 'QUERY_USED', 'PROMPT_BOUNDS', 'PROTOCOL'] as const;
const hostProblems = ['PROTOCOL', 'CANCELLED', 'TIMEOUT', 'INVOCATION_FAILED', 'OVERLAP', 'CELL_AUTHORITY',
  'QUERY_USED', 'PROMPT_BOUNDS', 'REQUEST_RESERVE', 'OUTPUT_RESERVE', 'ENCODED_RESERVE', 'TRACE_RESERVE', 'TIME_RESERVE'] as const;
const childProblems = ['CHILD_PAYLOAD', 'CHILD_REQUEST_BOUNDS', 'ENCODED_LIMIT', 'VISIBLE_LIMIT', 'CHILD_TOOL_REPLY',
  'INVALID_CHILD_TERMINAL', 'NATIVE_INCOMPLETE', 'REPLY_BOUNDS', 'CANCELLED', 'TIMEOUT'] as const;
const toolProblems = [...bridgeProblems, ...hostProblems, ...childProblems, 'REPLY_HANDOFF'] as const;

export function queryDiagnostic(problem: string): Code {
  switch (problem) {
    case 'CANCELLED': case 'TIMEOUT': return problem;
    case 'REQUEST_RESERVE': case 'TIME_RESERVE': case 'OVERLAP': case 'QUERY_USED': return 'LIMIT_EXHAUSTED';
    case 'OUTPUT_RESERVE': case 'ENCODED_RESERVE': case 'ENCODED_LIMIT': case 'VISIBLE_LIMIT': case 'REPLY_BOUNDS': return 'OUTPUT_LIMIT';
    case 'TRACE_RESERVE': return 'TRACE_LIMIT';
    case 'CHILD_REQUEST_BOUNDS': return 'CONTEXT_LIMIT';
    case 'CHILD_PAYLOAD': return 'INCOMPATIBLE_ROUTE';
    case 'CHILD_TOOL_REPLY': case 'INVALID_CHILD_TERMINAL': case 'FINAL_ROOT_TOOL': return 'INVALID_FINISH';
    case 'NATIVE_INCOMPLETE': return 'PROVIDER_ERROR';
    default: return 'TOOL_ERROR';
  }
}

const contextCaps = {extensions: ['python-exec/v1', 'python-context/v1'], packages: []};
const queryCaps = {extensions: [...contextCaps.extensions, 'python-query/v1'], packages: []};
function commonProfile(profile: ProfileV6): ProfileV5 {
  return {...profile, schema: 'millforge-profile/v5', capabilities: contextCaps};
}
function commonCapture(capture: CaptureV7): CaptureV6 {
  const {request_query: _query, ...shared} = capture;
  return {...shared, schema: 'millforge-capture/v6', python: {...capture.python,
    bridge_protocol: contextBridgeProtocol, bridge_sha256: contextBridgeSha256}};
}
export function validateProfileV6(value: unknown): ProfileV6 {
  const p = object(value);
  if (p.schema !== 'millforge-profile/v6') refuse('unsupported schema version', 'UNSUPPORTED_VERSION');
  if (canonical(object(p.capabilities)) !== canonical(queryCaps)) refuse('unsupported v6 capability tuple', 'UNSUPPORTED_CAPABILITY');
  const profile = p as unknown as ProfileV6;
  validateProfileV5(commonProfile(profile));
  return profile;
}
export function validateCaptureV7(value: unknown, profile: ProfileV6, request: Request, profileDigest: string): CaptureV7 {
  const p = object(value);
  if (p.schema !== 'millforge-capture/v7' ||
      !(recordProducers.pythonQuery as readonly unknown[]).includes(object(p.versions).millforge)) {
    refuse('unsupported Python query record producer or family', 'UNSUPPORTED_VERSION');
  }
  const python = object(p.python);
  if (python.bridge_protocol !== queryBridgeProtocol || digest(python.bridge_sha256) !== queryBridgeSha256 ||
      python.collector_sha256 !== contextCollectorSha256) refuse('Python query sidecar identity mismatch');
  if (canonical(object(p.request_query)) !== canonical(requestQuery) ||
      object(p.runtime_guards).encoded_response_bytes !== 33_554_432) refuse('Python query limits mismatch');
  const capture = p as unknown as CaptureV7;
  validateCaptureV6(commonCapture(capture), commonProfile(profile), request, profileDigest);
  return capture;
}

export function decimalBytes(value: unknown): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,23})$/.test(value)) refuse('invalid decimal byte observation');
  return BigInt(value);
}
function jupyterId(value: unknown): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(text(value,128,'Jupyter ID',false))) refuse('invalid Jupyter ID');
}
function origin(p: Obj): void {
  if (p.problem === 'CANCELLED') {
    if (p.stop_origin !== 'operator') refuse('cancellation origin mismatch');
  } else if (p.problem === 'TIMEOUT') {
    choice(p.stop_origin, ['cell_deadline', 'child_deadline', 'work_deadline']);
  } else if (p.stop_origin !== null) refuse('unexpected stop origin');
}

const observations = ['http','wire','request_bytes','request_sha256','response_bytes','visible_bytes','sdk_terminal','reader'] as const;
function validateObservations(p: Obj): void {
  const http = integer(p.http, 0, 1);
  const wire = choice(p.wire, ['absent','uncertain','dispatched']);
  const request = decimalBytes(p.request_bytes), response = decimalBytes(p.response_bytes);
  decimalBytes(p.visible_bytes);
  if (p.sdk_terminal !== null) choice(p.sdk_terminal, ['done','error']);
  const reader = choice(p.reader, ['not_opened','joined','uncertain']);
  if (http === 0 ? wire !== 'absent' || request !== 0n || p.request_sha256 !== null : wire === 'absent' || request === 0n) {
    refuse('counted HTTP and body observation mismatch');
  }
  if (http) digest(p.request_sha256);
  if (wire !== 'dispatched' && reader !== 'not_opened' || reader === 'not_opened' && response !== 0n) {
    refuse('response reader and wire disposition mismatch');
  }
}
function toolQuery(value: unknown): void {
  const q = exact(value, ['query_id','execute_id','host_reply','host_nested_in','host_nested_out','bridge','problem','stop_origin']);
  if (q.query_id !== null) integer(q.query_id, 1);
  if (q.execute_id !== null) jupyterId(q.execute_id);
  const disposition = choice(q.host_reply, ['not_sent','sent','unknown']);
  const inbound = integer(q.host_nested_in, 0, requestQuery.nested_max_bytes + 4);
  const outbound = integer(q.host_nested_out, 0, requestQuery.nested_max_bytes);
  if (inbound + outbound > requestQuery.nested_max_bytes + 4 || (outbound === 0) !== (disposition === 'not_sent')) {
    refuse('invalid host nested ledger or reply disposition');
  }
  if (q.problem !== null) choice(q.problem, toolProblems);
  origin(q);
  if (q.bridge !== null) {
    const b = exact(q.bridge, ['query_id','problem','nested_in','nested_out','stdin_in','stdin_out','stdin_reply']);
    if (b.query_id !== q.query_id) refuse('bridge cell identity mismatch');
    if (b.problem !== null) choice(b.problem, bridgeProblems);
    const nestedIn = integer(b.nested_in, 0, requestQuery.nested_max_bytes + 4);
    const nestedOut = integer(b.nested_out, 0, requestQuery.nested_max_bytes);
    if (nestedIn + nestedOut > requestQuery.nested_max_bytes + 4) refuse('invalid bridge nested ledger');
    // Stdin counts include observed over-limit parts and a second refused request.
    integer(b.stdin_in, 0, 33_554_432 + 16_384);
    integer(b.stdin_out, 0, 33_554_432);
    choice(b.stdin_reply, ['not_sent','sent','unknown']);
    if (b.stdin_reply !== 'not_sent' && (!b.stdin_out || Number(b.stdin_out) > requestQuery.stdin_out_max_bytes)) {
      refuse('invalid stdin send observation');
    }
    if (b.stdin_reply !== 'not_sent' && (!nestedIn || !nestedOut || !b.stdin_in)) refuse('stdin reply lacks a query exchange');
  }
}
function queryRecord(kind: string, p: Obj, maxAttempts: number): void {
  id(p.call_id);
  if (kind === 'query_refused') {
    exact(p, ['call_id','query_id','side','problem']);
    if (p.query_id !== null) integer(p.query_id, 1);
    const side = choice(p.side, ['bridge','host']);
    choice(p.problem, side === 'bridge' ? bridgeProblems : hostProblems);
    return;
  }
  integer(p.query_id, 1);
  integer(p.attempt, 1, maxAttempts);
  if (kind === 'query_start') {
    exact(p, ['call_id','query_id','execute_id','stdin_id','attempt','prompt_bytes','prompt_sha256']);
    jupyterId(p.execute_id); jupyterId(p.stdin_id);
    if (p.stdin_id === p.execute_id) refuse('stdin and execute IDs must differ');
    integer(p.prompt_bytes, 1, requestQuery.prompt_max_bytes);
    digest(p.prompt_sha256);
    return;
  }
  exact(p, ['call_id','query_id','attempt',...observations,'usage','raw_finish_count','raw_finish_first','raw_tool_delta',
    'problem','stop_origin','reply_bytes','reply_sha256']);
  validateObservations(p);
  validateUsageV3(p.usage);
  const finishes = integer(p.raw_finish_count);
  if ((finishes === 0) !== (p.raw_finish_first === null)) refuse('raw finish count mismatch');
  if (finishes) choice(p.raw_finish_first, ['stop','other']);
  if (typeof p.raw_tool_delta !== 'boolean') refuse('invalid raw tool delta observation');
  if (p.http === 1 && decimalBytes(p.request_bytes) > BigInt(requestQuery.child_request_max_bytes)) {
    refuse('child POST exceeds admitted bound');
  }
  if (p.problem === null) {
    const reply = integer(p.reply_bytes, 1, requestQuery.reply_max_bytes);
    digest(p.reply_sha256);
    if (p.http !== 1 || p.wire !== 'dispatched' || p.reader !== 'joined' || p.sdk_terminal !== 'done' ||
        finishes !== 1 || p.raw_finish_first !== 'stop' || p.raw_tool_delta || BigInt(reply) !== decimalBytes(p.visible_bytes) ||
        decimalBytes(p.response_bytes) === 0n) refuse('accepted child lacks a normal joined response');
  } else {
    choice(p.problem, childProblems);
    if (p.reply_bytes !== null || p.reply_sha256 !== null) refuse('failed child retained a reply candidate');
    if ((p.problem === 'CHILD_PAYLOAD' || p.problem === 'CHILD_REQUEST_BOUNDS') && p.http !== 0) refuse('pre-HTTP child refusal has a counted fetch');
  }
  origin(p);
}
export function validateTraceV7(value: unknown, profile: ProfileV6, request: Request, capture: CaptureV7): TraceV7 {
  const t = exact(value, ['schema','request_id','sequence','elapsed_ms','kind','payload']);
  if (t.schema !== 'millforge-trace/v7') refuse('record/profile family mismatch','UNSUPPORTED_VERSION');
  const p = object(t.payload);
  if (t.kind === 'query_refused' || t.kind === 'query_start' || t.kind === 'query_end') {
    if (t.request_id !== request.request_id) refuse('trace identity mismatch');
    integer(t.sequence, 1); number(t.elapsed_ms, 0, Number.MAX_SAFE_INTEGER);
    queryRecord(t.kind, p, capture.limits.model_requests);
  } else {
    let common = p;
    if (t.kind === 'model_end') {
      exact(p, ['attempt','stop','usage','response_model','native_status','native_terminal',...observations,'problem']);
      validateObservations(p);
      if (p.problem !== null && (p.problem !== 'FINAL_ROOT_TOOL' || p.stop !== 'tool')) refuse('invalid final root tool observation');
      if ((p.stop === 'normal' || p.stop === 'tool') && (p.sdk_terminal !== 'done' || p.reader !== 'joined' ||
          p.wire !== 'dispatched' || !p.native_status)) refuse('successful root lacks a joined native response');
      common = Object.fromEntries(['attempt','stop','usage','response_model','native_status','native_terminal'].map(k => [k,p[k]!]));
      // The final-root gate treats a native tool delta as a tool even if the provider reports a different finish.
      if (p.problem === 'FINAL_ROOT_TOOL' && p.native_status !== 'tool_calls') common.stop = 'error';
    } else if (t.kind === 'tool_end') {
      const {query, ...rest} = p;
      toolQuery(query);
      common = rest;
    }
    validateTraceV6({...t, schema: 'millforge-trace/v6', payload: common}, commonProfile(profile), request, commonCapture(capture));
  }
  return t as unknown as TraceV7;
}

function attemptTotals(value: unknown, max: number): Obj {
  const a = exact(value, ['root','child','total']);
  const root = integer(a.root, 0, max), child = integer(a.child, 0, 1);
  if (integer(a.total, 0, max) !== root + child) refuse('attempt total mismatch');
  return a;
}
export function validateResultV7(value: unknown, profile: ProfileV6, request: Request, capture: CaptureV7): ResultV7 {
  const r = object(value);
  if (r.schema !== 'millforge-result/v7') refuse('record/profile family mismatch','UNSUPPORTED_VERSION');
  const {attempts,request_bytes,response_bytes,visible_bytes,child_delivered,...common} = object(r.counts);
  const a = exact(attempts, ['started','http']);
  const started = attemptTotals(a.started, capture.limits.model_requests), http = attemptTotals(a.http, capture.limits.model_requests);
  if (Number(http.root) > Number(started.root) || Number(http.child) > Number(started.child) || started.total !== common.model_requests) {
    refuse('HTTP or model start total mismatch');
  }
  integer(child_delivered, 0, Number(http.child));
  [request_bytes,response_bytes,visible_bytes].forEach(decimalBytes);
  validateResultV6({...r, schema: 'millforge-result/v6', counts: common}, commonProfile(profile), request, commonCapture(capture));
  return r as unknown as ResultV7;
}
