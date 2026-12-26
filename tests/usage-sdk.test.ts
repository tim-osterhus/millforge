import {SessionManager} from '@earendil-works/pi-coding-agent';
import {describe, expect, it} from 'vitest';

const usage = (input: number) => ({input, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: input + 5, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}});

/** Why a review's cost comes from its own records: Pi's usage entries are a display, not an account. */
describe('usage that an extension reports to a public Pi session', () => {
  it('is added again for a repeated report, and has no form for an unknown amount', () => {
    const session = SessionManager.inMemory(process.cwd());
    for (let i = 0; i < 2; i++) session.appendUsage('subagent', 'fixture', 'model', usage(40), 'review 1');
    const entries = session.getEntries().filter(entry => entry.type === 'usage');
    expect(entries.map(entry => entry.usage.input)).toEqual([40, 40]);
    expect(new Set(entries.map(entry => entry.id)).size).toBe(2);
    // @ts-expect-error Unknown usage is not accepted, and zero would be wrong.
    const unknown = () => session.appendUsage('subagent', 'fixture', 'model', undefined, 'review 2');
    expect(typeof unknown).toBe('function');
  });
});
