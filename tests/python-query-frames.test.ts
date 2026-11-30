import {describe, expect, it} from 'vitest';
import {requestQuery} from '../src/contracts-v7.js';
import {BridgeFrames} from '../src/python-r1-host.js';

const marker = 0x8000_0000;
function prefix(length: number, nested = false): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(length + (nested ? marker : 0));
  return header;
}
function wire(body: string, nested = false): Buffer {
  const payload = Buffer.from(body);
  return Buffer.concat([prefix(payload.length, nested), payload]);
}

describe('Python bridge frame discriminator', () => {
  it('allows ordinary frames above the nested ceiling and observes only nested bytes', () => {
    const charge: Array<[number, boolean]> = [];
    const decoder = new BridgeFrames((count, header) => charge.push([count, header]));
    const received: Array<[unknown, boolean]> = [];
    const query = '{"type":"query","prompt":"é"}';
    const large = JSON.stringify({type: 'end', text: 'a'.repeat(requestQuery.nested_frame_max_bytes)});
    const input = Buffer.concat([wire(query, true), wire(large)]);
    for (const part of [input.subarray(0, 1), input.subarray(1, 11), input.subarray(11)]) {
      decoder.push(part, (value, nested) => received.push([value, nested]));
    }
    expect(received).toEqual([[JSON.parse(query), true], [JSON.parse(large), false]]);
    expect(charge).toEqual([[1, true], [3, true], [Buffer.byteLength(query), false]]);
  });

  it('checks an oversized nested prefix and ledger before receiving the body', () => {
    for (const length of [requestQuery.nested_frame_max_bytes + 1, requestQuery.nested_max_bytes]) {
      let charged = 0;
      const decoder = new BridgeFrames((count, header) => {
        if (!header && charged + count > requestQuery.nested_max_bytes) throw new Error('ledger exhausted');
        charged += count;
      });
      expect(() => decoder.push(prefix(length, true), () => { throw new Error('unexpected frame'); }))
        .toThrow(/byte limit|ledger exhausted/);
      expect(charged).toBe(4);
    }
  });

  it('refuses tagged frames for legacy bridges and rejects ambiguous nested JSON', () => {
    const unexpected = (): never => { throw new Error('unexpected frame'); };
    expect(() => new BridgeFrames().push(wire('{"type":"query"}', true), unexpected)).toThrow(/byte limit/);
    for (const text of ['{"prompt":"a","prompt":"b"}', '{"prompt":"\\ud800"}', '{"query_id":1e999}']) {
      expect(() => new BridgeFrames(() => {}).push(wire(text, true), unexpected)).toThrow(/JSON/);
    }
  });
});
