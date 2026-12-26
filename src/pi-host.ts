/** Private finite worker. No Pi runtime import occurs until the owned environment exists. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {spawn,type ChildProcess} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import type {AgentSession,ResourceLoader,BashOperations,ExtensionFactory,ToolDefinition} from '@earendil-works/pi-coding-agent';
import type {AssistantMessage,Credential,CredentialStore} from '@earendil-works/pi-ai';
import {type Closure,type Json,type Obj,type Profile,type ProfileV7,type ProfileV8,type Result,type RecordCode,currentRuntimeGuards,MillforgeError,bytes,canonical,object,parseJson,refuse,tightenLimits,validateTerminal} from './contracts.js';
import {finishCapture,prepareCapture,publishPreparedInputs,TraceWriter} from './artifacts.js';
import {hash,loadProfile,publicError,regularFile} from './profile.js';
import {type WorkerInput,type WorkerReply,verifyExecutables} from './lifecycle.js';
import {createBinding} from './bindings.js';
import {millforgeVersion} from './versions.js';
import {recheckRuntime,trialFetch} from './runtime-admission.js';
import {type ExtensionId,deferredTools,initialTools,portableProfile,selects} from './contracts-v9.js';
import {ToolExposure,deferredDefinitions,extensionCapture,loadExtensions} from './extension-host.js';
import {createToolObserver} from './tool-observer.js';
import {createCompactionGuard,piReserve} from './compaction.js';
import {McpHost} from './mcp-host.js';
import {type ReviewLauncher,Reviewer} from './reviews.js';
import type {ReviewReply} from './contracts-review.js';
import {ordinaryProfile} from './contracts-v8.js';
import {groupExists,signalGroup} from './process-group.js';
import {CodemodeGuard,assertCodemodeRoots,codemodeDeclarations,materializeCodemode} from './codemode-host.js';
import {pythonObservationLimit,pythonToolName,pythonToolSchema,validatePythonArguments} from './contracts-v5.js';
import {contextBridgeProtocol,contextPrompt,describeContext,type PreloadProblem} from './contracts-v6.js';
import {queryBridgeProtocol, queryDiagnostic, requestQuery} from './contracts-v7.js';
import {digest,type QueryStop} from './python-query-runtime.js';
import {failedCell,loadPythonAdmission,PythonActionObserver,PythonBridge,type PythonQueryFrame,type PythonQueryControl} from './python-r1-host.js';
const delay=(ms:number):Promise<void>=>new Promise(resolve=>setTimeout(resolve,ms));
/** Retain group handles even after the main shell exits, so detached descendants prevent success. */
export class OwnedProcesses {
  private children=new Set<ChildProcess>();private pending=new Set<Promise<unknown>>();private retainedText=0;private reservedRaw=0;private stopped=false;private cleanup?:Promise<boolean>;
  constructor(private readonly signal:AbortSignal,private readonly deadline:number,private readonly outputLimit:number,private readonly toolTimeout:number,private readonly env:NodeJS.ProcessEnv,private readonly onStop?:(error:MillforgeError)=>void,private readonly displayBytes=50*1024,private readonly credential?:string|readonly string[]){}
  retainText(total:number):void{this.retainedText=total;}
  operations():BashOperations{return {exec:(command,cwd,options)=>{
    if(this.stopped||this.signal.aborted||performance.now()>=this.deadline)return Promise.reject(new MillforgeError('TIMEOUT','tool admission closed'));
    const job=new Promise<{exitCode:number|null}>((resolve,reject)=>{
      const child=spawn('/bin/bash',['--noprofile','--norc','-c',command],{cwd,env:this.env,detached:true,stdio:['ignore','pipe','pipe']});this.children.add(child);let problem:MillforgeError|undefined,accept=true,received=0,rawReceived=0,held=Buffer.alloc(0),killTimer:NodeJS.Timeout|undefined;
      const abort=():void=>{accept=false;signalGroup(child.pid,'SIGTERM');killTimer??=setTimeout(()=>signalGroup(child.pid,'SIGKILL'),1000);};
      this.signal.addEventListener('abort',abort,{once:true});options.signal?.addEventListener('abort',abort,{once:true});
      const timeout=Math.max(1,Math.min(this.deadline-performance.now(),this.toolTimeout*1000,(options.timeout??this.toolTimeout)*1000));
      const timer=setTimeout(()=>{problem=new MillforgeError('TIMEOUT','tool deadline expired');this.onStop?.(problem);abort();},timeout);
      const secrets=[...new Set(typeof this.credential==='string'?[this.credential]:this.credential??[])].filter(Boolean).sort((a,b)=>b.length-a.length).map(value=>Buffer.from(value)),suffix=Math.max(0,...secrets.map(value=>value.length-1)),replacement=Buffer.from('[redacted]');
      const stopOutput=(message:string):void=>{problem=new MillforgeError('OUTPUT_LIMIT',message);this.onStop?.(problem);abort();};
      const forward=(chunk:Buffer):void=>{if(!chunk.length)return;if(this.retainedText+this.reservedRaw+received+chunk.length+Math.min(3*(received+chunk.length),this.displayBytes)+bytes(this.env.TMPDIR??'')+1024>this.outputLimit){stopOutput('tool output byte ceiling reached');return;}received+=chunk.length;try{options.onData(chunk);}catch{problem=new MillforgeError('TOOL_ERROR','tool output consumer failed');this.onStop?.(problem);abort();}};
      // Keep the longest selected literal's suffix, bounded by the same raw byte ceiling.
      // Only scrubbed, fully charged bytes reach Pi's accumulator or native spill stream.
      const filtered=(chunk:Buffer,final=false):void=>{if(!secrets.length){forward(chunk);return;}const joined=Buffer.concat([held,chunk]),parts:Buffer[]=[];const safeEnd=final?joined.length:Math.max(0,joined.length-suffix);let at=0;while(at<safeEnd){let match=-1,secret:Buffer|undefined;for(const value of secrets){const found=joined.indexOf(value,at);if(found!==-1&&(match===-1||found<match)){match=found;secret=value;}}if(!secret||match>=safeEnd){parts.push(joined.subarray(at,safeEnd));at=safeEnd;break;}parts.push(joined.subarray(at,match),replacement);at=match+secret.length;}held=Buffer.from(joined.subarray(at));forward(Buffer.concat(parts));};
      const data=(chunk:Buffer):void=>{if(!accept)return;if(rawReceived+chunk.length>this.outputLimit){stopOutput('raw tool output byte ceiling reached');return;}rawReceived+=chunk.length;filtered(chunk);};
      child.stdout.on('data',data);child.stderr.on('data',data);child.once('error',()=>{problem=new MillforgeError('TOOL_ERROR','tool process failed');});
      child.once('close',(code)=>{if(accept)filtered(Buffer.alloc(0),true);held=Buffer.alloc(0);this.reservedRaw+=received;clearTimeout(timer);if(killTimer)clearTimeout(killTimer);accept=false;this.signal.removeEventListener('abort',abort);options.signal?.removeEventListener('abort',abort);if(problem)reject(problem);else if(this.signal.aborted||options.signal?.aborted)reject(new MillforgeError('CANCELLED','tool cancelled'));else resolve({exitCode:code});});
    });this.pending.add(job);void job.then(()=>this.pending.delete(job),()=>this.pending.delete(job));return job;
  }};}
  close():Promise<boolean>{return this.cleanup??=(async()=>{this.stopped=true;for(const child of this.children)signalGroup(child.pid,'SIGTERM');const until=performance.now()+1000;while(performance.now()<until&&[...this.children].some(c=>c.pid&&groupExists(c.pid)))await delay(20);for(const child of this.children)if(child.pid&&groupExists(child.pid))signalGroup(child.pid,'SIGKILL');await Promise.race([Promise.allSettled([...this.pending]),delay(400)]);return this.pending.size===0&&[...this.children].every(c=>!c.pid||!groupExists(c.pid));})();}
}
/** Public native tool details describe both byte/line truncation and explicit result ceilings. */
export function nativeTruncated(name:string,result:unknown):boolean{
  const value=result as {details?:{truncation?:{truncated?:unknown};resultLimitReached?:unknown;matchLimitReached?:unknown;entryLimitReached?:unknown;linesTruncated?:unknown}};
  const details=value?.details;if(!details)return false;
  if(details.truncation?.truncated===true)return true;
  const positive=(n:unknown):boolean=>typeof n==='number'&&Number.isFinite(n)&&n>0;
  return name==='find'&&positive(details.resultLimitReached)||name==='grep'&&(positive(details.matchLimitReached)||details.linesTruncated===true)||name==='ls'&&positive(details.entryLimitReached);
}
async function emptyOwnedBin(dir:string):Promise<void>{
  for(const member of [dir,path.join(dir,'bin')]){const st=await fs.lstat(member);if(!st.isDirectory()||st.isSymbolicLink())refuse('owned Pi tool directory changed','UNSUPPORTED_CAPABILITY');}
  if((await fs.readdir(path.join(dir,'bin'))).length)refuse('owned Pi tool directory is populated','UNSUPPORTED_CAPABILITY');
}
/** In-memory public credential store with serialized per-provider modifications. */
export function memoryCredentials():CredentialStore{
  const values=new Map<string,Credential>(),queues=new Map<string,Promise<unknown>>();
  const serialized=<T>(provider:string,signal:AbortSignal|undefined,fn:()=>Promise<T>):Promise<T>=>{const next=(queues.get(provider)??Promise.resolve()).catch(()=>{}).then(async()=>{if(signal?.aborted)refuse('credential operation cancelled','CANCELLED');return fn();});queues.set(provider,next);return next;};
  const check=(signal?:AbortSignal):void=>{if(signal?.aborted)refuse('credential operation cancelled','CANCELLED');};
  return {async read(provider,options){check(options?.signal);return values.get(provider);},async list(options){check(options?.signal);return [...values].map(([providerId,value])=>({providerId,type:value.type}));},async modify(provider,fn,options){return serialized(provider,options?.signal,async()=>{const value=await fn(values.get(provider));check(options?.signal);if(value)values.set(provider,value);return values.get(provider);});},async delete(provider,options){await serialized(provider,options?.signal,async()=>{check(options?.signal);values.delete(provider);});}};
}
async function temporaryFiles(root:string):Promise<string[]>{
  const result:string[]=[];for(const name of await fs.readdir(root)){const file=path.join(root,name),st=await fs.lstat(file);if(!st.isFile()||st.isSymbolicLink())refuse('unowned temporary entry','CLOSURE_UNCERTAIN');result.push('tmp/'+name);}return result.sort();
}
export async function executeWorker(input:WorkerInput,signal:AbortSignal,getCredential?:()=>Promise<string|undefined>,onProcess?:(pid:number,gone?:boolean)=>void,launcher?:ReviewLauncher):Promise<WorkerReply>{
  recheckRuntime(input.runtime);
  const started=performance.now(),deadline=started+Number(BigInt(input.deadlineNs)-process.hrtime.bigint())/1e6,loaded=await loadProfile(input.profileDir),limits=tightenLimits(loaded.profile,input.request.limits);
  const query=loaded.profile.schema==='millforge-profile/v6';
  const context=query||loaded.profile.schema==='millforge-profile/v5'?describeContext(input.request.context):undefined;
  const bridgeProtocol=query?queryBridgeProtocol:context?contextBridgeProtocol:'inline/v1';
  const python=loaded.profile.schema==='millforge-profile/v4'||context
    ?await loadPythonAdmission(input.python?.manifest,bridgeProtocol)
    :undefined;
  if(python){
    if(!input.python||input.python.sha256!==python.capture.admission_sha256)refuse('Python R1 admission changed before capture','UNSUPPORTED_CAPABILITY');
    const scratch=input.python.scratch,stat=await fs.lstat(scratch);
    if(!/^\/tmp\/mfpy-[A-Za-z0-9]+$/.test(scratch)||await fs.realpath(scratch)!==scratch||!stat.isDirectory()||
       (stat.mode&0o777)!==0o700||stat.uid!==process.getuid?.())refuse('Python R1 scratch directory changed','UNSUPPORTED_CAPABILITY');
  }
  // A v8 profile runs as its v7 form plus the extensions it selects.
  const extended=loaded.profile.schema==='millforge-profile/v8'?loaded.profile:undefined;
  const portable=extended?portableProfile(extended):loaded.profile.schema==='millforge-profile/v7'?loaded.profile:undefined,{evidence}=input.runtime;
  const exposure=extended?new ToolExposure(extended):undefined;
  const codemode=loaded.profile.schema==='millforge-profile/v3',successor=loaded.profile.schema!=='millforge-profile/v1';let run=await prepareCapture(input.dir,loaded,input.request,successor);await fs.mkdir(path.join(input.dir,'pi','bin'),{recursive:true,mode:0o700});await fs.mkdir(path.join(input.dir,'tmp'),{mode:0o700});if(codemode)await fs.mkdir(path.join(input.dir,'pi','codemode-loader'),{mode:0o700});
  if(process.env.PI_OFFLINE!=='1'||process.env.PI_CODING_AGENT_DIR!==path.join(input.dir,'pi')||process.env.TMPDIR!==path.join(input.dir,'tmp'))refuse('worker environment was not prepared','UNSUPPORTED_CAPABILITY');
  if(codemode&&(process.env.PI_CODEMODE_MAX_WORKERS!=='1'||process.env.HOME!==path.join(input.dir,'pi')||process.env.TMP!==process.env.TMPDIR||process.env.TEMP!==process.env.TMPDIR))refuse('codemode worker environment was not prepared','UNSUPPORTED_CAPABILITY');
  await verifyExecutables(input.tools,process.env.PATH??'');if(signal.aborted)refuse('cancelled before Pi load','CANCELLED');
  const controller=new AbortController();
  let trace:TraceWriter|undefined,session:AgentSession|undefined,processes:OwnedProcesses|undefined,problem:MillforgeError|undefined,output:Json=null,domain:string|null=null,tools=0,outputBytes=0,toolBytes=0,settled=false,idle=true,toolClosed=true;
  let queryStop:QueryStop|undefined;
  let cellClock:{cell:number;child?:number}|undefined;
  const queryFailure=(reason:string):void=>{
    problem??=new MillforgeError(queryDiagnostic(reason),'Python query stopped: '+reason);
  };
  const observeStop=(fallback?:QueryStop):QueryStop|undefined=>{
    if(queryStop||problem)return queryStop;
    const timers=[
      {at:cellClock?.cell??Infinity,origin:'cell_deadline'},
      {at:cellClock?.child??Infinity,origin:'child_deadline'},
      {at:deadline,origin:'work_deadline'},
    ] as const;
    const now=performance.now();
    // Stable order breaks equal deadlines as cell, child, then work.
    const expired=[...timers].sort((a,b)=>a.at-b.at).find(timer=>now>=timer.at);
    queryStop=expired?{problem:'TIMEOUT',stop_origin:expired.origin}:signal.aborted
      ?{problem:'CANCELLED',stop_origin:'operator'}:fallback;
    if(queryStop){
      queryFailure(queryStop.problem);
      controller.abort();
    }
    return queryStop;
  };
  const cancel=():void=>{
    if(query){observeStop({problem:'CANCELLED',stop_origin:'operator'});return;}
    if(codemode||python)problem??=new MillforgeError('CANCELLED','invocation cancelled');
    controller.abort();
  };
  signal.addEventListener('abort',cancel,{once:true});
  const deadlineTimer=setTimeout(()=>{
    if(query){observeStop({problem:'TIMEOUT',stop_origin:'work_deadline'});return;}
    if(codemode||python)problem??=new MillforgeError('TIMEOUT','work deadline expired');
    controller.abort();
  },Math.max(0,query?Math.ceil(deadline-performance.now()):deadline-performance.now()));
  let guard:CodemodeGuard|undefined;let declarations:Obj={};
  const pythonObserver=python?new PythonActionObserver():undefined;
  const pythonBridge=python?new PythonBridge(python,input.request.workspace!,input.python!.scratch,controller.signal):undefined;
  let authorizedPython:{id:string;code:string}|undefined;
  let finishedPythonCall:string|undefined;
  const pending=new Set<string>(),seen=new Set<string>(),toolTimers=new Map<string,{deadline:number;timer:NodeJS.Timeout}>();let cleanup:Promise<void>|undefined;
  const clean=():Promise<void>=>cleanup??=(async()=>{
    const closingPython=pythonBridge?.close();
    try{
      for(const call of toolTimers.values())clearTimeout(call.timer);
      toolTimers.clear();
      const closingServer=session&&mcp?.close(session),closingReview=reviewer?.close();
      // The session can only become idle after a cancelled review has ended.
      if(session){idle=false;await Promise.race([session.abort().then(()=>session!.waitForIdle()).then(()=>{idle=true;}),Promise.resolve(closingReview).then(()=>delay(1500))]);}
      if(closingServer)toolClosed=await closingServer;
      if(closingReview)toolClosed=await closingReview&&toolClosed;
      session?.dispose();
      if(processes)toolClosed=await processes.close()&&toolClosed;
    }finally{
      if(closingPython)toolClosed=(await closingPython)&&toolClosed;
      guard?.dispose();
    }
  })();
  let binding:Awaited<ReturnType<typeof createBinding>>|undefined;
  const redact=(value:Json):Json=>{if(typeof value==='string'){for(const secret of [binding?.oauthLease?.credential.access,binding?.oauthLease?.credential.refresh,input.credential].filter((x):x is string=>!!x).sort((a,b)=>b.length-a.length))value=value.split(secret).join('[redacted]');return value;}return Array.isArray(value)?value.map(redact):value!==null&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([key,v])=>[key,redact(v)])):value;};
  const observer=extended?.tool_observer?createToolObserver({threshold:extended.tool_observer.repeated_failures,signal:controller.signal,redact:text=>redact(text) as string}):undefined;
  const emit=(kind:string,payload:Obj,reserve=0):void=>{payload=redact(payload) as Obj;if(!trace)refuse('effect before capture','IO_ERROR');if(problem&&!['model_end','tool_end','tool_observation','compaction_end','review_end',...(codemode?['nested_join']:[])].includes(kind))throw problem;if(kind==='tool_end'){const size=bytes(String(payload.text));if(toolBytes+size>limits.tool_output_bytes)refuse('retained tool output ceiling reached','OUTPUT_LIMIT');toolBytes+=size;processes?.retainText(toolBytes);}if(kind==='output_partial'){const size=bytes(String(payload.text));if(outputBytes+size>limits.output_bytes)refuse('assistant output exceeds ceiling','OUTPUT_LIMIT');outputBytes+=size;compaction?.text(String(payload.text));}trace.append(kind,payload,reserve);};
  const plainTask=[...input.request.context,input.request.task].join('\n\n');
  const compaction=extended?.compaction?createCompactionGuard({policy:extended.compaction,task:plainTask,remaining:()=>limits.model_requests-(trace?.modelStarts??0),emit,
    fail:error=>{problem??=publicError(error);controller.abort();}}):undefined;
  const stopRun=(error:MillforgeError):void=>{problem??=error;controller.abort();};
  if(extended?.mcp&&!input.mcp)refuse('the MCP binding was not admitted','UNSUPPORTED_CAPABILITY');
  const mcp=extended?.mcp?new McpHost({selection:extended.mcp,server:input.mcp!,home:path.join(input.dir,'pi','mcp'),callSeconds:limits.tool_timeout_seconds,signal:controller.signal,fail:stopRun,started:pid=>onProcess?.(pid),gone:pid=>onProcess?.(pid,true),
    emit:(kind,payload)=>{if(problem)return;try{emit(kind,payload);}catch(error){stopRun(publicError(error));}}}):undefined;
  if(extended?.reviewer&&!launcher)refuse('this worker cannot start a review','UNSUPPORTED_CAPABILITY');
  const reviewer=extended?.reviewer?new Reviewer({profile:extended,limits,request:input.request,signal:controller.signal,launcher:launcher!,emit,redact,fail:stopRun,
    started:()=>({model_requests:trace?.modelStarts??0,tool_calls:tools}),timeLeft:()=>deadline-performance.now()}):undefined;
  const emitEnd=(payload:Obj,join?:Obj):void=>{
    payload=redact(payload) as Obj;if(join)join=redact(join) as Obj;if(!trace)refuse('effect before capture','IO_ERROR');
    const size=bytes(String(payload.text));if(toolBytes+size>limits.tool_output_bytes)refuse('retained tool output ceiling reached','OUTPUT_LIMIT');
    trace.appendToolEnd(payload,join);toolBytes+=size;processes?.retainText(toolBytes);
  };
  const runPython=async(callId:string,value:unknown)=>{
    try{
      if(problem)throw problem;
      const authorized=authorizedPython;authorizedPython=undefined;
      if(!authorized||authorized.id!==callId||authorized.code!==validatePythonArguments(value).code||pending.size||seen.has(callId)){
        refuse('Python execute lacks one matching native permit','INVALID_FINISH');
      }
      if(query&&observeStop())throw problem;
      if(controller.signal.aborted||performance.now()>=deadline)refuse('Python cell admission closed','TIMEOUT');
      if(tools>=limits.tool_calls)refuse('Python cell call limit reached','LIMIT_EXHAUSTED');
      if(!trace)refuse('Python cell before capture','IO_ERROR');
      const display=Math.min(pythonObservationLimit,limits.tool_output_bytes-toolBytes);
      // Six encoded JSON bytes per UTF-8 byte plus room for the end record metadata.
      const cellEndReserve=(query?2048:1024)+6*display;
      const queryReserve=query?requestQuery.query_trace_reserve_bytes:0;
      const preloadFirst=context!==undefined&&tools===0;
      trace.append('tool_start',{call_id:callId,name:pythonToolName,arguments:{code:authorized.code}},
        cellEndReserve+queryReserve+(preloadFirst?1024:0));
      tools++;seen.add(callId);pending.add(callId);
      const toolDeadline=performance.now()+limits.tool_timeout_seconds*1000;
      const cellDeadline=Math.min(deadline,toolDeadline);
      if(query)cellClock={cell:toolDeadline};
      let preloadProblem:PreloadProblem|null=null;
      if(preloadFirst){
        const receipt=await pythonBridge!.preload(callId,input.request.context,context.inventory_sha256,cellDeadline);
        const workStop=(problem as MillforgeError|undefined)?.code;
        preloadProblem=receipt.problem==='CANCELLED'&&workStop==='TIMEOUT'?'TIMEOUT':receipt.problem;
        // A settlement receipt may follow cancellation. Keep space for the cell end and invocation closure.
        trace.append('context_preload',{call_id:callId,...receipt,problem:preloadProblem},cellEndReserve+queryReserve);
      }
      const stopped=(problem as MillforgeError|undefined)?.code;
      const beforeCell=preloadProblem??(controller.signal.aborted?(stopped==='TIMEOUT'?'TIMEOUT':'CANCELLED'):
        performance.now()>=cellDeadline?'TIMEOUT':undefined);
      const queryBinding=binding?.query;
      const queryId=queryBinding&&!queryBinding.ledger.used?tools:null;
      let childStarted=false,childRunning=false,childAccepted=false,refusalRecorded=false;
      let cellProblem:string|null=null;
      const refuseQuery=(reason:string,side:'host'|'bridge',id:number|null=queryId):null=>{
        cellProblem??=reason;
        trace!.append('query_refused',{call_id:callId,query_id:id,side,problem:reason},cellEndReserve);
        refusalRecorded=true;
        queryFailure(reason);
        return null;
      };
      const onQuery=async(frame:PythonQueryFrame,control:PythonQueryControl):Promise<string|null>=>{
        const stop=observeStop();
        if(stop)return refuseQuery(stop.problem,'host');
        if(problem||queryBinding!.failure())return refuseQuery('INVOCATION_FAILED','host');
        if(queryBinding!.ledger.active)return refuseQuery('OVERLAP','host');
        if(!pending.has(callId)||frame.call_id!==callId||frame.execute_id!==control.executeId||frame.query_id!==queryId)
          return refuseQuery('CELL_AUTHORITY','host');
        const reserved=queryBinding!.ledger.reserve(frame.prompt);
        if(reserved.problem)return refuseQuery(reserved.problem,'host');
        const modelMs=limits.model_timeout_seconds*1000;
        const effective=Math.min(toolDeadline,deadline-modelMs);
        const payload:Obj={call_id:callId,query_id:queryId,execute_id:frame.execute_id,stdin_id:frame.stdin_id,
          attempt:reserved.ordinal,prompt_bytes:bytes(frame.prompt),prompt_sha256:digest(frame.prompt)};
        let timeout=0,childDeadline=0;
        try{
          trace!.append('query_start',payload,cellEndReserve,queryReserve,()=>{
            if(observeStop())throw problem;
            const now=performance.now();
            timeout=Math.floor(Math.min(modelMs,effective-now));
            if(timeout<1)throw new MillforgeError('LIMIT_EXHAUSTED','TIME_RESERVE');
            childDeadline=now+modelMs;
          });
        }catch(error){
          if(queryStop)return refuseQuery(queryStop.problem,'host');
          if(error instanceof MillforgeError&&error.code==='TRACE_LIMIT')return refuseQuery('TRACE_RESERVE','host');
          if(error instanceof MillforgeError&&error.message==='TIME_RESERVE')return refuseQuery('TIME_RESERVE','host');
          throw error;
        }
        childStarted=true;
        // The cell owns a tie. Flooring the SDK timeout must not make a cell-bound stop a child stop.
        const childTimerWins=childDeadline<effective;
        cellClock={cell:effective,...(childTimerWins?{child:childDeadline}:{})};
        control.setDeadline(effective);
        const timer=childTimerWins?setTimeout(()=>{observeStop({problem:'TIMEOUT',stop_origin:'child_deadline'});},
          Math.max(0,Math.ceil(childDeadline-performance.now()))):undefined;
        childRunning=true;
        try{
          const child=await queryBinding!.executeChild({prompt:frame.prompt,reserved,timeout,signal:control.signal,
            checkStop:observeStop,replyFits:control.replyFits,onFailure:reason=>{cellProblem??=reason;queryFailure(reason);}});
          const {text,observations,...receipt}=child;
          trace!.append('query_end',{call_id:callId,query_id:queryId,attempt:reserved.ordinal,...observations,
            ...receipt,usage:receipt.usage as unknown as Json,reply_bytes:text===null?null:bytes(text),
            reply_sha256:text===null?null:digest(text)},cellEndReserve);
          childAccepted=text!==null;
          return text;
        }finally{
          childRunning=false;
          if(timer)clearTimeout(timer);
          if(cellClock)delete cellClock.child;
        }
      };
      const onStop=(code:'CANCELLED'|'TIMEOUT'|'TOOL_ERROR'):void=>{
        if(code==='TIMEOUT')observeStop({problem:'TIMEOUT',stop_origin:'cell_deadline'});
        else if(code==='CANCELLED')observeStop({problem:'CANCELLED',stop_origin:'operator'});
        else if(childRunning&&!observeStop()){
          cellProblem??='NATIVE_INCOMPLETE';queryFailure(cellProblem);
        }
      };
      if(query)observeStop();
      const result=beforeCell&&preloadFirst?failedCell(beforeCell,'not_sent'):
        await pythonBridge!.run(callId,authorized.code,display,cellDeadline,query?{id:queryId,onQuery,onStop}:undefined);
      const {problem:bridgeProblem,query:transport,...details}=result;
      let queryReceipt:Obj|undefined;
      if(query){
        if(bridgeProblem==='TIMEOUT')observeStop({problem:'TIMEOUT',stop_origin:'cell_deadline'});
        else observeStop();
        const reported=transport?.bridge?.problem??transport?.problem??null;
        if(!queryStop&&!childStarted&&!refusalRecorded&&reported&&['UNEXPECTED_STDIN','STDIN_WIRE_LIMIT','QUERY_USED','PROMPT_BOUNDS','PROTOCOL'].includes(reported))
          refuseQuery(reported,transport?.bridge?.problem?'bridge':'host',transport?.query_id??queryId);
        cellProblem??=queryStop?.problem??reported;
        const delivered=childAccepted&&transport?.host_reply==='sent'&&transport.bridge?.stdin_reply==='sent';
        if(delivered)queryBinding!.ledger.confirmDelivery();
        const mirrors=delivered&&transport.host_nested_in===transport.bridge!.nested_out&&transport.host_nested_out===transport.bridge!.nested_in;
        if(childAccepted&&!cellProblem&&(!mirrors||details.dispatch!=='sent'||bridgeProblem))
          cellProblem=delivered?'PROTOCOL':'REPLY_HANDOFF';
        if(cellProblem)queryFailure(cellProblem);
        queryReceipt={query_id:transport?.query_id??null,execute_id:transport?.execute_id??null,
          host_reply:transport?.host_reply??'not_sent',host_nested_in:transport?.host_nested_in??0,
          host_nested_out:transport?.host_nested_out??0,bridge:transport?.bridge as unknown as Json??null,
          problem:cellProblem,stop_origin:queryStop?.problem===cellProblem?queryStop.stop_origin:null};
        if(childAccepted&&!cellProblem&&mirrors){
          if(details.status==='completed'&&details.cell_settled)queryBinding!.ledger.reserveFinalRoot();
          else {
            problem??=new MillforgeError('TOOL_ERROR','Python cell failed after the query handoff');
            controller.abort();
          }
        }
      }
      // The work timer can assign the problem while the bridge is settling.
      const stopCode=(problem as MillforgeError|undefined)?.code;
      const status=stopCode==='TIMEOUT'&&(query||details.status==='cancelled')?'timeout':
        query&&stopCode==='CANCELLED'?'cancelled':query&&cellProblem?'failed':details.status;
      emitEnd({call_id:callId,...details,status,...(queryReceipt?{query:queryReceipt}:{})});
      pending.delete(callId);finishedPythonCall=callId;cellClock=undefined;
      if(query&&problem)throw problem;
      if(bridgeProblem)refuse('Python bridge stopped before cell settlement',bridgeProblem);
      return {content:[{type:'text' as const,text:details.text}],details:{},isError:status==='failed'};
    }catch(error){problem??=publicError(error);controller.abort();throw problem;}
  };
  try{
    binding=await createBinding({profile:portable?ordinaryProfile(portable):loaded.profile as Exclude<Profile,ProfileV7|ProfileV8>,...(exposure?{onTools:(names:string[])=>{if(!compaction?.active())exposure.request(names);else if(names.length)refuse('a summary request declares tools','INCOMPATIBLE_ROUTE');}}:{}),sourceCommit:evidence.pi.source_commit,...(evidence.trial_origin?{fetch:trialFetch(evidence.trial_origin)}:{}),limits,...(reviewer?{chargedRequests:()=>reviewer.used.model_requests}:{}),signal:controller.signal,deadline,onTrace:emit,profileDigest:loaded.digest,...(query?{queryRootAllowed:()=>{observeStop();return !problem&&pending.size===0;}}:{}),...(pythonObserver?{pythonObserver}:{}),...(getCredential?{getCredential:async()=>{const value=await getCredential();if(value===undefined)delete input.credential;else input.credential=value;return value;}}:{}),...(input.authHome?{authHome:input.authHome}:{}),...(input.credential===undefined?{}:{credential:input.credential})});
    if(successor)run=await publishPreparedInputs(run);
    let prompt=loaded.profile.instructions,schemas:{name:string;sha256:string}[]=[],names:string[]=[];
    if(loaded.profile.mode==='agent'){
      const pi=await import('@earendil-works/pi-coding-agent');
      const runtime=await pi.ModelRuntime.create({credentials:binding.oauthLease?.store??memoryCredentials(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false,signal:controller.signal});runtime.registerNativeProvider(binding.provider);
      if(!successor)await runtime.setRuntimeApiKey(binding.model.provider,input.credential??'millforge-no-auth');
      await runtime.refresh({allowNetwork:false,signal:controller.signal});
      if(successor&&canonical(runtime.getModel(binding.model.provider,binding.model.id) as unknown as Obj)!==canonical(binding.model as unknown as Obj))refuse('runtime model differs from admitted native model','UNSUPPORTED_CAPABILITY');
      const {skills}=pi.loadSkills({cwd:run.profile.dir,agentDir:path.join(input.dir,'pi'),skillPaths:loaded.profile.assets.filter(a=>a.kind==='skill'&&path.posix.basename(a.path)==='SKILL.md').map(a=>path.join(run.profile.dir,a.path)),includeDefaults:false});
      const resources:ResourceLoader={getExtensions:()=>({extensions:[],errors:[],runtime:pi.createExtensionRuntime()}),getSkills:()=>({skills,diagnostics:[]}),getPrompts:()=>({prompts:[],diagnostics:[]}),getThemes:()=>({themes:[],diagnostics:[]}),getAgentsFiles:()=>({agentsFiles:loaded.profile.assets.filter(a=>a.kind==='context').map(a=>({path:path.join(run.profile.dir,a.path),content:loaded.assets.get(a.path)!.toString('utf8')}))}),getSystemPrompt:()=>undefined,getSystemPromptSource:()=>undefined,getAppendSystemPrompt:()=>[loaded.profile.instructions],getAppendSystemPromptSources:()=>[],extendResources:()=>refuse('resource discovery disabled','UNSUPPORTED_CAPABILITY'),reload:async()=>{}};
      processes=new OwnedProcesses(controller.signal,deadline,limits.tool_output_bytes,limits.tool_timeout_seconds,{PATH:process.env.PATH??'',HOME:process.env.HOME??path.join(input.dir,'pi'),TMPDIR:process.env.TMPDIR!,LANG:process.env.LANG??'C.UTF-8'},error=>{problem??=error;controller.abort();},pi.DEFAULT_MAX_BYTES,binding.oauthLease?[binding.oauthLease.credential.access,binding.oauthLease.credential.refresh]:input.credential);
      if(loaded.profile.schema==='millforge-profile/v3'){
        guard=new CodemodeGuard({profile:loaded.profile,limits,deadline,signal:controller.signal,emit,emitEnd,problem:()=>problem,stop:error=>{if(error.code==='CLOSURE_UNCERTAIN')problem=error;else problem??=error;controller.abort();},verify:async()=>{await verifyExecutables(input.tools,process.env.PATH??'');await emptyOwnedBin(path.join(input.dir,'pi'));},truncated:nativeTruncated});
        const materializer=await materializeCodemode(pi,path.join(input.dir,'pi'),guard);resources.getExtensions=()=>materializer.getExtensions();resources.reload=async()=>{await assertCodemodeRoots(path.join(input.dir,'pi'));await materializer.reload();await assertCodemodeRoots(path.join(input.dir,'pi'));};
      }
      if(extended){
        const factories=new Map<ExtensionId,ExtensionFactory>();
        if(reviewer)factories.set('millforge-reviewer/v1',reviewer.factory);
        if(observer)factories.set('millforge-tool-observer/v1',observer.factory);
        if(compaction)factories.set('pi-compaction/v1',compaction.factory);
        if(mcp){await fs.mkdir(path.join(input.dir,'pi','mcp'),{mode:0o700});factories.set('pi-mcp-stdio/v1',mcp.extension(pi));}
        if(selects(extended,'pi-tool-search/v1'))factories.set('pi-tool-search/v1',pi.createToolSearchExtension());
        const loader=await loadExtensions(pi,path.join(input.dir,'pi'),factories);resources.getExtensions=()=>loader.getExtensions();resources.reload=()=>loader.reload();
      }
      const customTools:ToolDefinition[]=loaded.profile.tools.includes('bash')?[pi.createBashToolDefinition(input.request.workspace!,{operations:processes.operations(),exposeSessionEnvironment:false}) as unknown as ToolDefinition]:[]; // SDK customTools erases the native schema generic; native definition/data remain unchanged.
      if(python)customTools.push({name:pythonToolName,label:'Python',description:'Run Python in the invocation kernel. Print a small text observation.',parameters:pythonToolSchema as unknown as ToolDefinition['parameters'],execute:runPython});
      if(extended){
        const deferred=deferredTools(extended),bash=deferred.includes('bash')?[pi.createBashToolDefinition(input.request.workspace!,{operations:processes.operations(),exposeSessionEnvironment:false}) as unknown as ToolDefinition]:[];
        customTools.push(...bash.map(tool=>({...tool,exposure:'deferred' as const})),...deferredDefinitions(pi,deferred.filter(name=>name!=='bash'),input.request.workspace!));
      }
      ({session}=await pi.createAgentSession({cwd:input.request.workspace!,agentDir:path.join(input.dir,'pi'),modelRuntime:runtime,model:binding.model,thinkingLevel:binding.thinkingLevel??'off',scopedModels:[{model:binding.model,thinkingLevel:binding.thinkingLevel??'off'}],tools:extended?[...initialTools(extended),...deferredTools(extended)]:codemode?[...loaded.profile.tools,'codemode']:loaded.profile.tools,customTools,resourceLoader:resources,sessionManager:pi.SessionManager.inMemory(input.request.workspace!),settingsManager:pi.SettingsManager.inMemory({retry:{enabled:false,maxRetries:0,provider:{maxRetries:0}},compaction:extended?.compaction?{enabled:true,reserveTokens:piReserve(extended.compaction,binding.model.contextWindow,extended.model.context_tokens),keepRecentTokens:extended.compaction.keep_recent_tokens}:{enabled:false},cacheWarming:'off'},codemode||python||extended?{projectTrusted:false}:{})}));
      const scoped=session.scopedModels[0];if(successor&&(session.thinkingLevel!==binding.thinkingLevel||session.scopedModels.length!==1||!scoped||scoped.thinkingLevel!==binding.thinkingLevel||canonical(scoped.model as unknown as Obj)!==canonical(binding.model as unknown as Obj)))refuse('native session reasoning/model differs from admission','UNSUPPORTED_CAPABILITY');
      // Pi activates every allowed name at first. The deferred tools stay registered, but only a search may declare them.
      if(mcp)await mcp.start(session);
      if(extended)session.setActiveToolsByName(initialTools(extended));
      session.agent.toolExecution='sequential';names=session.getActiveToolNames();schemas=names.map(name=>({name,sha256:hash(canonical(session!.getToolDefinition(name)!.parameters as Json))}));prompt=session.systemPrompt;if(loaded.profile.schema==='millforge-profile/v3')declarations=codemodeDeclarations(session,loaded.profile);if(extended)declarations={...extensionCapture(session,extended),...(mcp?{mcp:mcp.capture() as unknown as Obj}:{})};
      const nativeBefore=session.agent.beforeToolCall,nativeAfter=session.agent.afterToolCall;
      if(pythonObserver)session.agent.beforeToolCall=async(ctx,s)=>{
        try{
          if(problem)throw problem;
          if(query&&observeStop())throw problem;
          if(binding?.query?.ledger.isFinalRoot)refuse('terminal-only root returned a tool','INVALID_FINISH');
          if(controller.signal.aborted||performance.now()>=deadline)refuse('tool deadline reached','TIMEOUT');
          const result=await nativeBefore?.(ctx,s);
          if(result?.block)return result;
          if(authorizedPython||pending.size)refuse('another Python cell is pending','TOOL_ERROR');
          authorizedPython={id:ctx.toolCall.id,...pythonObserver.consume(ctx.assistantMessage,ctx.toolCall)};
          return result;
        }catch(error){problem??=publicError(error);controller.abort();throw problem;}
      };
      else if(!codemode)session.agent.beforeToolCall=async(ctx,s)=>{try{if(problem)throw problem;if(exposure&&!exposure.declared(ctx.toolCall.name))return {block:true,reason:`Tool ${ctx.toolCall.name} is not declared in this request.`};if(controller.signal.aborted||performance.now()>=deadline)refuse('tool deadline reached','TIMEOUT');await verifyExecutables(input.tools,process.env.PATH??'');if(ctx.toolCall.name==='find'||ctx.toolCall.name==='grep')await emptyOwnedBin(path.join(input.dir,'pi'));const result=await nativeBefore?.(ctx,s);const call=toolTimers.get(ctx.toolCall.id);if(call&&performance.now()>=call.deadline)refuse('native tool deadline expired','TIMEOUT');return result;}catch(error){problem??=publicError(error);controller.abort();throw problem;}};
      session.agent.afterToolCall=async(ctx,s)=>nativeAfter?.(ctx,s);
      session.subscribe(event=>{try{
        if(event.type==='agent_settled')settled=true;
        if(codemode&&(event.type==='tool_execution_start'||event.type==='tool_execution_end')){guard!.event(event);return;}
        if(python&&(event.type==='tool_execution_start'||event.type==='tool_execution_end')){
          if(event.type==='tool_execution_end'){
            if(finishedPythonCall!==event.toolCallId&&!problem)refuse('Python native action was not admitted','INVALID_FINISH');
            finishedPythonCall=undefined;
          }
          return;
        }
        if(event.type==='tool_execution_start'){
          if(pending.size||seen.has(event.toolCallId))refuse('duplicate or parallel tool identity','TOOL_ERROR');if(tools+(reviewer?.used.tool_calls??0)>=limits.tool_calls)refuse('tool call ceiling reached','LIMIT_EXHAUSTED');if(exposure&&!exposure.known(event.toolName))refuse('the model called a tool outside the profile','TOOL_ERROR');
          emit('tool_start',{call_id:event.toolCallId,name:event.toolName,arguments:object(event.args)});seen.add(event.toolCallId);pending.add(event.toolCallId);tools++;const callId=event.toolCallId,callDeadline=Math.min(deadline,performance.now()+limits.tool_timeout_seconds*1000);toolTimers.set(callId,{deadline:callDeadline,timer:setTimeout(()=>{if(pending.has(callId)){problem??=new MillforgeError('TIMEOUT','native tool deadline expired');controller.abort();}},Math.max(1,callDeadline-performance.now()))});
        }
        if(event.type==='tool_execution_end'){
          if(!pending.has(event.toolCallId))refuse('orphan tool result','TOOL_ERROR');const call=toolTimers.get(event.toolCallId);if(call)clearTimeout(call.timer);toolTimers.delete(event.toolCallId);if(call&&performance.now()>=call.deadline){problem??=new MillforgeError('TIMEOUT','native tool deadline expired');controller.abort();}
          const content=(event.result as {content?:{type:string;text?:string}[]}).content??[];const text=content.filter(c=>c.type==='text').map(c=>c.text??'').join('\n');
          emit('tool_end',{call_id:event.toolCallId,status:problem?.code==='TIMEOUT'?'timeout':event.isError?'failed':'completed',text,truncated:nativeTruncated(event.toolName,event.result)});pending.delete(event.toolCallId);
          if(exposure&&event.toolName==='tool_search'&&!event.isError&&!problem){const names=exposure.loaded(event.result);if(names.length)emit('tools_exposed',{call_id:event.toolCallId,names});}
          // A call that was stopped has no comparable result.
          if(observer){const seen=observer.take(event.toolCallId);emit('tool_observation',{call_id:event.toolCallId,...(problem?{status:'failed',failures:null,flagged:false,code:'CANCELLED'}:seen)});}
        }
      }catch(error){problem??=publicError(error);controller.abort();}});
    }else{prompt=[prompt,...loaded.profile.assets.map(a=>loaded.assets.get(a.path)!.toString('utf8'))].filter(Boolean).join('\n\n');}
    const boundary=await finishCapture(run,{schema:extended?'millforge-capture/v9':portable?'millforge-capture/v8':query?'millforge-capture/v7':context?'millforge-capture/v6':python?'millforge-capture/v5':codemode?'millforge-capture/v4':successor?'millforge-capture/v3':'millforge-capture/v2',request_id:input.request.request_id,profile_digest:loaded.digest,limits,cwd:input.request.workspace,resources:loaded.resources,system_prompt:prompt,tool_names:names,tool_schemas:schemas,...declarations,...(query?{request_query:requestQuery}:{}),...(context?{request_context:context,python:{...python!.capture,bridge_protocol:query?queryBridgeProtocol:contextBridgeProtocol}}:python?{python:python.capture}:{}),binding:binding.binding,...(loaded.profile.schema==='millforge-profile/v1'?{credential_env:loaded.profile.model.credential_env}:{runtime_guards:currentRuntimeGuards}),...(portable?{runtime:evidence}:{}),versions:{millforge:millforgeVersion,pi:evidence.pi.version,node:process.versions.node,platform:process.platform},external_tools:input.tools});
    trace=new TraceWriter(input.dir,boundary,started);emit('capture',{profile_digest:loaded.digest});
    const abortCleanup=():void=>{
      // The R2 exchange owns interruption and keeps reading for the correlated cell end.
      if(!query||pending.size===0)void clean();
    };controller.signal.addEventListener('abort',abortCleanup,{once:true});
    if(controller.signal.aborted||performance.now()>=deadline)refuse(signal.aborted?'invocation cancelled':'work deadline expired',signal.aborted?'CANCELLED':'TIMEOUT');
    const task=context?contextPrompt(input.request.task,context):plainTask;let finalText:string;
    if(session){
      await session.prompt(task,{expandPromptTemplates:false});await session.waitForIdle();idle=session.isIdle;
      if(problem)throw problem;if(!settled||!idle||session.pendingMessageCount||pending.size||guard&&!guard.recordsClosed||session.agent.state.pendingToolCalls.size)refuse('session did not settle','CLOSURE_UNCERTAIN');
      const final=[...session.agent.state.messages].reverse().find(message=>message.role==='assistant') as AssistantMessage|undefined;if(!final)refuse('missing final assistant','INVALID_FINISH');binding.assertNormal(final);finalText=binding.finalText?binding.finalText(final):redact(final.content.filter(c=>c.type==='text').map(c=>c.text).join('')) as string;
    }else finalText=(await binding.generate({systemPrompt:prompt,messages:[{role:'user',content:task,timestamp:Date.now()}]})).text;
    if(query)observeStop();
    if(problem)throw problem;if(controller.signal.aborted)refuse(signal.aborted?'invocation cancelled':'work deadline expired',signal.aborted?'CANCELLED':'TIMEOUT');
    if(!finalText.trim()||bytes(finalText)>limits.output_bytes)refuse('invalid terminal text','INVALID_TERMINAL');outputBytes=Math.max(outputBytes,bytes(finalText));
    try {
      output = loaded.profile.terminal.format === 'text' ? finalText : parseJson(finalText);
      domain = validateTerminal(output, {...loaded.profile, limits});
    } catch (error) {
      const reason = error instanceof MillforgeError ? error.message : 'terminal shape did not match';
      refuse(reason, 'INVALID_TERMINAL');
    }
  }catch(error){problem=problem??binding?.query?.failure()??publicError(error);if(signal.aborted&&!codemode&&!python)problem=new MillforgeError('CANCELLED','invocation cancelled');else if(!codemode&&!python&&performance.now()>=deadline&&['IO_ERROR','CANCELLED','TIMEOUT','PROVIDER_ERROR'].includes(problem.code))problem=new MillforgeError('TIMEOUT','work deadline expired');controller.abort();}
  finally{clearTimeout(deadlineTimer);signal.removeEventListener('abort',cancel);await clean();}
  if(!trace||!binding){const failure=!toolClosed?new MillforgeError('CLOSURE_UNCERTAIN','an owned process is still running'):problem??new MillforgeError('IO_ERROR','capture was not established');if(successor){await fs.rm(path.join(input.dir,'profile'),{recursive:true,force:true});await fs.rm(path.join(input.dir,'request.json'),{force:true});await fs.writeFile(path.join(input.dir,'diagnostic.json'),JSON.stringify({schema:'millforge-admission-diagnostic/v1',request_id:input.request.request_id,code:failure.code,message:failure.message})+'\n',{flag:'wx',mode:0o600});}throw failure;}
  let spills:string[]=[];try{spills=await temporaryFiles(path.join(input.dir,'tmp'));if(python&&spills.length)refuse('Python run has unowned temporary files','CLOSURE_UNCERTAIN');let retained=toolBytes;for(const rel of spills){const file=path.join(input.dir,rel);if(codemode&&retained+(await fs.lstat(file)).size>limits.tool_output_bytes)refuse('retained spills exceed aggregate ceiling','OUTPUT_LIMIT');retained+=(await regularFile(file,limits.tool_output_bytes)).length;}if(retained>limits.tool_output_bytes)refuse('retained spills exceed aggregate ceiling','OUTPUT_LIMIT');}catch(error){if(codemode||python){problem??=publicError(error);if(publicError(error).code==='CLOSURE_UNCERTAIN')toolClosed=false;if(python)spills=[];}else{problem=publicError(error);toolClosed=false;}}
  if(guard&&!guard.closed)toolClosed=false;
  const closure:Closure={worker:'closed',tools:toolClosed&&pending.size===0&&(!guard||guard.recordsClosed)?'closed':'may_live',writers:'closed',inference:binding.inferenceReturned()?'response_returned':'disconnected_unknown',detached_effects:toolClosed?'none_observed':'unknown'};
  if(!idle||!toolClosed||pending.size||binding.query&&!binding.query.ledger.closed()){problem=new MillforgeError('CLOSURE_UNCERTAIN','owned session or tool closure is uncertain');}
  const status=problem?(problem.code==='CANCELLED'?'cancelled':problem.code==='TIMEOUT'?'timeout':'failed'):'completed';
  try{trace.append('terminal',{status,code:problem?.code??null});trace.append('closure',closure as unknown as Obj);}finally{trace.close();}
  if(binding.query&&!binding.query.ledger.closed())refuse('owned model iteration or response reader did not join','CLOSURE_UNCERTAIN');
  const draft:Result={schema:extended?'millforge-result/v9':portable?'millforge-result/v8':query?'millforge-result/v7':context?'millforge-result/v6':python?'millforge-result/v5':codemode?'millforge-result/v4':successor?'millforge-result/v3':'millforge-result/v2',request_id:input.request.request_id,profile_id:loaded.profile.profile_id,profile_digest:loaded.digest,mode:loaded.profile.mode,status,domain_outcome:problem?null:domain,output:problem?null:output,diagnostic:problem?{code:problem.code as RecordCode,message:problem.message}:null,counts:{...binding.query?.ledger.counts(),model_requests:trace.modelStarts,tool_calls:guard?.toolCalls??tools,...(guard?{nested_tool_calls:guard.nestedCalls}:{}),input_bytes:bytes(input.request.task)+input.request.context.reduce((sum,v)=>sum+bytes(v),0),output_bytes:outputBytes,trace_bytes:trace.size,usage:binding.usage() as unknown as Json,backend_requests:null,cost:null},timing:{started_at:input.startedAt,ended_at:new Date().toISOString(),elapsed_ms:performance.now()-started},closure,artifacts:[]};
  return {draft,spills};
}
if(process.env.MILLFORGE_WORKER==='1'&&process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const abort=new AbortController();let running=false,credentialReply:((value:string|undefined)=>void)|undefined,reviewReply:((value:ReviewReply)=>void)|undefined;process.on('SIGTERM',()=>abort.abort());process.on('SIGINT',()=>abort.abort());
  // Without the lifecycle process nobody can end or record this run. Stop its request and its tools, and then exit.
  process.on('disconnect',()=>{process.on('error',()=>{});abort.abort();setTimeout(()=>process.exit(1),10000).unref();});
  process.on('message',(value:WorkerInput|{cancel:true}|{credentialReply:true;credential?:string}|{reviewReply:ReviewReply})=>{if('cancel'in value){abort.abort();return;}if('credentialReply'in value){credentialReply?.(value.credential);credentialReply=undefined;return;}if('reviewReply'in value){reviewReply?.(value.reviewReply);reviewReply=undefined;return;}if(running)return;running=true;void executeWorker(value,abort.signal,()=>new Promise(resolve=>{credentialReply=resolve;process.send?.({credentialRequest:true});}),(pid,gone)=>process.send?.(gone?{gone:pid}:{started:pid}),{start:(number,task)=>new Promise(resolve=>{reviewReply=resolve;process.send?.({review:{number,task}});}),cancel:()=>{process.send?.({cancelReview:true});}}).then(reply=>{process.send?.({reply},undefined,{},()=>{process.exit(0);});},error=>{const {code,message}=publicError(error);process.send?.({error:{code,message}},undefined,{},()=>{process.exit(2);});});});process.send?.({ready:true});
}
