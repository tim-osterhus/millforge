/** Signals for owned process groups. */
function send(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    // macOS reports EPERM for a group whose only member has exited and awaits reaping.
    // The group still exists, so callers keep waiting or report uncertain closure.
    if (code === 'EPERM') return true;
    throw error;
  }
}
export function groupExists(pid: number): boolean { return send(pid, 0); }
export function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void { if (pid) send(pid, signal); }
