import {readFile} from 'node:fs/promises';
import {describe,expect,it} from 'vitest';
import {object,parseJson,validateProfile} from '../src/contracts.js';
import {QueryLedger} from '../src/python-query-runtime.js';
import {decimalBytes,requestQuery} from '../src/contracts-v7.js';

describe('one finite context query', () => {
  it('admits only the full ordered tuple in finite agent mode', async () => {
    const source = object(parseJson(await readFile(new URL('./fixtures/codemode/profile.json',import.meta.url))));
    const extensions = ['python-exec/v1','python-context/v1','python-query/v1'];
    const p = {...source, schema:'millforge-profile/v6', tools:['python_exec'], capabilities:{extensions,packages:[]}};
    expect(validateProfile(p)).toEqual(p);
    for (const tuple of [[extensions[2]],extensions.slice(0,2),[...extensions].reverse(),[...extensions,'python-query/v1']]) {
      expect(() => validateProfile({...p,capabilities:{extensions:tuple,packages:[]}})).toThrow();
    }
    for (const schema of ['millforge-profile/v4','millforge-profile/v5']) expect(() => validateProfile({...p,schema})).toThrow();
    expect(() => validateProfile({...p,mode:'generate'})).toThrow();
    expect(() => validateProfile({...p,tools:['python_exec','query']})).toThrow();
  });

  it('represents exact large byte observations and refuses alternate spellings', () => {
    expect(decimalBytes('999999999999999999999999')).toBe(999999999999999999999999n);
    for (const n of ['1e3','+1','-0','00','1.0','9'.repeat(25),1]) expect(() => decimalBytes(n)).toThrow();
  });

  it.each([2048,2049])('holds the terminal root reserve with %i visible bytes remaining', async remaining => {
    const source = object(parseJson(await readFile(new URL('./fixtures/codemode/profile.json',import.meta.url))));
    const limits = validateProfile(source).limits;
    const ledger = new QueryLedger({...limits, model_requests:3, output_bytes:remaining+1});
    const root = ledger.start('root');
    expect(root.observeVisible('x')).toBe(true);
    ledger.finish(root,false,null,true);
    const before = ledger.counts();
    const reservation = ledger.reserve('child prompt');
    if (remaining === 2048) expect(reservation).toEqual({problem:'OUTPUT_RESERVE'});
    else expect(reservation).toMatchObject({problem:null,ordinal:2,visible:1});
    expect(ledger.counts()).toEqual(before);
    expect(before.attempts).toEqual({started:{root:1,child:0,total:1},http:{root:0,child:0,total:0}});
  });

  it('bounds worst-case encoded envelopes, identifiers, observations and escaped cell output', () => {
    const n = Number.MAX_SAFE_INTEGER, h = 'a'.repeat(64), d = '9'.repeat(24), identifier = 'x'.repeat(128);
    const size = (kind:string,payload:unknown) => Buffer.byteLength(JSON.stringify({schema:'millforge-trace/v7',
      request_id:h,sequence:n,elapsed_ms:1.7976931348623157e-100,kind,payload})+'\n');
    const start = size('query_start',{call_id:h,query_id:n,execute_id:identifier,stdin_id:identifier,attempt:n,prompt_bytes:1024,prompt_sha256:h});
    const end = size('query_end',{call_id:h,query_id:n,attempt:n,http:1,wire:'dispatched',request_bytes:d,request_sha256:h,
      response_bytes:d,visible_bytes:d,sdk_terminal:'error',reader:'not_opened',
      usage:{input_tokens:n,output_tokens:n,cache_read_tokens:n,cache_write_tokens:n,reasoning_tokens:n},
      raw_finish_count:n,raw_finish_first:'other',raw_tool_delta:false,problem:'INVALID_CHILD_TERMINAL',stop_origin:'child_deadline',
      reply_bytes:2048,reply_sha256:h});
    expect(start+end).toBeLessThanOrEqual(requestQuery.query_trace_reserve_bytes);
    expect(start+1152).toBeLessThanOrEqual(requestQuery.query_trace_reserve_bytes);
    expect(end).toBeLessThanOrEqual(1152);
    expect(size('query_refused',{call_id:h,query_id:n,side:'bridge',problem:'CHILD_REQUEST_BOUNDS'})).toBeLessThanOrEqual(requestQuery.query_trace_reserve_bytes);
    const display = 51200;
    const cell = size('tool_end',{call_id:h,status:'cancelled',text:'\u0001'.repeat(display),truncated:false,dispatch:'unknown',cell_settled:false,
      query:{query_id:n,execute_id:identifier,host_reply:'unknown',host_nested_in:n,host_nested_out:n,problem:'CHILD_REQUEST_BOUNDS',
        stop_origin:'child_deadline',bridge:{query_id:n,problem:'UNEXPECTED_STDIN',nested_in:n,nested_out:n,stdin_in:n,stdin_out:n,stdin_reply:'unknown'}}});
    expect(cell).toBeLessThanOrEqual(2048+6*display);
  });
});
