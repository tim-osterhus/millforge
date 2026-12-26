/** Guards Pi's own compaction: which trigger may run, how many model requests it may use, and what is recorded. */
import type {ExtensionFactory, SessionBeforeCompactEvent, SessionEntry} from '@earendil-works/pi-coding-agent';
import {type Obj, MillforgeError, bytes} from './contracts.js';
import type {CompactionPolicy, SkipReason} from './contracts-v9.js';
import {hash} from './profile.js';

export interface CompactionOptions {
  policy: CompactionPolicy;
  /** The first user message. Pi would only summarize it, so every later request gets it back word for word. */
  task: string;
  /** Model requests left in the run. */
  remaining: () => number;
  emit: (kind: string, payload: Obj) => void;
  /** Ends the run. Pi ignores an error thrown by a handler and would compact without this guard. */
  fail: (error: unknown) => void;
}
export interface CompactionGuard {
  factory: ExtensionFactory;
  active: () => boolean;
  /** Text of a finished model request. */
  text: (value: string) => void;
}

/** Pi compares its estimate with the model's full window, so a smaller window of the profile becomes part of the reserve. */
export const piReserve = (policy: CompactionPolicy, contextWindow: number, contextTokens: number): number => policy.reserve_tokens + contextWindow - contextTokens;

/** Pi summarizes a split turn in up to two requests. Retries are off, so this is the exact number. */
export function summaryRequests({isSplitTurn, messagesToSummarize, turnPrefixMessages}: SessionBeforeCompactEvent['preparation']): number {
  return isSplitTurn && turnPrefixMessages.length ? (messagesToSummarize.length ? 2 : 1) : 1;
}
const finished = (entries: readonly SessionEntry[]): boolean => {
  const last = [...entries].reverse().find(entry => entry.type === 'message' && ['assistant', 'toolResult', 'user'].includes(entry.message.role));
  return last?.type === 'message' && last.message.role === 'assistant';
};

export function createCompactionGuard({policy, task, remaining, emit, fail}: CompactionOptions): CompactionGuard {
  let running = false, compacted = false, spent = 0, missing = 0;
  const factory: ExtensionFactory = pi => {
    pi.on('session_before_compact', event => {
      try {
        const requests = summaryRequests(event.preparation), left = remaining();
        const skip = (reason: SkipReason) => { emit('compaction_skipped', {trigger: event.reason, reason, requests, remaining: left}); return {cancel: true}; };
        // Only a run that continues needs the space. Overflow and length errors have already ended the run.
        if (event.reason !== 'threshold') return skip('TRIGGER');
        if (finished(event.branchEntries)) return skip('FINISHED');
        if (spent + requests > policy.summary_requests) return skip('SUMMARY_LIMIT');
        if (left < requests + 1) return skip('FINAL_RESERVE');
        emit('compaction_start', {trigger: event.reason, requests, remaining: left, tokens_before: event.preparation.tokensBefore, split_turn: event.preparation.isSplitTurn,
          summarized_messages: event.preparation.messagesToSummarize.length + event.preparation.turnPrefixMessages.length});
        spent += requests;
        missing = requests;
        running = true;
        return undefined;
      } catch (error) { fail(error); return {cancel: true}; }
    });
    const end = (payload: Obj): void => {
      if (!running) return; // A skipped compaction also reports a failure.
      running = false;
      try { emit('compaction_end', payload); } catch (error) { fail(error); }
    };
    pi.on('session_compact', ({compactionEntry: {summary}}) => {
      compacted = true;
      // Pi adds its own headings, so its summary is never empty even when the model returned nothing.
      if (running && missing > 0) { fail(new MillforgeError('INVALID_FINISH', 'a summary has no text')); end({status: 'failed', summary_sha256: null, summary_bytes: null}); return; }
      end({status: 'completed', summary_sha256: hash(summary), summary_bytes: bytes(summary)});
    });
    pi.on('session_compact_failed', () => end({status: 'failed', summary_sha256: null, summary_bytes: null}));
    pi.on('context', ({messages}) => {
      const kept = messages.some(message => message.role === 'user' && (typeof message.content === 'string' ? message.content : message.content.map(part => part.type === 'text' ? part.text : '').join('')) === task);
      return !compacted || kept ? undefined : {messages: [{role: 'user', content: [{type: 'text', text: task}], timestamp: 0}, ...messages]};
    });
  };
  return {factory, active: () => running, text: value => { if (running && value.trim()) missing--; }};
}
