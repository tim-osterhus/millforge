import {afterEach,describe,expect,it,vi} from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {tmpdir} from 'node:os';
import {fork,spawn,type ChildProcess} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {executableIdentity,verifyExecutables,runInvocation} from '../src/lifecycle.js';
import {type ProfileV1,parseJson,validateProfile as validateAnyProfile} from '../src/contracts.js';
const validateProfile=(value:unknown):ProfileV1=>validateAnyProfile(value) as ProfileV1;
import {loadProfile} from '../src/profile.js';
import {inspectRun} from '../src/artifacts.js';
const roots:string[]=[],children:ChildProcess[]=[];afterEach(async()=>{for(const child of children.splice(0))if(child.exitCode===null)child.kill('SIGKILL');for(const root of roots.splice(0))await fs.rm(root,{recursive:true,force:true});});
async function root(){const value=await fs.mkdtemp(path.join(tmpdir(),'millforge-lifecycle-'));roots.push(value);return value;}
async function runtime(plan:unknown[],options:{mode?:'generate'|'agent';tools?:string[];limits?:Record<string,number>;path?:string;jsonTerminal?:boolean}={}){
  const dir=await root(),profileDir=path.join(dir,'profile');await fs.mkdir(profileDir);const peer=fork(new URL('./fixtures/m2/fake-http-peer.mjs',import.meta.url),[],{stdio:['ignore','ignore','ignore','ipc']});children.push(peer);
  const baseUrl=await new Promise<string>((resolve,reject)=>{peer.once('error',reject);peer.on('message',(m:unknown)=>{const value=m as {type:string;baseUrl:string};if(value.type==='ready')resolve(value.baseUrl);});peer.send({type:'start',api:'openai-completions',plan});});
  const p=validateProfile(parseJson(await fs.readFile(new URL(`../profiles/${options.mode??'generate'}/profile.json`,import.meta.url))));p.model.id='m2-fake';p.model.base_url=baseUrl+'/v1';p.model.credential_env=null;p.tools=options.tools??[];if(options.jsonTerminal)p.terminal={format:'json-object',required_keys:['ok'],outcome_key:null,outcomes:[]};p.limits.elapsed_seconds=10;p.limits.model_timeout_seconds=5;p.limits.tool_timeout_seconds=5;Object.assign(p.limits,options.limits);await fs.writeFile(path.join(profileDir,'profile.json'),JSON.stringify(p));const loaded=await loadProfile(profileDir),requestFile=path.join(dir,'request.json');await fs.writeFile(requestFile,JSON.stringify({schema:'millforge-request/v1',request_id:'lifecycle',profile_id:p.profile_id,profile_digest:loaded.digest,expected_mode:p.mode,task:'finite',context:[],workspace:p.mode==='agent'?dir:null,limits:{},correlation:{}}));const out=path.join(dir,'run');if(options.path==='/millforge-missing-path'){await fs.mkdir(path.join(dir,'.pi','agent','bin'),{recursive:true});await fs.writeFile(path.join(dir,'.pi','agent','bin','fd'),'HOME_BIN_SENTINEL',{mode:0o700});}
  let diagnostic='';const child=spawn(process.execPath,[path.resolve('dist/node/src/cli.js'),'run','--profile',profileDir,'--request',requestFile,'--output-dir',out],{env:{HOME:dir,PATH:options.path??process.env.PATH??'',DONT_LEAK:'credential-sentinel'},stdio:['ignore','ignore','pipe']});children.push(child);child.stderr.on('data',data=>diagnostic+=String(data));const done=new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});return {dir,profileDir,requestFile,out,peer,child,done,diagnostic:()=>diagnostic};
}
async function stopPeer(peer:ChildProcess){if(peer.exitCode!==null)return;await new Promise<void>(resolve=>{peer.once('exit',()=>resolve());peer.send({type:'stop'});});}
describe('lifecycle::preadmission and executable identity',()=>{
  it('cancels before start without creating an owned output tree',async()=>{const dir=await root(),abort=new AbortController();abort.abort();await expect(runInvocation({request:'unused',outputDir:path.join(dir,'never'),env:{},signal:abort.signal})).rejects.toMatchObject({code:'CANCELLED'});expect(await fs.readdir(dir)).toEqual([]);});
  it('admits only explicit PATH bytes and refuses changed executables',async()=>{const dir=await root(),bin=path.join(dir,'fd');await fs.writeFile(bin,'#!/bin/sh\nprintf original\n',{mode:0o700});const admitted=await executableIdentity('fd',dir);expect(admitted.path).toBe(bin);await verifyExecutables([admitted]);await fs.writeFile(bin,'#!/bin/sh\nprintf changed\n',{mode:0o700});await expect(verifyExecutables([admitted])).rejects.toMatchObject({code:'UNSUPPORTED_CAPABILITY'});await expect(executableIdentity('rg','/millforge-missing-path')).rejects.toMatchObject({code:'UNSUPPORTED_CAPABILITY'});await fs.unlink(bin);await expect(verifyExecutables([admitted])).rejects.toMatchObject({code:'UNSUPPORTED_CAPABILITY'});});
  it('replays a cancellation accepted during asynchronous preadmission',async()=>{const dir=await root(),profileDir=path.join(dir,'profile');await fs.mkdir(profileDir);const p=validateProfile(parseJson(await fs.readFile(new URL('../profiles/generate/profile.json',import.meta.url))));p.model.base_url='http://127.0.0.1:1/v1';p.model.credential_env=null;await fs.writeFile(path.join(profileDir,'profile.json'),JSON.stringify(p));const loaded=await loadProfile(profileDir),requestFile=path.join(dir,'request.json');await fs.writeFile(requestFile,JSON.stringify({schema:'millforge-request/v1',request_id:'cancel-preadmission',profile_id:p.profile_id,profile_digest:loaded.digest,expected_mode:'generate',task:'finite',context:[],workspace:null,limits:{},correlation:{}}));const abort=new AbortController(),env:NodeJS.ProcessEnv={get PATH(){abort.abort();return process.env.PATH??'';}};const built=await import(pathToFileURL(path.resolve('dist/node/src/lifecycle.js')).href) as typeof import('../src/lifecycle.js');await expect(built.runInvocation({profile:profileDir,request:requestFile,outputDir:path.join(dir,'run'),env,signal:abort.signal})).rejects.toMatchObject({code:'CANCELLED'});await expect(fs.lstat(path.join(dir,'run','result.json'))).rejects.toThrow();},8000);
  it('does not import Pi, download tools or adopt populated home binaries when PATH tools are missing',async()=>{const f=await runtime([{kind:'normal'}],{mode:'agent',tools:['find'],path:'/millforge-missing-path'});expect(await f.done).toBe(2);expect(f.diagnostic()).toContain('UNSUPPORTED_CAPABILITY');expect(await fs.readFile(path.join(f.dir,'.pi','agent','bin','fd'),'utf8')).toBe('HOME_BIN_SENTINEL');await expect(fs.lstat(f.out)).rejects.toThrow();await stopPeer(f.peer);});
});
describe('lifecycle::cancel_aftermath and limits',()=>{
  it.each([
    {stop:'tool timeout',code:'TIMEOUT',status:'timeout',exit:124,limits:{tool_timeout_seconds:1}},
    {stop:'cancellation',code:'CANCELLED',status:'cancelled',exit:130,limits:{}},
    {stop:'output limit',code:'OUTPUT_LIMIT',status:'failed',exit:3,limits:{tool_output_bytes:4096}},
  ])('publishes the real cause when $stop interrupts a running Bash tool',async({stop,code,status,exit,limits})=>{
    const step={kind:'tool',toolName:'bash',toolArguments:{command:`touch started; ${stop==='output limit'?'head -c 8192 /dev/zero; ':''}sleep 20; touch late`}};
    const f=await runtime([step],{mode:'agent',tools:['bash'],limits:{elapsed_seconds:30,...limits}});
    if(stop==='cancellation'){
      await vi.waitFor(()=>fs.access(path.join(f.dir,'started')),{timeout:20000});
      f.child.kill('SIGINT');
    }
    expect(await f.done,f.diagnostic()).toBe(exit);
    const {result}=await inspectRun(f.out);
    expect(result).toMatchObject({status,diagnostic:{code},output:null,closure:{worker:'closed',tools:'closed'}});
    await expect(fs.lstat(path.join(f.dir,'late'))).rejects.toThrow();
    await stopPeer(f.peer);
  },40000);
  it('preserves a completed finite run and starts a fresh invocation after HTTP cancellation',async()=>{
    const f=await runtime([{kind:'delay',delayMs:2000}]);await new Promise<void>(resolve=>{const timer=setTimeout(resolve,10000);f.peer.on('message',(m:unknown)=>{if((m as {type:string}).type==='request'){clearTimeout(timer);resolve();}});});f.child.kill('SIGINT');f.child.kill('SIGINT');expect(await f.done).not.toBe(0);await stopPeer(f.peer);
    const result=await inspectRun(f.out);expect(['cancelled','failed']).toContain(result.result.status);expect(result.result.output).toBeNull();expect(result.result.closure.worker).toBe('closed');
    const fresh=await runtime([{kind:'normal',text:'fresh'}]);expect(await fresh.done,fresh.diagnostic()).toBe(0);expect((await inspectRun(fresh.out)).result.output).toBe('fresh');await stopPeer(fresh.peer);
  },20000);
  it('rejects an oversized single assistant chunk before retaining it',async()=>{const f=await runtime([{kind:'normal',text:'x'.repeat(2000)}],{limits:{output_bytes:16}});expect(await f.done).not.toBe(0);const result=await inspectRun(f.out);expect(result.result.output).toBeNull();expect(result.result.counts.output_bytes).toBeLessThanOrEqual(16);expect(await fs.readFile(path.join(f.out,'trace.jsonl'),'utf8')).not.toContain('x'.repeat(2000));await stopPeer(f.peer);},15000);
  it('bounds model attempts and never performs a repair call after invalid terminal JSON',async()=>{const f=await runtime([{kind:'normal',text:'not json'}],{jsonTerminal:true});expect(await f.done).not.toBe(0);const saved=await inspectRun(f.out);expect(saved.result.diagnostic?.code).toBe('INVALID_TERMINAL');expect(saved.result.counts.model_requests).toBe(1);await stopPeer(f.peer);},15000);
});

describe('lifecycle::owned tools, late writers and stuck children',()=>{
  it('signals a group whose only member has exited but is not yet reaped',async()=>{
    const {groupExists,signalGroup}=await import('../src/process-group.js');
    const child=spawn('/bin/sh',['-c','exit 0'],{detached:true,stdio:'ignore'}),pid=child.pid!;
    const closed=new Promise(resolve=>child.once('close',resolve));
    // Blocking the event loop keeps the exited child unreaped, which macOS reports as EPERM.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,300);
    expect(groupExists(pid)).toBe(true);
    expect(()=>signalGroup(pid,'SIGTERM')).not.toThrow();
    await closed;
    expect(groupExists(pid)).toBe(false);
  });
  it('keeps closure uncertain while a group cannot be signalled',async()=>{
    const {OwnedProcesses}=await import('../src/pi-host.js'),dir=await root();
    const owner=new OwnedProcesses(new AbortController().signal,performance.now()+8000,4096,5,{PATH:process.env.PATH??'',HOME:dir,TMPDIR:dir});
    await owner.operations().exec('exit 0',dir,{onData:()=>{}});
    const kill=vi.spyOn(process,'kill').mockImplementation(()=>{throw Object.assign(new Error('refused'),{code:'EPERM'});});
    try{expect(await owner.close()).toBe(false);}finally{kill.mockRestore();}
  });
  it('drains an owned process and withholds a single oversized chunk',async()=>{const {OwnedProcesses}=await import('../src/pi-host.js');const abort=new AbortController(),dir=await root();const owner=new OwnedProcesses(abort.signal,performance.now()+3000,16,2,{PATH:process.env.PATH??'',HOME:dir,TMPDIR:dir});let retained=0;await expect(owner.operations().exec(`${JSON.stringify(process.execPath)} -e 'process.stdout.write("x".repeat(8192))'`,dir,{onData:chunk=>{retained+=chunk.length;}})).rejects.toMatchObject({code:'OUTPUT_LIMIT'});expect(retained).toBe(0);expect(await owner.close()).toBe(true);expect(await owner.close()).toBe(true);},6000);
  it('kills an ignoring child through one repeated cleanup and prevents its late writer',async()=>{const {OwnedProcesses}=await import('../src/pi-host.js');const dir=await root(),abort=new AbortController(),owner=new OwnedProcesses(abort.signal,performance.now()+8000,262144,5,{PATH:process.env.PATH??'',HOME:dir,TMPDIR:dir});const file=path.join(dir,'late');const command=`${JSON.stringify(process.execPath)} -e ${JSON.stringify(`process.on('SIGTERM',()=>{});setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(file)},'late'),3000);setInterval(()=>{},1000)` )}`;const job=owner.operations().exec(command,dir,{onData:()=>{}});const rejected=job.catch(error=>error);await new Promise(resolve=>setTimeout(resolve,100));abort.abort();const one=owner.close(),two=owner.close();expect(one).toBe(two);expect(await one).toBe(true);await rejected;await expect(fs.lstat(file)).rejects.toThrow();},6000);
  it('implements public serialized credential modifications without file storage',async()=>{const {memoryCredentials}=await import('../src/pi-host.js');const store=memoryCredentials();let sequence='';await Promise.all([store.modify('selected',async()=>{await new Promise(resolve=>setTimeout(resolve,20));sequence+='a';return {type:'api_key',key:'secret'};}),store.modify('selected',async(current)=>{sequence+='b';expect(current?.type).toBe('api_key');return undefined;})]);expect(sequence).toBe('ab');expect(await store.read('selected')).toMatchObject({key:'secret'});await store.delete('selected');expect(await store.list()).toEqual([]);const abort=new AbortController();abort.abort();await expect(store.read('selected',{signal:abort.signal})).rejects.toMatchObject({code:'CANCELLED'});});
});
