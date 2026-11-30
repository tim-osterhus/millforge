/** Admission and finite ownership for the optional Python bridge. */
import {spawn, type ChildProcessByStdio} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {access, constants, lstat, realpath} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import type {Readable, Writable} from 'node:stream';
import type {AssistantMessage} from '@earendil-works/pi-ai';
import {
  type PythonCapture, pythonArgumentsLimit, pythonIdentity, pythonLockSha256, pythonObservationLimit,
  pythonToolName, parsePythonArguments, validatePythonArguments,
} from './contracts-v5.js';
import {
  contextBridgeProtocol, contextBridgeSha256, contextCollectorSha256, maxContextFrame,
  type PreloadDisposition, validatePreloadDisposition,
} from './contracts-v6.js';
import {queryBridgeProtocol, queryBridgeSha256, requestQuery} from './contracts-v7.js';
import {
  type Obj, absolute, bytes, canonical, choice, currentRuntimeGuards, digest, exact, id, integer, object,
  parseJson, refuse, statuses, text,
} from './contracts.js';
import {hash, regularFile} from './profile.js';

/** One observer per invocation. Only a confirmed native turn can authorize its one cell. */
export class PythonActionObserver {
  private turn = this.emptyTurn();
  private permit?: {id: string; code: string};
  private used = new Set<string>();

  private emptyTurn(): {original: string; size: number; id: string; name: string; finish: string; invalid: boolean} {
    return {original: '', size: 0, id: '', name: '', finish: '', invalid: false};
  }

  begin(): void {
    this.turn = this.emptyTurn();
    delete this.permit;
  }

  observe(value: unknown): void {
    if (this.turn.invalid) return;
    try {
      this.observeChunk(value);
    } catch {
      this.turn.invalid = true;
      this.turn.original = '';
    }
  }

  private observeChunk(value: unknown): void {
    const {choices} = object(value);
    if (!Array.isArray(choices) || choices.length > 1) refuse('ambiguous native tool choices');
    if (!choices.length) return;
    const choice = object(choices[0]);
    if (choice.index !== 0 || this.turn.finish) refuse('ambiguous native tool finish');
    const delta = object(choice.delta);
    if (delta.function_call !== undefined && delta.function_call !== null) refuse('legacy functions are not admitted');
    if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
      if (!Array.isArray(delta.tool_calls) || delta.tool_calls.length !== 1) refuse('expected one native action');
      const call = object(delta.tool_calls[0]);
      if (call.index !== 0 || call.custom !== undefined || (call.type !== undefined && call.type !== 'function')) {
        refuse('unexpected native action shape');
      }
      if (call.id !== undefined) {
        const next = id(call.id);
        if (this.turn.id && this.turn.id !== next) refuse('native call ID changed');
        this.turn.id = next;
      }
      if (call.function !== undefined) {
        const fn = object(call.function);
        if (fn.name !== undefined) {
          if (fn.name !== pythonToolName) refuse('unexpected native tool name');
          this.turn.name = fn.name;
        }
        if (fn.arguments !== undefined) {
          const fragment = fn.arguments;
          if (typeof fragment !== 'string') refuse('malformed native argument delta');
          // JSON framing can split a surrogate pair across adjacent argument strings.
          const pair = /[\uD800-\uDBFF]$/.test(this.turn.original) && /^[\uDC00-\uDFFF]/.test(fragment);
          const size = this.turn.size + bytes(fragment) - (pair ? 2 : 0);
          if (size > pythonArgumentsLimit) refuse('original native arguments exceed the ceiling');
          this.turn.size = size;
          this.turn.original += fragment;
        }
      }
    }
    if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
      if (typeof choice.finish_reason !== 'string' || !choice.finish_reason) refuse('malformed native finish');
      this.turn.finish = choice.finish_reason;
    }
  }

  complete(message: AssistantMessage): void {
    const turn = this.turn;
    this.begin();
    if (turn.invalid || turn.name !== pythonToolName || turn.finish !== 'tool_calls' ||
        message.stopReason !== 'toolUse' || message.rawStopReason !== 'tool_calls') return;
    const calls = message.content.filter(item => item.type === 'toolCall');
    const call = calls[0];
    if (calls.length !== 1 || !call || !turn.id || call.id !== turn.id || call.name !== turn.name) return;
    try {
      const original = parsePythonArguments(turn.original);
      if (canonical(original) === canonical(validatePythonArguments(call.arguments))) {
        this.permit = {id: call.id, code: original.code};
      }
    } catch {
      // Pi may normalize malformed arguments. A safe normalized value alone grants no permit.
    }
  }

  consume(message: AssistantMessage, call: {id: string; name: string; arguments: unknown}): {code: string} {
    const permit = this.permit;
    delete this.permit;
    const calls = message.content.filter(item => item.type === 'toolCall');
    const committed = calls[0];
    if (!permit || this.used.has(call.id) || call.id !== permit.id || call.name !== pythonToolName ||
        message.stopReason !== 'toolUse' || message.rawStopReason !== 'tool_calls' ||
        calls.length !== 1 || committed?.id !== call.id || committed.name !== call.name ||
        validatePythonArguments(committed.arguments).code !== permit.code ||
        validatePythonArguments(call.arguments).code !== permit.code) {
      refuse('original native Python action was not authorized', 'INVALID_FINISH');
    }
    this.used.add(call.id);
    return {code: permit.code};
  }
}

export interface PythonAdmission {
  manifest: string;
  interpreter: string;
  bridge: string;
  collector: string;
  capture: PythonCapture;
  protocol: 'inline/v1' | typeof contextBridgeProtocol | typeof queryBridgeProtocol;
}

const inlineBridgeSha256 = 'ce6e34542be36082292fa94a950f580308cc4abdc14315ca9f095fb2783adb19';

async function requireProtected(file: string, uid: number): Promise<void> {
  if (resolve(file) !== file || await realpath(file) !== file) refuse('noncanonical Python admission path');
  let filename = file;
  while (true) {
    const stat = await lstat(filename);
    if (stat.isSymbolicLink() || (filename === file ? !stat.isFile() : !stat.isDirectory()) || stat.uid === uid) {
      refuse('Python admission path is mutable by the run actor');
    }
    try {
      await access(filename, constants.W_OK);
      refuse('Python admission path is writable by the run actor');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EACCES' && code !== 'EROFS') throw error;
    }
    const parent = dirname(filename);
    if (parent === filename) return;
    filename = parent;
  }
}

export async function loadPythonAdmission(manifest: string | undefined,
                                         protocol: PythonAdmission['protocol'] = 'inline/v1'): Promise<PythonAdmission> {
  if (!manifest) refuse('Python R1 requires an operator-admitted environment manifest', 'UNSUPPORTED_CAPABILITY');
  const uid = process.getuid?.();
  if (process.platform !== 'linux' || process.arch !== 'x64' || !uid || uid === 1000 || uid !== process.geteuid?.()) {
    refuse('Python R1 requires the selected restricted Linux x86-64 run actor', 'UNSUPPORTED_CAPABILITY');
  }
  const header = (process.report.getReport() as {header?: {glibcVersionRuntime?: string}}).header;
  const [major, minor] = (header?.glibcVersionRuntime ?? '').split('.').map(Number);
  if (!major || minor === undefined || !Number.isInteger(minor) || major < 2 || major === 2 && minor < 26) {
    refuse('Python R1 requires glibc 2.26 or later', 'UNSUPPORTED_CAPABILITY');
  }
  try {
    if (protocol !== 'inline/v1' && protocol !== contextBridgeProtocol && protocol !== queryBridgeProtocol) {
      refuse('unknown Python bridge protocol');
    }
    await requireProtected(absolute(manifest), uid);
    const raw = await regularFile(manifest, pythonArgumentsLimit);
    const context = protocol !== 'inline/v1';
    const query = protocol === queryBridgeProtocol;
    const schema = query ? 'millforge-python-admission/v3' :
      context ? 'millforge-python-admission/v2' : 'millforge-python-admission/v1';
    const bridgeSha256 = query ? queryBridgeSha256 : context ? contextBridgeSha256 : inlineBridgeSha256;
    const fields = exact(parseJson(raw), ['schema', 'interpreter', 'bridge', 'collector', 'environment_sha256', 'lock_sha256',
      ...(context ? ['bridge_protocol'] : [])]);
    if (fields.schema !== schema ||
        context && fields.bridge_protocol !== protocol || fields.lock_sha256 !== pythonLockSha256) {
      refuse('Python admission schema or dependency lock changed');
    }
    const capture: PythonCapture = {...pythonIdentity, admission_sha256: hash(raw),
      environment_sha256: digest(fields.environment_sha256), lock_sha256: pythonLockSha256,
      interpreter_sha256: '', bridge_sha256: '', collector_sha256: ''};
    const paths = {interpreter: '', bridge: '', collector: ''};
    for (const role of ['interpreter', 'bridge', 'collector'] as const) {
      const identity = exact(fields[role], ['path', 'sha256']);
      const file = absolute(identity.path);
      await requireProtected(file, uid);
      const hasher = createHash('sha256');
      for await (const data of createReadStream(file)) hasher.update(data);
      const actual = hasher.digest('hex');
      if (actual !== digest(identity.sha256) || role === 'bridge' && actual !== bridgeSha256 ||
          context && role === 'collector' && actual !== contextCollectorSha256) refuse('Python admission file changed');
      capture[`${role}_sha256`] = actual;
      paths[role] = file;
    }
    await access(paths.interpreter, constants.X_OK);
    await requireProtected(resolve(dirname(paths.interpreter), '..', 'pyvenv.cfg'), uid);
    return {manifest, ...paths, capture, protocol};
  } catch {
    return refuse('Python R1 admission files are unavailable, mutable or changed', 'UNSUPPORTED_CAPABILITY');
  }
}

const maxFrame = currentRuntimeGuards.encoded_record_bytes;
const nestedBit = 0x8000_0000;
const dispatches = ['not_sent', 'sent', 'unknown'] as const;
const bridgeQueryProblems = ['UNEXPECTED_STDIN', 'STDIN_WIRE_LIMIT', 'QUERY_USED', 'PROMPT_BOUNDS', 'PROTOCOL'] as const;
type Dispatch = typeof dispatches[number];
type StopProblem = 'CANCELLED' | 'TIMEOUT' | 'TOOL_ERROR';
type BridgeProblem = StopProblem | 'OUTPUT_LIMIT';

export interface PythonQueryFrame {
  type: 'query';
  call_id: string;
  query_id: number;
  execute_id: string;
  stdin_id: string;
  prompt: string;
}
export interface PythonQueryControl {
  executeId: string;
  signal: AbortSignal;
  setDeadline(deadline: number): void;
  replyFits(text: string): boolean;
}
interface QueryOptions {
  id: number | null;
  onQuery(frame: PythonQueryFrame, control: PythonQueryControl): Promise<string | null>;
  onStop?(problem: StopProblem, detail: NonNullable<PythonQueryObservation['problem']>): void;
}
interface BridgeQueryReceipt {
  query_id: number | null;
  problem: typeof bridgeQueryProblems[number] | null;
  nested_in: number;
  nested_out: number;
  stdin_in: number;
  stdin_out: number;
  stdin_reply: Dispatch;
}
export interface PythonQueryObservation {
  query_id: number | null;
  execute_id: string | null;
  host_reply: Dispatch;
  host_nested_in: number;
  host_nested_out: number;
  bridge: BridgeQueryReceipt | null;
  problem: 'PROTOCOL' | 'REPLY_BOUNDS' | 'REPLY_HANDOFF' | 'CANCELLED' | 'TIMEOUT' | null;
  stop_origin: 'operator' | 'cell_deadline' | null;
}
interface QueryState {
  options: QueryOptions;
  observation: PythonQueryObservation;
  abort: AbortController;
  task?: Promise<void>;
  stopping?: StopProblem;
  stopTimer?: NodeJS.Timeout;
  deadline: number;
  setDeadline?: (deadline: number) => void;
}
export interface CellResult {
  status: typeof statuses[number];
  text: string;
  truncated: boolean;
  dispatch: Dispatch;
  cell_settled: boolean;
  problem: BridgeProblem | null;
  query?: PythonQueryObservation;
}
interface PendingCell {
  kind: 'cell';
  id: string;
  limit: number;
  dispatch: Dispatch;
  query?: QueryState;
  reply: (value: CellResult) => void;
}
interface PendingPreload {
  kind: 'preload';
  id: string;
  expectedDigest: string;
  dispatch: Dispatch;
  reply: (value: PreloadDisposition) => void;
}
type PendingExchange = PendingCell | PendingPreload;

/** Decodes the fixed-size header before allocating payload space. */
export class BridgeFrames {
  private header = Buffer.alloc(4);
  private frame?: Buffer;
  private at = 0;
  private nested = false;

  constructor(private readonly chargeNested?: (bytes: number, prefix: boolean) => void) {}

  push(chunk: Buffer, receive: (value: unknown, nested: boolean) => void): void {
    let start = 0;
    while (start < chunk.length) {
      const target = this.frame ?? this.header;
      const count = Math.min(target.length - this.at, chunk.length - start);
      chunk.copy(target, this.at, start, start + count);
      if (!this.frame) {
        this.nested = Boolean(this.header[0]! & 0x80);
        if (this.nested) this.chargeNested?.(count, true);
      }
      this.at += count;
      start += count;
      if (this.at !== target.length) continue;
      this.at = 0;
      if (!this.frame) {
        const length = this.header.readUInt32BE() & (nestedBit - 1);
        if (!length || length > (this.nested ? requestQuery.nested_frame_max_bytes : maxFrame) ||
            this.nested && !this.chargeNested) refuse('Python bridge frame exceeds byte limit');
        if (this.nested) this.chargeNested!(length, false);
        this.frame = Buffer.allocUnsafe(length);
      } else {
        delete this.frame;
        receive(parseJson(target), this.nested);
      }
    }
  }
}

function jupyterId(value: unknown): string {
  const name = text(value, 128, 'Jupyter ID', false);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) refuse('invalid Jupyter ID');
  return name;
}

function bridgeReceipt(value: unknown, query: PythonQueryObservation): BridgeQueryReceipt {
  const fields = exact(value, ['query_id', 'problem', 'nested_in', 'nested_out', 'stdin_in', 'stdin_out', 'stdin_reply']);
  if (fields.query_id !== query.query_id) refuse('mismatched bridge query receipt');
  const receipt = {
    query_id: query.query_id,
    problem: fields.problem === null ? null : choice(fields.problem, bridgeQueryProblems),
    nested_in: integer(fields.nested_in, 0, requestQuery.nested_max_bytes + 4),
    nested_out: integer(fields.nested_out, 0, requestQuery.nested_max_bytes),
    stdin_in: integer(fields.stdin_in, 0, maxFrame + requestQuery.stdin_out_max_bytes),
    stdin_out: integer(fields.stdin_out, 0, maxFrame),
    stdin_reply: choice(fields.stdin_reply, dispatches),
  };
  if (receipt.nested_in + receipt.nested_out > requestQuery.nested_max_bytes + 4 ||
      receipt.stdin_reply !== 'not_sent' && (!receipt.stdin_out || receipt.stdin_out > requestQuery.stdin_out_max_bytes ||
        !receipt.nested_in || !receipt.nested_out || !receipt.stdin_in || query.query_id === null)) {
    refuse('inconsistent bridge query receipt');
  }
  return receipt;
}

export const failedCell = (problem: BridgeProblem, dispatch: Dispatch): CellResult => ({
  status: problem === 'CANCELLED' ? 'cancelled' : problem === 'TIMEOUT' ? 'timeout' : 'failed',
  text: '', truncated: false, dispatch, cell_settled: false, problem,
});
const failedPreload = (problem: BridgeProblem, dispatch: Dispatch): PreloadDisposition => ({
  dispatch, inventory_sha256: null, problem,
});

export class PythonBridge {
  private child?: ChildProcessByStdio<Writable, Readable, null>;
  private joined?: Promise<boolean>;
  private cleanup?: Promise<boolean>;
  private pending?: PendingExchange;
  private closed = false;
  private nestedBytes = 0;

  constructor(private readonly admission: PythonAdmission, private readonly workspace: string,
              private readonly scratch: string, private readonly signal: AbortSignal) {}

  async run(callId: string, code: string, limit: number, deadline: number, options?: QueryOptions): Promise<CellResult> {
    if ((this.admission.protocol === queryBridgeProtocol) !== Boolean(options)) return failedCell('TOOL_ERROR', 'not_sent');
    const query: QueryState | undefined = options ? {options, observation: {query_id: options.id, execute_id: null, host_reply: 'not_sent',
      host_nested_in: 0, host_nested_out: 0, bridge: null, problem: null, stop_origin: null},
      abort: new AbortController(), deadline} : undefined;
    const cell: Obj = {call_id: callId, code, limit};
    if (query) cell.query_id = query.options.id;
    const settled = await this.exchange(deadline, cell, failedCell,
      reply => ({kind: 'cell', id: callId, limit, dispatch: 'unknown', ...(query ? {query} : {}), reply}));
    if (!query) return settled;
    await query.task;
    if (!query.stopping && (settled.problem === 'CANCELLED' || settled.problem === 'TIMEOUT')) {
      this.stopQuery(query, settled.problem, settled.problem);
    }
    const observation = query.observation;
    const bridge = observation.bridge;
    if (observation.host_reply === 'sent' && bridge?.stdin_reply === 'sent' &&
        (observation.host_nested_in !== bridge.nested_out || observation.host_nested_out !== bridge.nested_in)) {
      observation.bridge = null;
      observation.problem = 'PROTOCOL';
      void this.close();
      return {...failedCell('TOOL_ERROR', settled.dispatch), query: observation};
    }
    return {...(query.stopping ? failedCell(query.stopping, settled.dispatch) : settled), query: observation};
  }

  async preload(callId: string, context: string[], expectedDigest: string, deadline: number): Promise<PreloadDisposition> {
    const items = context.map(value => Buffer.from(value, 'utf8').toString('base64'));
    return this.exchange(deadline, {type: 'preload', call_id: callId, items}, failedPreload,
      reply => ({kind: 'preload', id: callId, expectedDigest, dispatch: 'unknown', reply}));
  }

  private async exchange<T>(deadline: number, data: Obj, fail: (problem: BridgeProblem, dispatch: Dispatch) => T,
                            pending: (reply: (value: T) => void) => PendingExchange): Promise<T> {
    const stopped = (dispatch: Dispatch): T => fail(this.signal.aborted ? 'CANCELLED' : 'TIMEOUT', dispatch);
    if (this.signal.aborted || performance.now() >= deadline) return stopped('not_sent');
    if (this.closed || this.pending) return fail('TOOL_ERROR', 'not_sent');
    if (!this.child) {
      try {
        const verified = await loadPythonAdmission(this.admission.manifest, this.admission.protocol);
        if (verified.capture.admission_sha256 !== this.admission.capture.admission_sha256) {
          return fail('TOOL_ERROR', 'not_sent');
        }
        if (this.closed || this.signal.aborted || performance.now() >= deadline) return stopped('not_sent');
        this.start();
      } catch {
        return fail('TOOL_ERROR', 'not_sent');
      }
    }
    const child = this.child!;
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0 || this.signal.aborted) return stopped('not_sent');
    const body = Buffer.from(JSON.stringify({...data, remaining_ms: remaining}));
    if (body.length > (this.admission.protocol === 'inline/v1' ? maxFrame : maxContextFrame)) {
      return fail('TOOL_ERROR', 'not_sent');
    }
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length);
    const writeRemaining = Math.ceil(deadline - performance.now());
    if (writeRemaining <= 0 || this.signal.aborted) return stopped('not_sent');
    const abort = () => this.interrupt('CANCELLED');
    let timer = setTimeout(() => this.interrupt('TIMEOUT'), writeRemaining);
    this.signal.addEventListener('abort', abort, {once: true});
    try {
      return await new Promise<T>(reply => {
        this.pending = pending(reply);
        const query = this.pending.kind === 'cell' ? this.pending.query : undefined;
        if (query) query.setDeadline = next => {
          if (next >= query.deadline || query.stopping) return;
          query.deadline = next;
          clearTimeout(timer);
          timer = setTimeout(() => this.interrupt('TIMEOUT'), Math.max(0, Math.ceil(next - performance.now())));
        };
        child.stdin.write(Buffer.concat([header, body]), error => {
          if (error) this.interrupt('TOOL_ERROR');
        });
      });
    } finally {
      clearTimeout(timer);
      this.signal.removeEventListener('abort', abort);
    }
  }

  private start(): void {
    const paths = this.admission;
    const child = spawn(paths.interpreter, ['-I', '-B', paths.bridge, paths.collector, this.scratch], {
      cwd: this.workspace,
      env: {HOME: this.scratch, XDG_CONFIG_HOME: this.scratch, XDG_DATA_HOME: this.scratch,
        XDG_CACHE_HOME: this.scratch, JUPYTER_CONFIG_DIR: this.scratch, JUPYTER_RUNTIME_DIR: this.scratch,
        IPYTHONDIR: this.scratch, TMPDIR: this.scratch, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin'},
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.child = child;
    const frames = new BridgeFrames(paths.protocol === queryBridgeProtocol ? (count, prefix) => {
      const pending = this.pending;
      if (pending?.kind !== 'cell' || !pending.query) refuse('orphan Python nested frame');
      if (!prefix && this.nestedBytes + count > requestQuery.nested_max_bytes) refuse('Python nested frame ledger exhausted');
      this.nestedBytes += count;
      pending.query.observation.host_nested_in += count;
    } : undefined);
    let readerFailed = false;
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.closed || readerFailed) return;
      try { frames.push(chunk, (value, nested) => this.receive(value, nested)); } catch {
        readerFailed = true;
        this.interrupt('TOOL_ERROR', 'PROTOCOL');
      }
    });
    child.on('error', () => this.interrupt('TOOL_ERROR'));
    child.stdin.on('error', () => {
      const pending = this.pending;
      const reply = pending?.kind === 'cell' && pending.query?.observation.host_reply === 'unknown';
      this.interrupt('TOOL_ERROR', reply ? 'REPLY_HANDOFF' : 'PROTOCOL');
    });
    this.joined = new Promise(done => child.once('close', (code, signal) => {
      if (this.pending?.kind === 'cell' && this.pending.query && !this.pending.query.stopping) {
        this.stopQuery(this.pending.query, 'TOOL_ERROR', 'PROTOCOL');
      }
      this.failPending('TOOL_ERROR');
      done(code === 0 && signal === null);
    }));
  }

  private receive(value: unknown, nested: boolean): void {
    const pending = this.pending;
    if (!pending) refuse('orphan Python bridge response');
    const message = object(value);
    if (nested) {
      if (pending.kind !== 'cell' || !pending.query || message.type !== 'query') refuse('invalid Python nested frame');
      this.receiveQuery(message, pending, pending.query);
      return;
    }
    if (message.call_id !== pending.id) refuse('Python bridge response ID mismatch');
    if (message.type === (pending.kind === 'preload' ? 'preload_dispatch' : 'dispatch')) {
      const query = pending.kind === 'cell' ? pending.query : undefined;
      exact(message, ['type', 'call_id', 'dispatch', ...(query ? ['execute_id'] : [])]);
      if (message.dispatch !== 'sent' || pending.dispatch !== 'unknown') refuse('invalid Python bridge dispatch');
      pending.dispatch = 'sent';
      if (query) query.observation.execute_id = jupyterId(message.execute_id);
      return;
    }
    if (pending.kind === 'preload') {
      exact(message, ['type', 'call_id', 'dispatch', 'inventory_sha256', 'problem']);
      if (message.type !== 'preload_end') refuse('unknown Python preload frame');
      const disposition = validatePreloadDisposition(message, pending.expectedDigest);
      if ((disposition.dispatch === 'sent') !== (pending.dispatch === 'sent')) refuse('inconsistent Python preload dispatch');
      delete this.pending;
      pending.reply(disposition);
      return;
    }
    if (message.type !== 'end') refuse('unknown Python bridge frame');
    const query = pending.query;
    exact(message, ['type', 'call_id', 'status', 'text', 'truncated', 'dispatch', 'cell_settled', 'problem',
      ...(query ? ['query'] : [])]);
    const status = choice(message.status, statuses);
    const output = text(message.text, Math.min(pending.limit, pythonObservationLimit), 'Python result');
    const dispatch = choice(message.dispatch, dispatches);
    const problem = message.problem === null ? null : choice(message.problem, ['CANCELLED', 'TIMEOUT', 'OUTPUT_LIMIT', 'TOOL_ERROR']);
    if (typeof message.cell_settled !== 'boolean' || typeof message.truncated !== 'boolean' ||
        (dispatch === 'sent') !== (pending.dispatch === 'sent') ||
        message.cell_settled !== (problem === null) || message.cell_settled && dispatch !== 'sent' ||
        (status === 'completed' || status === 'failed' && problem === null) !== message.cell_settled ||
        problem !== null && (status !== failedCell(problem, dispatch).status || output || message.truncated)) {
      refuse('inconsistent Python bridge settlement');
    }
    if (query) {
      const receipt = bridgeReceipt(message.query, query.observation);
      if (receipt.problem && problem !== 'TOOL_ERROR' ||
          receipt.stdin_reply === 'sent' && query.observation.host_reply === 'not_sent' ||
          message.cell_settled && (query.task ? receipt.stdin_reply !== 'sent' : receipt.stdin_reply !== 'not_sent')) {
        refuse('invalid Python cell query settlement');
      }
      if (problem === 'TIMEOUT' || !query.stopping && performance.now() >= query.deadline) {
        this.interrupt('TIMEOUT', 'TIMEOUT');
      } else if (!query.stopping && this.signal.aborted) {
        this.interrupt('CANCELLED', 'CANCELLED');
      }
      query.observation.bridge = receipt;
      if (query.stopTimer) clearTimeout(query.stopTimer);
    }
    delete this.pending;
    pending.reply({status, text: output, dispatch, truncated: message.truncated, cell_settled: message.cell_settled, problem});
  }

  private receiveQuery(message: Obj, pending: PendingCell, query: QueryState): void {
    exact(message, ['type', 'call_id', 'query_id', 'execute_id', 'stdin_id', 'prompt']);
    const frame: PythonQueryFrame = {type: 'query', call_id: id(message.call_id),
      query_id: integer(message.query_id, 1), execute_id: jupyterId(message.execute_id),
      stdin_id: jupyterId(message.stdin_id), prompt: text(message.prompt, requestQuery.nested_frame_max_bytes)};
    const executeId = query.observation.execute_id;
    if (!executeId || query.task || frame.stdin_id === frame.execute_id) refuse('out-of-phase Python query');
    if (query.stopping) return;
    query.task = this.answerQuery(frame, pending, query, executeId);
  }

  private replyFrame(pending: PendingCell, query: QueryState, value: string): Buffer | null {
    try {
      if (!text(value, requestQuery.reply_max_bytes, 'Python query reply', false).trim()) return null;
      const body = Buffer.from(JSON.stringify({type: 'reply', call_id: pending.id, query_id: query.options.id, text: value}));
      if (body.length > requestQuery.nested_frame_max_bytes ||
          this.nestedBytes + body.length + 4 > requestQuery.nested_max_bytes) return null;
      const wire = Buffer.allocUnsafe(body.length + 4);
      wire.writeUInt32BE(nestedBit + body.length);
      body.copy(wire, 4);
      return wire;
    } catch {
      return null;
    }
  }

  private async answerQuery(frame: PythonQueryFrame, pending: PendingCell, query: QueryState, executeId: string): Promise<void> {
    try {
      const reply = await query.options.onQuery(frame, {executeId, signal: query.abort.signal,
        setDeadline: next => query.setDeadline?.(next), replyFits: value => this.replyFrame(pending, query, value) !== null});
      if (query.stopping) return;
      if (this.signal.aborted) { this.interrupt('CANCELLED', 'CANCELLED'); return; }
      if (performance.now() >= query.deadline) { this.interrupt('TIMEOUT', 'TIMEOUT'); return; }
      if (reply === null) { this.interrupt('TOOL_ERROR', null); return; }
      if (this.pending !== pending || this.closed || frame.call_id !== pending.id ||
          frame.query_id !== query.options.id || frame.execute_id !== executeId) {
        this.interrupt('TOOL_ERROR', 'PROTOCOL');
        return;
      }
      const wire = this.replyFrame(pending, query, reply);
      if (!wire) { this.interrupt('TOOL_ERROR', 'REPLY_BOUNDS'); return; }
      this.nestedBytes += wire.length;
      query.observation.host_nested_out = wire.length;
      query.observation.host_reply = 'unknown';
      try {
        await new Promise<void>((resolve, reject) => this.child!.stdin.write(wire, error => error ? reject(error) : resolve()));
        query.observation.host_reply = 'sent';
      } catch {
        this.interrupt('TOOL_ERROR', 'REPLY_HANDOFF');
      }
    } catch {
      this.interrupt('TOOL_ERROR', 'PROTOCOL');
    }
  }

  private failPending(problem: BridgeProblem): void {
    const pending = this.pending;
    delete this.pending;
    if (pending?.kind === 'preload') pending.reply(failedPreload(problem, pending.dispatch));
    else if (pending) {
      if (pending.query?.stopTimer) clearTimeout(pending.query.stopTimer);
      pending.reply(failedCell(pending.query?.stopping ?? problem, pending.dispatch));
    }
  }

  private stopQuery(query: QueryState, problem: StopProblem, detail: PythonQueryObservation['problem']): void {
    if (query.stopping) return;
    query.stopping = problem;
    query.observation.problem = detail;
    query.observation.stop_origin = problem === 'TIMEOUT' ? 'cell_deadline' : problem === 'CANCELLED' ? 'operator' : null;
    try { if (detail !== null) query.options.onStop?.(problem, detail); } finally { query.abort.abort(); }
  }

  private interrupt(problem: StopProblem, detail: PythonQueryObservation['problem'] =
    problem === 'TOOL_ERROR' ? 'PROTOCOL' : problem): void {
    const pending = this.pending;
    if (pending?.kind === 'cell' && pending.query) {
      if (!pending.query.stopping) {
        this.stopQuery(pending.query, problem, detail);
        this.child?.kill('SIGUSR1');
        pending.query.stopTimer = setTimeout(() => {
          this.failPending(problem);
          void this.close();
        }, 1700);
      }
      return;
    }
    if (this.pending) this.child?.kill('SIGUSR1');
    this.failPending(problem);
    void this.close();
  }

  close(): Promise<boolean> {
    return this.cleanup ??= (async () => {
      this.closed = true;
      if (this.pending) {
        if (this.pending.kind === 'cell' && this.pending.query) this.stopQuery(this.pending.query, 'CANCELLED', 'CANCELLED');
        this.child?.kill('SIGUSR1');
      }
      this.failPending('CANCELLED');
      this.child?.stdin.end();
      if (!this.joined) return true;
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([this.joined, new Promise<boolean>(done => {timer = setTimeout(() => done(false), 1700);})]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    })();
  }
}
