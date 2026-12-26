/** The advisory post-tool observer. It counts repeated failures and cannot change a result or start a request. */
import type {ExtensionFactory} from '@earendil-works/pi-coding-agent';
import {type FailureRun, type Observation, nextFailure} from './contracts-v9.js';

export const observerTimeoutMs = 250;
type Step = typeof nextFailure | ((...args: Parameters<typeof nextFailure>) => Promise<FailureRun | undefined>);
export interface ObserverOptions {
  threshold: number;
  signal: AbortSignal;
  /** The same redaction as the trace, so that a reader can repeat the count from saved text. */
  redact: (text: string) => string;
  timeoutMs?: number;
  /** For tests of a failing or slow observer. */
  step?: Step;
}

/**
 * Pi awaits this handler after each call, including invalid and blocked ones, and before it notifies the session.
 * `take` then gives the observation to the trace. A failure here is recorded and nothing else.
 */
export function createToolObserver({threshold, signal, redact, timeoutMs = observerTimeoutMs, step = nextFailure}: ObserverOptions): {factory: ExtensionFactory; take: (callId: string) => Observation} {
  const observations = new Map<string, Observation>(), failed = (code: string): Observation => ({status: 'failed', failures: null, flagged: false, code});
  let run: FailureRun | undefined;
  const observe = async (name: string, isError: boolean, result: unknown): Promise<Observation> => {
    let timer: NodeJS.Timeout | undefined, abort: (() => void) | undefined;
    const previous = run;
    run = undefined; // A failed observation starts the count again.
    if (signal.aborted) return failed('CANCELLED');
    try {
      const content = (result as {content?: {type: string; text?: string}[]}).content ?? [];
      const text = redact(content.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n'));
      const stopped = new Promise<string>(resolve => {
        timer = setTimeout(() => resolve('TIMEOUT'), timeoutMs);
        abort = () => resolve('CANCELLED');
        signal.addEventListener('abort', abort, {once: true});
      });
      const next = await Promise.race([Promise.resolve(step(previous, name, isError, text)), stopped]);
      if (typeof next === 'string') return failed(next);
      run = next;
      const failures = next?.count ?? 0;
      return {status: 'observed', failures, flagged: failures >= threshold, code: null};
    } catch { return failed('ERROR'); } finally {
      clearTimeout(timer);
      if (abort) signal.removeEventListener('abort', abort);
    }
  };
  return {
    factory: pi => { pi.on('tool_execution_end', async event => { observations.set(event.toolCallId, await observe(event.toolName, event.isError, event.result)); }); },
    take(callId) {
      const found = observations.get(callId) ?? failed('ERROR');
      observations.delete(callId);
      return found;
    },
  };
}
