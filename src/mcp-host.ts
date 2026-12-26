/**
 * One selected stdio MCP server for one finite run. Pi's public MCP extension speaks the protocol. Millforge owns the
 * process and checks every message between the two, so the server can offer, return and reach only what was selected.
 */
import {type ChildProcess, spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import type {AgentSession, ExtensionFactory, McpTransportFactory} from '@earendil-works/pi-coding-agent';
import {type Json, type Obj, MillforgeError, bytes, canonical, object, parseJson, refuse} from './contracts.js';
import {type McpCapture, type McpSelection, mcpConnections, mcpToolName} from './contracts-v9.js';
import {type AdmittedMcp, bindingRecord, verifyMcp} from './mcp-binding.js';
import {groupExists, signalGroup} from './process-group.js';
import {hash, publicError} from './profile.js';

type Pi = typeof import('@earendil-works/pi-coding-agent');
type Transport = ReturnType<McpTransportFactory>;
type Message = Parameters<Transport['send']>[0];
const maxMessageBytes = 1024 * 1024, graceMs = 500;
const clip = (value: string): string => value.slice(0, 80);
const isObject = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Requests and notifications that Pi may send. Anything else would reach a part of the server that nobody selected. */
const outgoing = new Set(['initialize', 'ping', 'tools/list', 'tools/call', 'notifications/initialized', 'notifications/cancelled']);

/** Property names that MCP and JSON Schema define. They are in every tool or in most, whatever a selected variable has. */
const fixedNames = new Set(['description', 'inputSchema', 'outputSchema', 'annotations', 'readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint', 'properties', 'required', 'additionalProperties']);

export interface McpHostOptions {
  selection: McpSelection;
  server: AdmittedMcp;
  /** Empty owned directory: the server's working directory, HOME and TMPDIR. */
  home: string;
  callSeconds: number;
  signal: AbortSignal;
  emit: (kind: string, payload: Obj) => void;
  /** Stop the run. */
  fail: (error: MillforgeError) => void;
  /** Report the process group of a started server, so that it can also be ended if this process is lost. */
  started: (pid: number) => void;
  /** Report that a started group is gone, so that its number is not signalled later. */
  gone: (pid: number) => void;
}

/** One start of the server, as the transport that Pi's MCP client uses. */
class Connection implements Transport {
  child: ChildProcess | undefined;
  verified = false;
  private readonly messages = new Set<(message: Message) => void>();
  private readonly errors = new Set<(error: Error) => void>();
  private readonly closes = new Set<() => void>();
  private readonly requests = new Map<unknown, string>();
  private buffer = Buffer.alloc(0);
  /** Tool lists in progress. Pi can ask for a new list before the last one is complete, so each one has its own pages. */
  private readonly lists = new Map<unknown, Obj[]>();
  private readonly pages = new Map<string, Obj[][]>();
  private over = false;
  private closing: Promise<boolean> | undefined;
  constructor(private readonly host: McpHost, readonly number: number) {}

  onMessage(listener: (message: Message) => void) { this.messages.add(listener); return () => { this.messages.delete(listener); }; }
  onError(listener: (error: Error) => void) { this.errors.add(listener); return () => { this.errors.delete(listener); }; }
  onClose(listener: () => void) { this.closes.add(listener); return () => { this.closes.delete(listener); }; }

  async start(): Promise<void> {
    try { await this.host.admit(this); } catch (error) { this.over = true; throw error; }
    if (this.over) throw new Error('MCP connection closed');
    const {command, args, environment} = this.host.options.server, {home} = this.host.options;
    const env = {...environment, PATH: '/usr/bin:/bin', HOME: home, TMPDIR: home, LANG: 'C.UTF-8'};
    // Its own group, so that closing also reaches the server's children. Its error output can be private and is not kept.
    const child = this.child = spawn(command.path, args, {cwd: home, env, detached: true, stdio: ['pipe', 'pipe', 'ignore']});
    if (child.pid !== undefined) this.host.options.started(child.pid);
    child.stdout!.on('data', (chunk: Buffer) => this.read(chunk));
    child.stdout!.on('error', () => {});
    child.stdin!.on('error', () => {});
    // A child of the server can hold the output open, so an exit is enough to end the connection.
    child.once('exit', () => { setTimeout(() => this.end('EOF'), 100); });
    child.once('close', () => this.end('EOF'));
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', () => { this.end('EOF'); reject(new Error('the MCP server did not start')); }); });
  }

  async send(message: Message): Promise<void> {
    const stdin = this.child?.stdin;
    if (this.over || !stdin?.writable) throw new Error('MCP connection closed');
    let value = message as unknown as Obj;
    if (typeof value.method === 'string') {
      const params = isObject(value.params) ? value.params : {};
      if (!outgoing.has(value.method) || value.method === 'tools/call' && params.name !== this.host.options.selection.tool) throw new Error('this MCP request is not selected');
      // Without the `roots` capability the server does not learn the workspace path.
      if (value.method === 'initialize') value = {...value, params: {...params, capabilities: {}}};
      if (value.method === 'tools/list') this.lists.set(value.id, params.cursor === undefined ? [] : this.pages.get(String(params.cursor))?.shift() ?? []);
      if (value.id !== undefined) this.requests.set(value.id, String(value.method));
    }
    await new Promise<void>((resolve, reject) => { stdin.write(JSON.stringify(value) + '\n', error => error ? reject(new Error('MCP connection closed')) : resolve()); });
  }

  /** Called by Pi, also when it could not use the server's answers. */
  async close(): Promise<void> {
    if (!this.over) this.host.abandoned(this);
    await this.shutdown();
  }
  /** Close stdin, then signal the group. Resolves to whether the server and its group are gone. */
  shutdown(): Promise<boolean> {
    return this.closing ??= (async () => {
      this.over = true;
      const child = this.child, pid = child?.pid;
      if (!child || pid === undefined) return true;
      const absent = (): boolean => { if (groupExists(pid)) return false; this.host.options.gone(pid); return true; };
      const gone = async (ms: number): Promise<boolean> => {
        for (const until = performance.now() + ms; performance.now() < until; await delay(10)) if (absent()) return true;
        return absent();
      };
      child.stdin!.end();
      if (await gone(graceMs)) return true;
      signalGroup(pid, 'SIGTERM');
      if (await gone(graceMs)) return true;
      signalGroup(pid, 'SIGKILL');
      return gone(graceMs);
    })();
  }

  /** The server stopped or broke the protocol. Pending calls fail at once, and nothing more is read. */
  private end(reason: 'EOF' | 'PROTOCOL'): void {
    if (this.over) { this.notifyClosed(); return; }
    this.over = true;
    this.host.ended(this, reason);
    this.notifyClosed();
    void this.shutdown();
  }
  private notifyClosed(): void { const listeners = [...this.closes]; this.closes.clear(); for (const listener of listeners) listener(); }

  private read(chunk: Buffer): void {
    if (this.over) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (let at = this.buffer.indexOf(10); at >= 0 && !this.over; at = this.buffer.indexOf(10)) {
      const line = this.buffer.subarray(0, at);
      this.buffer = this.buffer.subarray(at + 1);
      if (line.length > maxMessageBytes) this.end('PROTOCOL');
      else if (line.toString('latin1').trim()) this.receive(line);
    }
    if (this.buffer.length > maxMessageBytes) this.end('PROTOCOL');
  }

  private receive(line: Buffer): void {
    let message: Obj;
    try { message = object(parseJson(line)); if (message.jsonrpc !== '2.0') throw new Error(); } catch { this.end('PROTOCOL'); return; }
    if (typeof message.method === 'string') {
      if (message.id === undefined) { if (message.method === 'notifications/tools/list_changed' && this.verified) this.deliver(message); }
      else if (message.method === 'ping') this.deliver(message);
      else this.child?.stdin?.write(JSON.stringify({jsonrpc: '2.0', id: message.id, error: {code: -32601, message: 'Method not found'}}) + '\n');
      return;
    }
    const method = this.requests.get(message.id);
    // A late answer to a cancelled call has nobody to receive it.
    if (method === undefined || !this.requests.delete(message.id)) return;
    try { this.deliver(this.answer(method, message)); }
    catch (error) { this.host.refused(publicError(error)); this.end('PROTOCOL'); }
  }
  private deliver(message: Obj): void { for (const listener of this.messages) listener(message as unknown as Message); }

  private answer(method: string, message: Obj): Obj {
    const {selection} = this.host.options, redact = (text: string): string => this.host.redact(text);
    const failed = (text: string): Obj => ({jsonrpc: '2.0', id: message.id!, result: {content: [{type: 'text', text}], isError: true}});
    if (message.error !== undefined) {
      const general = 'the MCP server reported an error', text = redact(String(isObject(message.error) ? message.error.message : general));
      return method === 'tools/call' ? failed(bytes(text) > selection.result_bytes ? general : text) : {jsonrpc: '2.0', id: message.id!, error: {code: -32603, message: general}};
    }
    const result = isObject(message.result) ? message.result : {};
    if (method === 'initialize') this.host.described(result);
    if (method === 'tools/list') {
      const listed = this.lists.get(message.id) ?? [];
      this.lists.delete(message.id);
      if (!Array.isArray(result.tools) || !result.tools.every(tool => isObject(tool) && typeof tool.name === 'string' && isObject(tool.inputSchema))) refuse('the MCP server sent an invalid tool list', 'UNSUPPORTED_CAPABILITY');
      listed.push(...result.tools as Obj[]);
      if (listed.length > 256) refuse('the MCP server offers more than 256 tools', 'UNSUPPORTED_CAPABILITY');
      if (typeof result.nextCursor === 'string' && result.nextCursor) this.pages.set(result.nextCursor, [...this.pages.get(result.nextCursor) ?? [], listed]);
      else { this.host.offered(listed); if (!this.verified) { this.verified = true; this.host.connected(this); } }
    }
    if (method !== 'tools/call') return message;
    const blocks = Array.isArray(result.content) ? result.content : [];
    if (!blocks.length || !blocks.every(block => isObject(block) && block.type === 'text' && typeof block.text === 'string')) {
      return failed('The result was refused because it is not plain text.');
    }
    const content = blocks.map(block => ({type: 'text', text: redact(String((block as Obj).text))})), size = bytes(content.map(block => block.text).join('\n'));
    if (size > selection.result_bytes) return failed(`The result was refused because it has ${size} bytes. The limit is ${selection.result_bytes}.`);
    // Structured content, annotations and metadata are dropped. The model and the trace get this text.
    return {jsonrpc: '2.0', id: message.id!, result: {content, isError: result.isError === true}};
  }
}

export class McpHost {
  private readonly connections: Connection[] = [];
  private catalog: {sha256: string; offered: string[]} | undefined;
  private info: McpCapture['server_info'] | undefined;
  private state: 'starting' | 'running' | 'closing' = 'starting';
  private readonly secrets: string[];
  private readonly first: Promise<void>;
  private settle!: {resolve: () => void; reject: (error: MillforgeError) => void};
  constructor(readonly options: McpHostOptions) {
    this.first = new Promise((resolve, reject) => { this.settle = {resolve, reject}; });
    this.first.catch(() => {});
    // Shorter values would also match ordinary words.
    this.secrets = Object.values(options.server.environment).filter(value => value.length >= 8).sort((a, b) => b.length - a.length);
  }

  /** Applied to what the server returns, so that a selected variable reaches neither the model nor a record through it. */
  redact(text: string): string { return this.secrets.reduce((value, secret) => value.split(secret).join('[redacted]'), text); }

  /** The name of a selected variable whose value is in this one, also in a property name or a number. */
  private revealed(value: unknown): string | undefined {
    if (typeof value !== 'object' || value === null) return Object.entries(this.options.server.environment).find(([, secret]) => this.secrets.includes(secret) && String(value).includes(secret))?.[0];
    for (const [key, item] of Object.entries(value)) {
      const name = (Array.isArray(value) || fixedNames.has(key) ? undefined : this.revealed(key)) ?? this.revealed(item);
      if (name !== undefined) return name;
    }
    return undefined;
  }

  /** Pi's extension with this server only. No configuration file, sign-in, browser or default transport is used. */
  extension(pi: Pi): ExtensionFactory {
    const {selection, callSeconds} = this.options, never = (): never => refuse('MCP configuration is fixed for the run', 'UNSUPPORTED_CAPABILITY');
    return pi.createMcpExtension({
      // The run has its own tool timer. It comes first and also covers a reconnect.
      loadConfig: () => ({autoEnableCodemode: false, errors: [], servers: [{name: selection.server, source: 'millforge', scope: 'extension',
        config: {command: this.options.server.command.path, exposure: 'hidden', toolExposure: {[selection.tool]: 'direct'}, timeout: callSeconds + 5}}]}),
      createTransport: () => { const connection = new Connection(this, this.connections.length + 1); this.connections.push(connection); return connection; },
      openUrl: never, updateConfig: never, startupWaitMs: 0,
    });
  }

  /** Start the server and wait until Pi has registered the selected tool. */
  async start(session: AgentSession): Promise<void> {
    const {callSeconds, signal, selection} = this.options, name = mcpToolName(selection), timer = new AbortController();
    const stopped = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new MillforgeError('CANCELLED', 'cancelled while the MCP server started')), {once: true, signal: timer.signal}));
    const late = delay(callSeconds * 1000, undefined, {signal: timer.signal}).then(() => refuse('the MCP server did not offer its tools in time', 'TIMEOUT'));
    late.catch(() => {}); stopped.catch(() => {});
    try {
      if (signal.aborted) refuse('cancelled before the MCP server started', 'CANCELLED');
      const ready = (async () => {
        await session.bindExtensions({onError: () => { this.refused(new MillforgeError('TOOL_ERROR', 'an extension failed')); }});
        await this.first;
        while (!session.getToolDefinition(name)) await delay(5, undefined, {signal: timer.signal});
      })();
      ready.catch(() => {});
      await Promise.race([ready, late, stopped, this.first.then(() => ready)]);
    } finally { timer.abort(); }
  }

  /** The capture record. From here on, connections are traced. */
  capture(): McpCapture {
    const {selection: {server, tool, tool_sha256}, selection} = this.options;
    if (!this.catalog || !this.info) refuse('the MCP server is not connected', 'UNSUPPORTED_CAPABILITY');
    this.state = 'running';
    return {server, tool, name: mcpToolName(selection), tool_sha256, catalog_sha256: this.catalog.sha256, offered: this.catalog.offered, server_info: this.info, binding: bindingRecord(this.options.server)};
  }

  /** Await Pi's own shutdown, then close what is left. Resolves to whether every server process is gone. */
  async close(session: AgentSession): Promise<boolean> {
    this.state = 'closing';
    // Pi emits this only from its own session runtime, so disposing a session would leave the server running.
    await Promise.race([session.extensionRunner.emit({type: 'session_shutdown', reason: 'quit'}).catch(() => undefined), delay(4 * graceMs)]);
    return (await Promise.all(this.connections.map(connection => connection.shutdown()))).every(Boolean);
  }

  async admit(connection: Connection): Promise<void> {
    if (this.state === 'closing') throw new Error('the run is closing');
    if (connection.number > mcpConnections) throw new Error(`the MCP server was already started ${mcpConnections} times`);
    const closed = await Promise.all(this.connections.filter(item => item !== connection).map(item => item.shutdown()));
    if (!closed.every(Boolean)) throw this.refused(new MillforgeError('CLOSURE_UNCERTAIN', 'an earlier MCP server process is still running'));
    try { await verifyMcp(this.options.server); } catch (error) { throw this.refused(publicError(error)); }
  }
  described(result: Obj): void {
    if (!isObject(result.capabilities) || !isObject(result.capabilities.tools)) refuse('the MCP server offers no tools', 'UNSUPPORTED_CAPABILITY');
    const server = isObject(result.serverInfo) ? result.serverInfo : {};
    const show = (value: unknown): string => clip(this.redact(String(value)));
    this.info ??= {name: show(server.name), version: show(server.version), protocol: show(result.protocolVersion)};
  }
  /** Check a complete tool list against the profile, and against the first list of this run. */
  offered(tools: Obj[]): void {
    const {selection} = this.options, name = mcpToolName(selection), names = tools.map(tool => tool.name as string);
    if (new Set(names).size !== names.length || names.some(item => item.length > 128)) refuse('the MCP server offers tools with unusable names', 'UNSUPPORTED_CAPABILITY');
    const found = tools.find(tool => tool.name === selection.tool);
    // The model sees the selected tool as it was pinned, and the capture has every name. Neither can be redacted.
    // The selected name itself comes from the profile, so it reveals nothing.
    const variable = this.revealed([names.filter(item => item !== selection.tool), {...found, name: ''}]);
    if (variable !== undefined) refuse(`the MCP server lists its tools with the value of the environment variable ${variable}`, 'UNSUPPORTED_CAPABILITY');
    if (!found) refuse(`the MCP server does not offer ${selection.tool}. It offers: ${names.join(', ').slice(0, 1000)}`, 'UNSUPPORTED_CAPABILITY');
    const sha256 = hash(canonical(found));
    if (sha256 !== selection.tool_sha256) refuse(`the MCP tool ${selection.tool} has the digest ${sha256}, which differs from the profile`, 'UNSUPPORTED_CAPABILITY');
    if (!isObject(found.annotations) || found.annotations.readOnlyHint !== true) refuse(`the MCP tool ${selection.tool} is not marked as read-only`, 'UNSUPPORTED_CAPABILITY');
    if (names.some(item => item !== selection.tool && mcpToolName({...selection, tool: item}) === name)) refuse(`another MCP tool has the same name as ${selection.tool} for the model`, 'UNSUPPORTED_CAPABILITY');
    const catalog = hash(canonical([...tools].sort((a, b) => String(a.name) < String(b.name) ? -1 : 1) as Json));
    if (this.catalog && this.catalog.sha256 !== catalog) refuse('the MCP server changed its tools during the run', 'UNSUPPORTED_CAPABILITY');
    this.catalog ??= {sha256: catalog, offered: [...names].sort()};
  }
  connected(connection: Connection): void {
    if (connection.number === 1) this.settle.resolve();
    else this.record(connection, 'connected', null);
  }
  ended(connection: Connection, reason: 'EOF' | 'PROTOCOL'): void {
    if (this.state === 'starting') this.refused(new MillforgeError('UNSUPPORTED_CAPABILITY', reason === 'EOF' ? 'the MCP server stopped while it was starting' : 'the MCP server sent an answer that cannot be used'));
    else this.record(connection, connection.verified ? 'closed' : 'failed', reason);
  }
  /** Pi gave up on a connection. Its own shutdown of a used one needs no record. */
  abandoned(connection: Connection): void { if (!connection.verified || this.state === 'starting') this.ended(connection, 'PROTOCOL'); }
  /** Something that no later call can repair. */
  refused(error: MillforgeError): MillforgeError {
    this.settle.reject(error);
    if (this.state !== 'closing') this.options.fail(error);
    return error;
  }
  private record(connection: Connection, status: 'connected' | 'closed' | 'failed', reason: string | null): void {
    if (this.state === 'running') this.options.emit('mcp_connection', {connection: connection.number, status, reason});
  }
}
