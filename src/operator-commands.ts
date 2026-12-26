/** Millforge's own commands, started from the terminal UI. The launcher owns them, so that the session never holds the operator's environment. */
import {type ChildProcess, spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

export interface CommandResult {code: number | null; stdout: string; stderr: string}
export type CommandMessage = {command: number; args: string[]} | {cancel: number};
export type CommandReply = {command: number; result: CommandResult};
/** What the session's extension uses. A cancelled command still reports its own end. */
export interface Commands { run(args: string[]): {done: Promise<CommandResult>; cancel: () => void} }

/** The options of each command, all with one value. A profile command takes one directory instead. */
const allowed = new Map<string, string[] | null>([
  ['optimize prepare', ['--campaign', '--output']], ['optimize run', ['--campaign', '--approval']], ['optimize inspect', ['--campaign']],
  ['optimize adopt', ['--campaign', '--report', '--approval', '--destination']], ['profile select', null], ['profile show', null],
]);
function permitted([command, subcommand, ...rest]: string[]): boolean {
  const options = allowed.get(`${command} ${subcommand}`);
  if (options === undefined) return false;
  if (options === null) return rest.length === 1 && !rest[0]!.startsWith('-');
  return rest.length % 2 === 0 && rest.every((value, at) => at % 2 === 1 ? !value.startsWith('--') : [...options, '--optimizer-bin'].includes(value) && rest.indexOf(value) === at);
}
/** True if a command's processes may have outlived it. The optimizer says so itself, unless it was killed. */
export function unproven({code, stdout, stderr}: CommandResult): boolean {
  if (code !== null && code !== 3) return false;
  if (stderr.includes('OPTIMIZER_CLOSURE_UNCERTAIN')) return true;
  try { return ['uncertain', undefined].includes((JSON.parse(stdout) as {status?: string}).status); } catch { return true; }
}
const maxOutput = 4 * 1024 * 1024;

/** The launcher's side. */
export class OperatorCommands {
  private readonly active = new Map<number, {child: ChildProcess; closed: Promise<unknown>}>();
  private stopped = false;
  private doubtful = false;
  constructor(private readonly reply: (message: CommandReply) => void, private readonly env: NodeJS.ProcessEnv) {}
  get running(): number { return this.active.size; }

  handle(message: CommandMessage): void {
    if ('cancel' in message) { this.active.get(message.cancel)?.child.kill('SIGTERM'); return; }
    const {command, args} = message, refused = (text: string): void => this.reply({command, result: {code: 2, stdout: '', stderr: JSON.stringify({code: 'INVALID_INPUT', message: text})}});
    if (this.stopped || this.active.has(command) || !permitted(args)) { refused('this command is not available here'); return; }
    // Its own session keeps a signal for the terminal away from it. The IPC channel tells it when the launcher is gone.
    const child = spawn(process.execPath, [fileURLToPath(new URL('./cli.js', import.meta.url)), ...args], {env: {...this.env, MILLFORGE_OPERATOR_COMMAND: '1'}, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc']});
    const output = {stdout: '', stderr: ''};
    for (const name of ['stdout', 'stderr'] as const) child[name]!.setEncoding('utf8').on('data', (text: string) => { output[name] = (output[name] + text).slice(0, maxOutput); });
    const closed = new Promise<void>(resolve => {
      child.once('error', () => { if (child.pid === undefined) { this.active.delete(command); refused('the command could not start'); resolve(); } });
      child.once('close', (ended, signal) => {
        // The optimizer starts only after the command handles SIGTERM. A command that SIGTERM ended without output had started nothing.
        const code = ended ?? (signal === 'SIGTERM' && !output.stdout && !output.stderr ? 143 : null);
        this.active.delete(command); this.doubtful ||= args[1] === 'run' && unproven({code, ...output}); this.reply({command, result: {code, ...output}}); resolve();
      });
    });
    this.active.set(command, {child, closed});
  }

  /** Cancel what still runs and wait for its end, at most until `enough`. `left` did not end, and `unproven` may have left processes. */
  async close(enough: Promise<unknown>, milliseconds = 30000): Promise<{left: number[]; unproven: boolean}> {
    this.stopped = true;
    for (const {child} of this.active.values()) child.kill('SIGTERM');
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all([...this.active.values()].map(item => item.closed)), enough, new Promise(resolve => { timer = setTimeout(resolve, milliseconds); })]);
    clearTimeout(timer);
    const left = [...this.active.values()].map(item => item.child);
    // Nothing of them may keep the launcher alive. They have been told to stop, and go on doing so.
    for (const child of left) { child.stdout?.destroy(); child.stderr?.destroy(); if (child.connected) child.disconnect(); child.unref(); }
    return {left: left.map(child => child.pid!), unproven: this.doubtful};
  }
}

/** The session's side, over the launcher's IPC channel. */
export function remoteCommands(send: (message: CommandMessage) => void): Commands & {receive: (reply: CommandReply) => void; lost: () => void} {
  const waiting = new Map<number, (result: CommandResult) => void>();
  let count = 0;
  const finish = (command: number, result: CommandResult): void => { waiting.get(command)?.(result); waiting.delete(command); };
  const gone = {code: null, stdout: '', stderr: JSON.stringify({code: 'IO_ERROR', message: 'the Millforge launcher is gone'})};
  return {
    run(args) {
      const command = ++count, done = new Promise<CommandResult>(resolve => waiting.set(command, resolve));
      try { send({command, args}); } catch { finish(command, gone); }
      return {done, cancel: () => { try { send({cancel: command}); } catch { /* `lost` ends it. */ } }};
    },
    receive: ({command, result}) => finish(command, result),
    lost: () => { for (const command of [...waiting.keys()]) finish(command, gone); },
  };
}
