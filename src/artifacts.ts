/** Offline capture/result producers and inspection. Supplied facts are data, not execution proof. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {openSync,writeSync,closeSync} from 'node:fs';
import {type Artifact,type Capture,type Json,type Obj,type Profile,type Request,type Result,type Trace,bytes,canonical,currentRuntimeGuards,object,parseJson,refuse,relative,tightenLimits,validateCapture,validateRequest,validateResult,validateTrace} from './contracts.js';
import {decimalBytes,queryDiagnostic,requestQuery} from './contracts-v7.js';
import {type Advisories,type ProfileV8,reconcileCompactions,reconcileConnections,reconcileExposure,reconcileObservations} from './contracts-v9.js';
import {type SavedReview,checkAnswer,reconcileReviews} from './contracts-review.js';
import {reviewInputs} from './reviews.js';
import {type Memory,requestMemory} from './memory.js';
import {type LoadedProfile,atomicNew,checkedPath,hash,loadProfile,regularFile,writeExclusive} from './profile.js';
// Worst-case six-byte JSON escaping plus bounded lists/metadata fits 32 MiB.
const MAX_RECORD_BYTES=32*1024*1024;
/** A file of a saved review, which has the same layout as any other run. */
const reviewFile=/^reviews\/[1-9]\d*\/(.+)$/;
function artifactReadLimit(rel:string,b?:Boundary):number{
  const review=reviewFile.exec(rel);if(review&&b?.capture.schema==='millforge-capture/v9')return review[1]==='result.json'?Number(b.capture.runtime_guards!.encoded_record_bytes):artifactReadLimit(review[1]!,b);
  if(rel==='profile/profile.json'||rel.startsWith('profile/'))return 4194304;if(b?.capture.runtime_guards){if(rel==='trace.jsonl')return b.capture.limits.trace_bytes;if(rel==='request.json'||rel==='capture.json')return Number(b.capture.runtime_guards.encoded_record_bytes);return b.capture.limits.tool_output_bytes;}if(rel==='request.json'||rel==='capture.json')return MAX_RECORD_BYTES;if(rel==='trace.jsonl')return 8388608;return 262144;}
export interface Boundary {profile:LoadedProfile;request:Request;capture:Capture}
export interface PreparedRun {dir:string;profile:LoadedProfile;request:Request}
/** Create the exclusive owned tree before any Pi import. No existing tree is adopted. */
export async function prepareCapture(dir:string,loaded:LoadedProfile,requestValue:unknown,deferRecords=false):Promise<PreparedRun>{
  const request=validateRequest(requestValue,loaded.profile,loaded.digest);
  if(request.workspace!==null){const st=await fs.stat(request.workspace);if(!st.isDirectory())refuse('workspace must be an existing directory');}
  await fs.mkdir(dir,{mode:0o700});const run={dir,profile:loaded,request};return deferRecords?run:publishPreparedInputs(run);
}
/** After capability/auth admission, freeze the input records in the already owned run tree. */
export async function publishPreparedInputs(run:PreparedRun):Promise<PreparedRun>{
  const {dir,profile:loaded,request}=run;const profileDir=path.join(dir,'profile');await fs.mkdir(profileDir,{mode:0o700});
  for(const [rel,data]of loaded.assets){const file=path.join(profileDir,rel);await fs.mkdir(path.dirname(file),{recursive:true,mode:0o700});await writeExclusive(file,data);}
  const rawRequest=JSON.stringify(request)+'\n';if(loaded.profile.schema!=='millforge-profile/v1'&&bytes(rawRequest)>currentRuntimeGuards.encoded_record_bytes)refuse('encoded request record exceeds host guard','CONTEXT_LIMIT');
  await writeExclusive(path.join(profileDir,'profile.json'),loaded.raw);await writeExclusive(path.join(dir,'request.json'),rawRequest);
  return {dir,profile:{...loaded,dir:profileDir},request};
}
/** Publish immutable actual session facts before the first model/tool effect. */
export async function finishCapture(run:PreparedRun,captureValue:unknown):Promise<Boundary>{
  const loaded=run.profile,request=run.request,capture=validateCapture(captureValue,loaded.profile,request,loaded.digest);
  if(capture.resources.some((r,i)=>r.size!==loaded.resources[i]!.size))refuse('captured resource size mismatch');
  if(loaded.resources.reduce((n,r)=>n+r.size,0)+bytes(capture.system_prompt)>capture.limits.context_bytes)refuse('captured context exceeds limit','CONTEXT_LIMIT');
  const encoded=JSON.stringify(capture)+'\n';if(capture.runtime_guards&&bytes(encoded)>Number(capture.runtime_guards.encoded_record_bytes))refuse('encoded capture exceeds host guard','CONTEXT_LIMIT');
  await writeExclusive(path.join(run.dir,'capture.json'),encoded);return {profile:loaded,request,capture};
}
/** Offline compatibility producer; supplied facts do not prove execution. */
export async function createCapture(dir:string,loaded:LoadedProfile,requestValue:unknown,captureValue:unknown):Promise<Boundary>{
  validateCapture(captureValue,loaded.profile,validateRequest(requestValue,loaded.profile,loaded.digest),loaded.digest);
  return finishCapture(await prepareCapture(dir,loaded,requestValue),captureValue);
}
/** Synchronous owned writes are drained before return; the outer worker deadline bounds a stuck OS write. */
export class TraceWriter {
  private fd:number;private sequence=0;private retained=0;private last=0;private closed=false;private models=0;
  constructor(dir:string,private readonly boundary:Boundary,private readonly started:number){this.fd=openSync(path.join(dir,'trace.jsonl'),'wx',0o600);}
  append(kind:string,payload:Obj,extraReserve=0,withinReserve?:number,beforeWrite?:()=>void):void{
    if(this.closed)refuse('trace writer closed','IO_ERROR');
    const elapsed=Math.max(this.last,performance.now()-this.started);
    const capture=this.boundary.capture;
    const schema=capture.schema==='millforge-capture/v9'?'millforge-trace/v9':capture.schema==='millforge-capture/v8'?'millforge-trace/v8':capture.schema==='millforge-capture/v7'?'millforge-trace/v7':capture.schema==='millforge-capture/v6'?'millforge-trace/v6':capture.schema==='millforge-capture/v5'?'millforge-trace/v5':capture.schema==='millforge-capture/v4'?'millforge-trace/v4':capture.schema==='millforge-capture/v3'?'millforge-trace/v3':'millforge-trace/v2';
    const value=validateTrace({schema,request_id:this.boundary.request.request_id,sequence:this.sequence+1,elapsed_ms:elapsed,kind,payload},{...this.boundary.profile.profile,limits:capture.limits},this.boundary.request,capture);
    const data=Buffer.from(JSON.stringify(value)+'\n'),reserve=(['terminal','closure','cancel','limit'].includes(kind)?0:16384)+extraReserve;
    if(withinReserve!==undefined){
      // 1,152 includes the query_end envelope, longest allowed field values and newline.
      if(kind!=='query_start'||withinReserve!==requestQuery.query_trace_reserve_bytes||data.length+1152>withinReserve||
          this.retained+reserve+withinReserve>capture.limits.trace_bytes)refuse('query trace reserve exhausted','TRACE_LIMIT');
    }
    if(capture.runtime_guards&&data.length>Number(capture.runtime_guards.encoded_record_bytes))refuse('encoded trace record exceeds host guard','TRACE_LIMIT');
    if(this.retained+data.length>this.boundary.capture.limits.trace_bytes-reserve)refuse('trace byte ceiling reached','TRACE_LIMIT');
    beforeWrite?.();
    let written=0;while(written<data.length)written+=writeSync(this.fd,data,written,data.length-written);
    this.retained+=data.length;this.sequence++;this.last=elapsed;if(kind==='model_start'||kind==='query_start')this.models++;
  }
  /** Admit the exact serialized pair before either record is written. */
  appendToolEnd(payload:Obj,join?:Obj):void{
    if(!join){this.append('tool_end',payload);return;}
    if(this.closed)refuse('trace writer closed','IO_ERROR');
    if(this.boundary.capture.schema!=='millforge-capture/v4')refuse('nested join requires v4','UNSUPPORTED_VERSION');
    const elapsed=Math.max(this.last,performance.now()-this.started);
    const records=[['nested_join',join],['tool_end',payload]] as const;
    const data=Buffer.concat(records.map(([kind,value],index)=>{
      const record=validateTrace({schema:'millforge-trace/v4',request_id:this.boundary.request.request_id,sequence:this.sequence+index+1,elapsed_ms:elapsed,kind,payload:value},{...this.boundary.profile.profile,limits:this.boundary.capture.limits},this.boundary.request,this.boundary.capture);
      const encoded=Buffer.from(JSON.stringify(record)+'\n');
      if(encoded.length>Number(this.boundary.capture.runtime_guards!.encoded_record_bytes))refuse('encoded trace record exceeds host guard','TRACE_LIMIT');return encoded;
    }));
    if(this.retained+data.length>this.boundary.capture.limits.trace_bytes-16384)refuse('trace byte ceiling reached','TRACE_LIMIT');
    let written=0;while(written<data.length)written+=writeSync(this.fd,data,written,data.length-written);
    this.retained+=data.length;this.sequence+=2;this.last=elapsed;
  }
  get modelStarts():number{return this.models;}
  get size():number{return this.retained;}
  close():void{if(!this.closed){closeSync(this.fd);this.closed=true;}}
}
async function boundary(dir:string):Promise<Boundary>{
  const st=await fs.lstat(dir);if(!st.isDirectory()||st.isSymbolicLink())refuse('run must be a real directory');const profile=await loadProfile(await checkedPath(dir,'profile'));
  const request=validateRequest(parseJson(await regularFile(await checkedPath(dir,'request.json'),MAX_RECORD_BYTES)),profile.profile,profile.digest);
  const capture=validateCapture(parseJson(await regularFile(await checkedPath(dir,'capture.json'),MAX_RECORD_BYTES)),profile.profile,request,profile.digest);
  if(capture.resources.some((r,i)=>r.size!==profile.resources[i]!.size))refuse('captured resource size mismatch');
  if(profile.resources.reduce((n,r)=>n+r.size,0)+bytes(capture.system_prompt)>capture.limits.context_bytes)refuse('captured context exceeds limit');return {profile,request,capture};
}
export async function writeTrace(dir:string,values:unknown[]):Promise<void>{
  const b=await boundary(dir);const profile={...b.profile.profile,limits:b.capture.limits};const trace=values.map(v=>validateTrace(v,profile,b.request,b.capture));const data=trace.map(v=>JSON.stringify(v)+'\n').join('');if(bytes(data)>b.capture.limits.trace_bytes)refuse('trace limit exceeded');await atomicNew(path.join(dir,'trace.jsonl'),data);
}
export async function artifactManifest(dir:string,ownedPaths:string[]):Promise<Artifact[]>{
  const b=await boundary(dir);const result:Artifact[]=[];for(const rel of [...ownedPaths].sort()){relative(rel);if(rel==='result.json'||result.some(a=>a.path===rel))refuse('invalid owned artifact declaration');const data=await regularFile(await checkedPath(dir,rel),artifactReadLimit(rel,b));result.push({path:rel,size:data.length,sha256:hash(data),media_type:b.capture.schema==='millforge-capture/v4'&&/^tmp\/pi-codemode-.*\.(png|jpg|gif|webp)$/.test(rel)?'application/octet-stream':rel.endsWith('.json')?'application/json':rel.endsWith('.jsonl')?'application/x-ndjson':'text/plain'});}return result;
}
export function requiredArtifacts(loaded:LoadedProfile):string[]{return ['capture.json','request.json','trace.jsonl','profile/profile.json',...loaded.resources.map(r=>'profile/'+r.path)].sort();}
async function validateSaved(dir:string,b:Boundary,result:Result):Promise<{trace:Trace[];reviews:ReviewSummary[]}>{
  const v7=b.capture.schema==='millforge-capture/v7';
  const v6=v7||b.capture.schema==='millforge-capture/v6';
  const python=v6||b.capture.schema==='millforge-capture/v5';
  const declared=new Set(result.artifacts.map(a=>a.path));const required=new Set(requiredArtifacts(b.profile));const extended=b.profile.profile.schema==='millforge-profile/v8'?b.profile.profile:undefined;const spillBytes=result.artifacts.filter(a=>!required.has(a.path)&&!(extended?.reviewer&&reviewFile.test(a.path))).reduce((sum,a)=>sum+a.size,0);if(spillBytes>b.capture.limits.tool_output_bytes)refuse('retained tool artifacts exceed output limit');for(const rel of required)if(!declared.has(rel))refuse('missing required artifact declaration');
  if(python&&declared.size!==required.size)refuse('Python runs cannot adopt additional artifacts');
  const allowedDirs=new Set<string>();for(const rel of declared){let parent=path.posix.dirname(rel);while(parent!=='.'){allowedDirs.add(parent);parent=path.posix.dirname(parent);}}
  const visit=async(root:string,rel=''):Promise<void>=>{for(const name of await fs.readdir(root)){const child=rel?rel+'/'+name:name;const file=path.join(root,name);const st=await fs.lstat(file);if(st.isSymbolicLink())refuse('saved symlink refused');if(st.isDirectory()){if(!allowedDirs.has(child))refuse('unowned saved directory');await visit(file,child);}else if(!st.isFile()||(child!=='result.json'&&!declared.has(child)))refuse('unowned or partial saved record');}};
  await visit(dir);
  for(const a of result.artifacts){const data=await regularFile(await checkedPath(dir,a.path),artifactReadLimit(a.path,b));if(data.length!==a.size||hash(data)!==a.sha256)refuse('artifact hash or size mismatch');}
  const raw=await regularFile(await checkedPath(dir,'trace.jsonl'),b.capture.limits.trace_bytes);if(raw.length!==result.counts.trace_bytes||!raw.length||raw[raw.length-1]!==10)refuse('truncated or miscounted trace');let content:string;try{content=new TextDecoder('utf-8',{fatal:true}).decode(raw);}catch{return refuse('invalid trace UTF-8');}
  const profile={...b.profile.profile,limits:b.capture.limits};const trace=content.slice(0,-1).split('\n').map(line=>{
    if(python&&bytes(line)+1>Number(b.capture.runtime_guards!.encoded_record_bytes))refuse('encoded trace record exceeds host guard');
    return validateTrace(parseJson(line),profile,b.request,b.capture);
  });
  const v4=b.capture.schema==='millforge-capture/v4',v2=b.capture.schema!=='millforge-capture/v1';let payloadSeen=false,httpSeen=false,httpAttempts=0;
  let elapsed=-1,models=0,tools=0,activeModel:number|null=null,activeTool:string|null=null,toolPhase=false,toolBytes=0,partialBytes=0;let lastStop:string|null=null;const seenTools=new Set<string>();let terminal:Trace|undefined;let closure:Trace|undefined;
  let activeName:string|null=null,nested=0,childStarts=0,childEnds=0,nextChild=1,joined=false,unclosedJoin=false,unsettledPython=false;const children=new Set<string>();
  let preloadReceipt=false,contextReady=false;
  trace.forEach((t,i)=>{if(t.sequence!==i+1||t.elapsed_ms<elapsed||t.elapsed_ms>Number(result.timing.elapsed_ms))refuse('trace sequence or timing mismatch');elapsed=t.elapsed_ms;
    if(i===0&&t.kind!=='capture'||i>0&&t.kind==='capture')refuse('trace must start with one capture');
    if(closure)refuse('trace event after closure');if(terminal&&t.kind!=='closure')refuse('trace event after terminal');
    if(t.kind==='model_start'){if(activeModel!==null||activeTool!==null||v4&&children.size>0||python&&(toolPhase||unsettledPython)||t.payload.attempt!==models+1)refuse('invalid model attempt sequence');models++;activeModel=models;toolPhase=false;payloadSeen=false;httpSeen=false;}
    if(v7&&t.kind==='query_start'){
      if(activeTool===null||!contextReady||t.payload.call_id!==activeTool||t.payload.attempt!==models+1)refuse('invalid query start sequence');
      models++;
    }
    if(t.kind==='provider_payload'){if(t.payload.attempt!==activeModel||payloadSeen||httpSeen)refuse('orphan or duplicate payload observation');payloadSeen=true;}
    if(t.kind==='http_attempt'){if(t.payload.attempt!==activeModel||!payloadSeen||httpSeen)refuse('orphan or duplicate HTTP attempt');httpSeen=true;httpAttempts++;if(httpAttempts>b.capture.limits.model_requests||profile.mode==='generate'&&httpAttempts>1)refuse('HTTP attempt ceiling exceeded');}
    if(t.kind==='model_end'){if(t.payload.attempt!==activeModel)refuse('orphan model end');if(v2&&['normal','tool'].includes(String(t.payload.stop))&&(!payloadSeen||!httpSeen))refuse('successful model end lacks public observations');activeModel=null;lastStop=String(t.payload.stop);toolPhase=lastStop==='tool';}
    if(t.kind==='tool_start'){
      const call=String(t.payload.call_id),child=v4&&t.payload.parent_call_id!==null;
      if(seenTools.has(call)||activeModel!==null||!toolPhase)refuse('duplicate or out-of-phase tool call');
      if(child){if(activeName!=='codemode'||t.payload.parent_call_id!==activeTool||joined||call!==activeTool+'/'+nextChild++)refuse('invalid nested ancestry or order');children.add(call);childStarts++;nested++;}
      else{if(activeTool!==null||v4&&children.size)refuse('duplicate or parallel tool call');activeTool=call;activeName=String(t.payload.name);childStarts=0;childEnds=0;nextChild=1;joined=false;}
      seenTools.add(call);tools++;if(python)toolPhase=false;
    }
    if(t.kind==='nested_join'){
      if(!v4||activeName!=='codemode'||t.payload.parent_call_id!==activeTool||joined||t.payload.started!==childStarts||t.payload.ended!==childEnds||t.payload.outstanding!==children.size)refuse('invalid nested join');joined=true;if(children.size)unclosedJoin=true;
      if(trace[i+1]?.kind!=='tool_end'||trace[i+1]?.payload.call_id!==activeTool||trace[i+1]?.payload.parent_call_id!==null)refuse('join must immediately precede parent end');
    }
    if(t.kind==='context_preload'){
      if(!v6||preloadReceipt||tools!==1||t.payload.call_id!==activeTool)refuse('invalid Python context receipt order');
      preloadReceipt=true;contextReady=t.payload.problem===null;
    }
    if(t.kind==='tool_end'){
      if(v6){
        if(tools===1&&!preloadReceipt)refuse('missing first Python context receipt');
        if(!contextReady&&(t.payload.dispatch!=='not_sent'||t.payload.cell_settled!==false||t.payload.text!==''||t.payload.truncated!==false)){
          refuse('Python context delivery must precede a cell dispatch');
        }
      }
      if(v4&&t.payload.parent_call_id!==null){const call=String(t.payload.call_id);if(t.payload.parent_call_id!==activeTool||activeName!=='codemode'||joined||!children.delete(call))refuse('orphan or late nested tool end');childEnds++;}
      else{if(t.payload.call_id!==activeTool)refuse('orphan tool end');if(v4&&activeName==='codemode'){if(!joined)refuse('missing nested join');if(t.payload.status==='completed'&&children.size)refuse('completed parent has outstanding children');}activeTool=null;activeName=null;}
      if(python&&t.payload.cell_settled!==true)unsettledPython=true;
      toolBytes+=bytes(String(t.payload.text));
    }
    if(t.kind==='output_partial')partialBytes+=bytes(String(t.payload.text));if(t.kind==='terminal')terminal=t;if(t.kind==='closure')closure=t;
  });
  if(!terminal||!closure||terminal.payload.status!==result.status||terminal.payload.code!==(result.diagnostic?.code??null)||canonical(closure.payload)!==canonical(result.closure as unknown as Obj))refuse('terminal or closure record mismatch');
  if(v4&&nested!==result.counts.nested_tool_calls)refuse('nested result count mismatch');
  if((v4||python)&&(activeTool!==null||children.size)&&result.closure.tools==='closed')refuse('pending tools require nonclosed closure');
  if(models!==result.counts.model_requests||tools!==result.counts.tool_calls||toolBytes+spillBytes>b.capture.limits.tool_output_bytes||partialBytes>b.capture.limits.output_bytes||partialBytes>Number(result.counts.output_bytes))refuse('trace count or aggregate output mismatch');
  if(result.status==='completed'&&(activeModel!==null||activeTool!==null||v4&&(children.size>0||unclosedJoin)||unsettledPython||lastStop!=='normal'||models<1))refuse('completed trace has unsettled work or invalid finish');
  if(profile.schema==='millforge-profile/v8'){reconcileExposure(trace,profile,hash(b.capture.system_prompt));reconcileObservations(trace,profile);reconcileCompactions(trace,profile,b.capture.limits.model_requests);reconcileConnections(trace,profile);}
  if(v7)reconcileQueryTrace(trace,b.capture,result,partialBytes);
  const outputBytes=result.output===null?0:bytes(typeof result.output==='string'?result.output:canonical(result.output));if(outputBytes>Number(result.counts.output_bytes))refuse('output byte count is too small');
  return {trace,reviews:extended?await checkReviews(dir,extended,b,result,trace):[]};
}
/** One review in the output of `inspect`. Its usage is in its own records, and unknown when it saved none. */
export interface ReviewSummary {review:number;request_id:string;status:string;code:string|null;model_requests:number;tool_calls:number;usage:Json}
/** Check each saved review as a run of its own, and that it is the review the parent asked for and answered from. */
async function checkReviews(dir:string,profile:ProfileV8,b:Boundary,result:Result,trace:Trace[]):Promise<ReviewSummary[]>{
  const files:string[]=[],summaries:ReviewSummary[]=[],{limits}=b.capture;
  for(const saved of reconcileReviews(trace,profile.reviewer,limits)){
    const {digest,request}=reviewInputs(profile,limits,b.request,saved.review,saved.task),rel=`reviews/${saved.review}`,own=path.join(dir,rel);let output:string|null=null,usage:Json=null;
    if(saved.profile_digest!==digest)refuse('a review ran with another profile');
    if(saved.result_sha256!==null){
      if(!result.artifacts.some(item=>item.path===rel+'/result.json'))refuse('saved reviews differ from the trace');
      if(hash(await regularFile(await checkedPath(dir,rel+'/result.json'),MAX_RECORD_BYTES))!==saved.result_sha256)refuse('a review result differs from the trace');
      const {result:found,capture}=await inspectRun(own);
      if(canonical(parseJson(await regularFile(path.join(own,'request.json'),MAX_RECORD_BYTES)))!==canonical(request as unknown as Obj)||capture.profile_digest!==digest||
        canonical(object(capture.runtime).pi!)!==canonical(object(b.capture.runtime).pi!))refuse('a review ran with another request');
      if(found.status!==saved.status||(found.diagnostic?.code??null)!==saved.code||found.counts.model_requests!==saved.charged.model_requests||found.counts.tool_calls!==saved.charged.tool_calls)refuse('a review ended in another way than the trace');
      output=found.output as string|null;usage=found.counts.usage??null;files.push(...found.artifacts.map(item=>`${rel}/${item.path}`),rel+'/result.json');
    }
    checkAnswer(saved,output,profile.reviewer!,{status:result.status,code:result.diagnostic?.code??null});
    summaries.push({review:saved.review,request_id:request.request_id,status:saved.status,code:saved.code,...saved.charged,usage});
  }
  if(canonical(files.sort())!==canonical(result.artifacts.map(item=>item.path).filter(file=>file.startsWith('reviews/')).sort()))refuse('saved reviews differ from the trace');
  return summaries;
}
/** Replay v7-only facts after validating each record and the common root/tool lifecycle. */
function reconcileQueryTrace(trace: Trace[], capture: Capture, result: Result, partialBytes: number): void {
  const limits = capture.limits;
  const guard = BigInt(Number(capture.runtime_guards!.encoded_response_bytes));
  const encodedBudget = BigInt(limits.model_requests) * guard;
  let requestBytes = 0n, responseBytes = 0n, visibleBytes = 0n;
  let rootStarts = 0, rootHttp = 0, childStarts = 0, childHttp = 0, delivered = 0;
  let childVisibleCap = 0n, childEncodedCap = 0n;
  let rootPartialBytes = 0n;
  let activeRoot = false, rootFetchSeen = false, cellOrdinal = 0, cell: string | null = null;
  let start: Obj | undefined, end: Obj | undefined, refusal: Obj | undefined;
  let finalRoot = false, finalStarted = false, finalCompleted = false, closed = false;
  let terminalProblem: string | undefined, allReturned = true, uncertainReader = false;
  let unknownUsage = false, usage: Obj | null = null;
  let nestedHost = 0, nestedBridge = 0;

  function account(p: Obj, child: boolean): void {
    const received = decimalBytes(p.response_bytes), visible = decimalBytes(p.visible_bytes);
    responseBytes += received; visibleBytes += visible; requestBytes += decimalBytes(p.request_bytes);
    if (p.reader === 'uncertain') uncertainReader = true;
    if (p.http === 1) {
      if (child) childHttp++; else rootHttp++;
      const nativeTerminal = child ? p.raw_finish_count === 1 :
        p.native_terminal === 'chat.finish_reason' && p.native_status !== null && p.response_model === capture.binding.model_id;
      if (p.wire !== 'dispatched' || p.reader !== 'joined' || p.sdk_terminal !== 'done' || !nativeTerminal) allReturned = false;
    }
    if (child) {
      const encodedOver = received > childEncodedCap, visibleOver = visible > childVisibleCap;
      // An in-flight chunk is charged even when a different failure already closed the gate.
      if (p.problem === null && (encodedOver || visibleOver) || p.problem === 'ENCODED_LIMIT' && !encodedOver ||
          p.problem === 'VISIBLE_LIMIT' && !visibleOver) refuse('child cap and refusal mismatch');
    }
    if (!child && (received > guard || responseBytes > encodedBudget || visibleBytes > BigInt(limits.output_bytes))) {
      if (p.stop === 'normal' || p.stop === 'tool') refuse('successful root exceeded its admitted bounds');
      closed = true;
    }
    if (p.usage === null) { unknownUsage = true; return; }
    const attemptUsage = object(p.usage);
    if (usage === null) { usage = {...attemptUsage}; return; }
    for (const [key,value] of Object.entries(attemptUsage)) {
      if (value === null || usage[key] === null) { usage[key] = null; continue; }
      const sum = Number(value) + Number(usage[key]);
      if (!Number.isSafeInteger(sum)) refuse('unsafe aggregate token count');
      usage[key] = sum;
    }
  }

  for (const {kind,payload: p} of trace) {
    if (kind === 'model_start') {
      if (closed || finalStarted) refuse('root request after query gate closure');
      if (finalRoot) finalStarted = true;
      rootStarts++; activeRoot = true; rootFetchSeen = false; rootPartialBytes = 0n;
    } else if (kind === 'output_partial') {
      if (!activeRoot) refuse('partial root text outside root attempt');
      rootPartialBytes += BigInt(bytes(String(p.text)));
    } else if (kind === 'http_attempt') {
      rootFetchSeen = true;
    } else if (kind === 'model_end') {
      if (p.http !== Number(rootFetchSeen)) refuse('root HTTP observation mismatch');
      if (rootPartialBytes > decimalBytes(p.visible_bytes)) refuse('retained root text exceeds its observed visible bytes');
      if ((p.problem === 'FINAL_ROOT_TOOL') !== (finalStarted && p.stop === 'tool')) refuse('terminal-only root policy mismatch');
      if (p.problem === 'FINAL_ROOT_TOOL') { terminalProblem = p.problem; closed = true; }
      account(p,false); activeRoot = false;
      if (finalStarted) finalCompleted = p.stop === 'normal' && p.problem === null;
    } else if (kind === 'tool_start') {
      if (closed || finalRoot) refuse('tool started after final-root policy or gate closure');
      cell = String(p.call_id); cellOrdinal++; start = undefined; end = undefined; refusal = undefined;
    } else if (kind === 'query_refused') {
      if (cell === null || p.call_id !== cell || start || refusal || closed) refuse('orphan or duplicate query refusal');
      if (p.query_id !== null && p.query_id !== cellOrdinal) refuse('refusal query ordinal mismatch');
      if (p.side === 'host') {
        const budgetRefusal = limits.model_requests-rootStarts-childStarts < 2 ? 'REQUEST_RESERVE' :
          BigInt(limits.output_bytes)-visibleBytes <= BigInt(requestQuery.final_visible_reserve_bytes) ? 'OUTPUT_RESERVE' :
          encodedBudget-responseBytes <= guard ? 'ENCODED_RESERVE' : null;
        if (['REQUEST_RESERVE','OUTPUT_RESERVE','ENCODED_RESERVE'].includes(String(p.problem)) && p.problem !== budgetRefusal ||
            ['TRACE_RESERVE','TIME_RESERVE'].includes(String(p.problem)) && budgetRefusal) refuse('query refusal contradicts available reserve');
      }
      refusal = p; closed = true; terminalProblem = String(p.problem);
    } else if (kind === 'query_start') {
      if (!cell || start || refusal || closed || childStarts || p.query_id !== cellOrdinal ||
          limits.model_requests - rootStarts < 2) refuse('invalid query admission or user-cell ordinal');
      const visible = BigInt(limits.output_bytes) - visibleBytes - BigInt(requestQuery.final_visible_reserve_bytes);
      const encoded = encodedBudget - responseBytes - guard;
      if (visible < 1n || encoded < 1n) refuse('child admission exhausted reserved root capacity');
      childVisibleCap = visible < BigInt(requestQuery.reply_max_bytes) ? visible : BigInt(requestQuery.reply_max_bytes);
      childEncodedCap = encoded < BigInt(requestQuery.child_response_max_bytes) ? encoded : BigInt(requestQuery.child_response_max_bytes);
      start = p; childStarts++;
    } else if (kind === 'query_end') {
      if (!start || end || p.call_id !== cell || p.query_id !== start.query_id || p.attempt !== start.attempt) refuse('query settlement mismatch');
      end = p; account(p,true);
      if (p.problem !== null) { terminalProblem = String(p.problem); closed = true; }
    } else if (kind === 'tool_end') {
      const q = object(p.query), b = q.bridge === null ? null : object(q.bridge);
      const inbound = Number(q.host_nested_in), outbound = Number(q.host_nested_out);
      nestedHost += inbound + outbound;
      if (b) nestedBridge += Number(b.nested_in) + Number(b.nested_out);
      if (nestedHost > requestQuery.nested_max_bytes + 4 || nestedBridge > requestQuery.nested_max_bytes + 4) refuse('invocation nested ledger exceeded');
      if (q.query_id !== null && q.query_id !== cellOrdinal || p.dispatch === 'sent' && (q.query_id === null || q.execute_id === null) ||
          p.dispatch === 'not_sent' && q.execute_id !== null) refuse('tool query/execute identity mismatch');
      if (p.cell_settled && !b || b && p.dispatch !== 'sent') refuse('cell settlement and bridge receipt mismatch');
      if (start && (!end || q.query_id !== start.query_id || start.execute_id !== q.execute_id || p.dispatch !== 'sent' ||
                    inbound <= Number(start.prompt_bytes))) refuse('query lacks dispatched authority, frame or settlement');
      if ((!end || end.problem !== null) && (q.host_reply !== 'not_sent' || b && b.stdin_reply !== 'not_sent')) {
        refuse('reply without an accepted child terminal');
      }
      const confirmed = q.host_reply === 'sent' && b?.stdin_reply === 'sent';
      if (confirmed) {
        if (Number(b!.nested_out) !== inbound || Number(b!.nested_in) !== outbound ||
            outbound <= Number(end!.reply_bytes) || Number(b!.stdin_out) <= Number(end!.reply_bytes) ||
            Number(b!.stdin_in) <= Number(start!.prompt_bytes)) refuse('confirmed handoff byte ledgers mismatch');
        delivered++;
      }
      if (end?.problem && (q.problem !== end.problem || q.stop_origin !== end.stop_origin)) refuse('child stop cause changed during teardown');
      if (refusal && (q.problem !== refusal.problem || q.query_id !== refusal.query_id ||
          refusal.side === 'bridge' && b?.problem !== refusal.problem)) refuse('query refusal and tool settlement mismatch');
      if (b?.problem && !start && refusal?.side !== 'bridge') {
        // A matching bridge end can arrive after the host has latched an independent stop.
        const stopped = q.problem === 'CANCELLED' && p.status === 'cancelled' && q.stop_origin === 'operator' ||
          q.problem === 'TIMEOUT' && p.status === 'timeout' && (q.stop_origin === 'cell_deadline' || q.stop_origin === 'work_deadline');
        if (!stopped) refuse('missing pre-attempt bridge refusal');
      }
      if (!start && !refusal && q.problem === null && (inbound || outbound || b && (b.nested_in || b.nested_out || b.stdin_in || b.stdin_out))) {
        refuse('unattributed nested exchange');
      }
      if (b?.problem && q.problem === null || end && !confirmed && q.problem === null) refuse('query path lacks handoff or stop cause');
      if (q.problem !== null) {
        if (p.status === 'completed') refuse('query problem in completed tool');
        closed = true; terminalProblem = String(q.problem);
      }
      if (!p.cell_settled || end && p.status !== 'completed') closed = true;
      if (end && !closed && confirmed && p.cell_settled && p.status === 'completed') finalRoot = true;
      cell = null;
    }
  }

  if (cell || activeRoot) refuse('v7 publication lacks complete attempt or cell settlement');
  const attempts = {started: {root: rootStarts, child: childStarts, total: rootStarts + childStarts},
    http: {root: rootHttp, child: childHttp, total: rootHttp + childHttp}};
  const c = result.counts;
  if (canonical(attempts) !== canonical(c.attempts!) || c.child_delivered !== delivered ||
      decimalBytes(c.request_bytes) !== requestBytes || decimalBytes(c.response_bytes) !== responseBytes ||
      decimalBytes(c.visible_bytes) !== visibleBytes || canonical(c.usage!) !== canonical(unknownUsage ? null : usage)) {
    refuse('v7 result differs from observed attempts, bytes, usage or deliveries');
  }
  const inference = attempts.http.total > 0 && allReturned ? 'response_returned' : 'disconnected_unknown';
  if (result.closure.inference !== inference) refuse('inference closure differs from counted HTTP outcomes');
  if (uncertainReader && result.diagnostic?.code !== 'CLOSURE_UNCERTAIN') refuse('unjoined reader requires uncertain closure');
  if (terminalProblem && terminalProblem !== 'INVOCATION_FAILED' && result.diagnostic?.code !== 'CLOSURE_UNCERTAIN' &&
      result.diagnostic?.code !== queryDiagnostic(terminalProblem)) refuse('query diagnostic mismatch');
  if (result.status === 'completed' && (closed || childStarts > 0 && !finalCompleted)) refuse('completed invocation lacks settled final root');
  if (typeof result.output === 'string' && c.output_bytes !== Math.max(partialBytes, bytes(result.output))) {
    refuse('text result count differs from retained root text');
  }
}

/** Publish one final record after complete offline consistency validation. */
export async function publishResult(dir:string,value:unknown):Promise<Result>{
  const b=await boundary(dir);const result=validateResult(value,b.profile.profile,b.request,b.capture);await validateSaved(dir,b,result);const encoded=JSON.stringify(result)+'\n';if(b.capture.runtime_guards&&bytes(encoded)>Number(b.capture.runtime_guards.encoded_record_bytes))refuse('encoded result exceeds host guard','OUTPUT_LIMIT');await atomicNew(path.join(dir,'result.json'),encoded);return result;
}
/** Inspect only saved owned bytes. It never relaunches, probes or repairs a run. */
export async function inspectRun(dir:string):Promise<{result:Result;capture:Capture;trace_records:number;advisories?:Advisories;reviews?:ReviewSummary[];memory?:Memory}>{
  const b=await boundary(dir);const limit=b.capture.schema==='millforge-capture/v5'||b.capture.schema==='millforge-capture/v6'||b.capture.schema==='millforge-capture/v7'?Number(b.capture.runtime_guards!.encoded_record_bytes):MAX_RECORD_BYTES;
  const result=validateResult(parseJson(await regularFile(await checkedPath(dir,'result.json'),limit)),b.profile.profile,b.request,b.capture);const {trace,reviews}=await validateSaved(dir,b,result);
  const memory=requestMemory(b.request,b.profile.profile);
  const profile=b.profile.profile,advisories=profile.schema==='millforge-profile/v8'?reconcileObservations(trace,profile):undefined;
  return {result,capture:b.capture,trace_records:trace.length,...(advisories?{advisories}:{}),...(profile.schema==='millforge-profile/v8'&&profile.reviewer?{reviews}:{}),...(memory?{memory}:{})};
}
