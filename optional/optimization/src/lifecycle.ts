/** Owned foreground processes and already-provisioned Podman/broker clients. */
import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {type Obj,type Scope,type Target,OptimizationError,absolute,canonical,checked,directory,exact,executionKeysV1,executionKeysV2,fail,hash,integer,isV2,member,object,parse,read,requireOptimizerScope,roleTarget,same,sha,target,tree} from './contracts.js';
import {type DeploymentPaths,protectedInput,protectedRead} from './protected-deployment.js';
export interface ProcessSpec {executable:string;args:string[];cwd:string;env:NodeJS.ProcessEnv;deadline:number;maxOutput:number}
export interface ProcessResult {exit:number|null;signal:string|null;stdout:string;stderr:string;pid:number|null;pid_start:string|null;pgid:number|null;closed:boolean;timedOut:boolean;cancelled:boolean}
export interface Broker {identity():Promise<Obj>;admit(value:Obj):Promise<Obj>;close(requestId:string,deadline?:number):Promise<Obj>}
export interface Dependencies {runProcess:(spec:ProcessSpec,signal?:AbortSignal,cleanupDeadline?:()=>number)=>Promise<ProcessResult>;broker:(execution:Obj,deadline:number)=>Broker;now:()=>number;scope:Scope;signal?:AbortSignal;codemodeDeployment?:DeploymentPaths}
function groupExists(pid:number):boolean {try{process.kill(-pid,0);return true;}catch(e){if((e as NodeJS.ErrnoException).code==='ESRCH')return false;return true;}}
export async function runProcess(spec:ProcessSpec,signal?:AbortSignal,cleanupDeadline?:()=>number):Promise<ProcessResult>{
 if(signal?.aborted)throw new OptimizationError('CANCELLED','cancelled before process');
 return new Promise((resolve,reject)=>{let stdout='',stderr='',size=0,timedOut=false,cancelled=false,stopping=false,settled=false,kill:NodeJS.Timeout|undefined,finish:NodeJS.Timeout|undefined,pidStart:string|null=null;
 const child=spawn(spec.executable,spec.args,{cwd:spec.cwd,env:spec.env,detached:true,stdio:['ignore','pipe','pipe']});
 if(child.pid)void fs.readFile(`/proc/${child.pid}/stat`,'utf8').then(s=>{pidStart=s.slice(s.lastIndexOf(')')+2).split(' ')[19]??null;}).catch(()=>{});
 const send=(name:NodeJS.Signals):void=>{if(child.pid)try{process.kill(-child.pid,name);}catch(e){if((e as NodeJS.ErrnoException).code!=='ESRCH')void e;}};
 const clean=():void=>{clearTimeout(timer);if(kill)clearTimeout(kill);if(finish)clearTimeout(finish);signal?.removeEventListener('abort',cancel);};
 const done=(exit:number|null,sig:string|null,closed:boolean):void=>{if(settled)return;settled=true;clean();resolve({exit,signal:sig,stdout,stderr,pid:child.pid??null,pid_start:pidStart,pgid:child.pid??null,closed,timedOut,cancelled});};
 const stop=():void=>{
  if(stopping)return;stopping=true;clearTimeout(timer);
  // Capture once: repeated signals and later phases cannot renew a terminal episode.
  const stopNow=performance.now(),bound=Math.min(spec.deadline,cleanupDeadline?cleanupDeadline():stopNow+5000),remaining=Math.max(0,bound-stopNow);
  send('SIGTERM');
  kill=setTimeout(()=>send('SIGKILL'),Math.max(0,Math.min(1250,remaining-100)));
  // An expired drain budget is uncertainty, never evidence of reap or physical closure.
  finish=setTimeout(()=>{send('SIGKILL');done(null,null,false);},remaining);
 };
 const cancel=():void=>{cancelled=true;stop();};signal?.addEventListener('abort',cancel,{once:true});
 const timer=setTimeout(()=>{timedOut=true;stop();},Math.max(1,spec.deadline-performance.now()-1500));
 child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
 const chunk=(value:string,error:boolean):void=>{size+=Buffer.byteLength(value,'utf8');if(size>spec.maxOutput){stop();return;}if(error)stderr+=value;else stdout+=value;};child.stdout.on('data',b=>chunk(b,false));child.stderr.on('data',b=>chunk(b,true));
 child.once('error',e=>{if(settled)return;settled=true;clean();reject(e);});child.once('close',(code,sig)=>{const remains=child.pid!==undefined&&groupExists(child.pid);if(remains)send('SIGKILL');done(code,sig,!remains&&size<=spec.maxOutput);});
 });
}
export function productionDependencies(signal?:AbortSignal):Dependencies{return {runProcess,broker:(execution,deadline)=>new HttpBroker(execution.broker.endpoint,deadline),now:()=>performance.now(),scope:'deployed',...(signal?{signal}:{})};}
export function processSpec(executable:string,args:string[],cwd:string,deadline:number,env:NodeJS.ProcessEnv={}):ProcessSpec{return {executable,args,cwd,deadline,env:{PATH:path.dirname(process.execPath),...env},maxOutput:100663296};}
export async function baseCommand(base:Obj,args:string[],deps:Dependencies,deadline:number):Promise<Obj>{const result=await deps.runProcess(processSpec(process.execPath,[base.cli_path,...args],path.dirname(base.cli_path),deadline),deps.signal);if(!result.closed||result.exit!==0||result.timedOut||result.cancelled)fail('public base validation failed','IO_ERROR');return objectResult(result.stdout);}
function objectResult(s:string):Obj{return exactObject(parse(s));}function exactObject(v:unknown):Obj {if(v===null||typeof v!=='object'||Array.isArray(v))fail('JSON object response required');return v as Obj;}
export async function profile(base:Obj,dir:string,deps:Dependencies,deadline:number,expectedSchema:Target['profile_schema']=target.profile_schema):Promise<{profile:Obj;digest:string;dir:string;assets:Map<string,Buffer>}>{
 const validated=await baseCommand(base,['profile','validate',dir],deps,deadline);
 const shown=await baseCommand(base,['profile','show',dir],deps,deadline);
 exact(shown,['profile','digest']);sha(shown.digest);
 if(validated.valid!==true||validated.digest!==shown.digest)fail('profile changed during validation');
 if(shown.profile.schema!==expectedSchema||shown.profile.runtime.binding_version!==target.binding_version)fail('unsupported optimizer profile');
 const assets=new Map<string,Buffer>();
 for(const a of shown.profile.assets){
  const data=await read(path.join(dir,a.path),4194304);
  if(hash(data)!==a.sha256||(await fs.lstat(path.join(dir,a.path))).mode&0o111)fail('asset changed/executable');
  assets.set(a.path,data);
 }
 return {profile:shown.profile,digest:shown.digest,dir,assets};
}
export async function verifyBase(base:Obj,effectful=false):Promise<void>{
 const cli=await fs.realpath(absolute(base.cli_path)),prefix=await directory(base.prefix_path);
 if(cli!==base.cli_path||!cli.startsWith(prefix+path.sep)||hash(await read(cli))!==base.cli_sha256)fail('base identity changed');
 const installed=await tree(prefix,Number.MAX_SAFE_INTEGER,true);
 if(installed.digest!==base.tree_sha256)fail('base identity changed');
 if(effectful){
  const packages=[['Millforge','@millrace-ai/millforge',base.package_version],
   ['Pi','@earendil-works/pi-coding-agent',base.pi_version],['Pi','@earendil-works/pi-ai',base.pi_version]] as const;
  for(const [label,name,version] of packages){
   const manifest='node_modules/'+name+'/package.json';
   const captured=installed.files.find(file=>file.path===manifest&&file.type==='file');
   if(!captured)fail(`installed ${label} package metadata is missing`,'UNSUPPORTED_VERSION');
   const bytes=await read(await checked(prefix,manifest),1048576);
   if(hash(bytes)!==captured.value)fail(`installed ${label} package metadata changed`);
   const packageMetadata=object(parse(bytes));
   if(packageMetadata.name!==name||packageMetadata.version!==version){
    fail(`installed ${label} package version or name differs from campaign`,'UNSUPPORTED_VERSION');
   }
  }
 }
}
/** One strict matcher for runtime qualification and pure evidence assessment; v1 keeps its original fields. */
export function matchQualification(q:Obj,c:Obj,scope:string,proposerDigest:string|null,protectedCodemode=false):Obj {
 const v2=isV2(c);exact(q,v2?['schema','scope','base','execution','host_facts','evaluator','proposal_profile_digest','checks']:['schema','scope','base','execution','host_facts','checks']);
 if(q.schema!==(v2?'millforge-optimization-qualification/v2':'millforge-optimization-qualification/v1'))fail('unsupported qualification schema','UNSUPPORTED_VERSION');
 member(q.scope,['test','deployed']);requireOptimizerScope(c,q.scope,protectedCodemode);if(q.scope!==scope)fail('qualification scope mismatch');
 const {qualification:_q,...identity}=c.execution;if(!same(q.base,c.base)||!same(q.execution,identity))fail('qualification identities mismatch');
 const facts=exact(q.host_facts,['podman_client_version','arch','os','kernel','rootless','network_sha256']);if(v2&&(facts.rootless!==true||facts.network_sha256!==c.execution.network.sha256))fail('qualification host facts mismatch');
 if(v2){const ev=exact(q.evaluator,['evaluator_id','evaluator_digest','mode']);if(ev.evaluator_id!==c.task.evaluator_id||ev.evaluator_digest!==c.task.evaluator_digest||ev.mode!=='data_only')fail('qualification evaluator mismatch');const expected=c.purpose==='baseline_validation'?null:c.proposal_profile.profile_digest;if(q.proposal_profile_digest!==expected||proposerDigest!==null&&proposerDigest!==expected)fail('qualification proposer mismatch');}
 const checks=exact(q.checks,['closed_egress','broker_accounting','evaluator_isolation','writer_closure','host_credentials_denied']);if(Object.values(checks).some(v=>v!==true))fail('protection unproven');return q;
}
export async function deployedQualification(paths:DeploymentPaths,c:Obj):Promise<Buffer> {
 const ref=c.execution.qualification;
 await protectedInput(paths,ref.path,'file');
 const bytes=await protectedRead(ref.path);
 if(hash(bytes)!==ref.sha256)fail('qualification changed');
 matchQualification(object(parse(bytes)),c,'deployed',null,true);
 return bytes;
}

/** Parent-held copy of the public base run stdout Result in the expected slot family. */
export function stdoutResult(stdout:string,expectedSchema:Target['result_schema']=target.result_schema):Obj {
 let value:Obj;
 try{value=objectResult(stdout);}catch{return fail('public base Result stdout missing or invalid','CLOSURE_UNCERTAIN');}
 if(value.schema!==expectedSchema)fail('public base Result stdout family mismatch','CLOSURE_UNCERTAIN');
 return value;
}
/** Shared v2 trust guard for the captured public Result and the saved chain. */
export function assertParentHeldResult(anchor:Obj,result:Obj):void {if(!same(result,anchor))fail('saved run Result differs from parent-held public Result');}
/** The public inspector validates the saved chain. Match that chain to the frozen slot. */
export function assertSlotRecords(inspected:Obj,c:Obj,slot:Obj,profileDigest:string,profileId:string):void {
 const proposal=slot.kind==='proposal',family=roleTarget(c,proposal);
 const result=exactObject(inspected.result),capture=exactObject(inspected.capture);
 if(result.schema!==family.result_schema||capture.schema!==family.capture_schema||
    result.mode!==(proposal?'generate':'agent')||
    result.request_id!==slot.request_id||capture.request_id!==slot.request_id||
    result.profile_id!==profileId||result.profile_digest!==profileDigest||capture.profile_digest!==profileDigest||
    capture.versions?.millforge!==c.base.package_version||capture.versions?.pi!==c.base.pi_version||
    !same(capture.limits,slot.limits))fail('slot public records mismatch');
 integer(result.counts.model_requests,0,slot.limits.model_requests);
 integer(result.counts.tool_calls,0,slot.limits.tool_calls);
}
async function command(execution:Obj,args:string[],deps:Dependencies,deadline:number):Promise<Obj|Obj[]>{const r=await deps.runProcess(processSpec(execution.runtime_path,args,path.dirname(execution.runtime_path),deadline,execution.host_environment??{}),deps.signal);if(r.exit!==0||!r.closed||r.timedOut||r.cancelled)fail('Podman inspection failed','IO_ERROR');return parse(r.stdout);}
export async function qualify(c:Obj,deps:Dependencies,deadline:number,proposerDigest:string|null=null,admittedBytes?:Buffer):Promise<{qualification:Obj;broker:Broker;identity:Obj}>{
 requireOptimizerScope(c,deps.scope,admittedBytes!==undefined,true);
 const e=exact(c.execution,isV2(c)?executionKeysV2:executionKeysV1);if(e.runtime!=='podman')fail('unsupported runtime');absolute(e.runtime_path);if(hash(await read(e.runtime_path))!==e.runtime_sha256)fail('runtime changed');for(const key of ['image_digest','evaluator_image_digest'])if(!/^sha256:[a-f0-9]{64}$/.test(e[key]))fail('immutable image digest required');
 const qualificationBytes=admittedBytes??await read(e.qualification.path);if(hash(qualificationBytes)!==e.qualification.sha256)fail('qualification changed');
 const q=exactObject(parse(qualificationBytes));matchQualification(q,c,deps.scope,proposerDigest,admittedBytes!==undefined);
 const version=await command(e,['version','--format','json'],deps,deadline) as Obj,info=await command(e,['info','--format','json'],deps,deadline) as Obj,network=await command(e,['network','inspect','--format','json',e.network.name],deps,deadline);const facts={podman_client_version:version.Client?.Version,arch:info.host?.arch,os:info.host?.os,kernel:info.host?.kernel,rootless:info.host?.security?.rootless,network_sha256:hash(canonical(network))};if(!same(facts,q.host_facts)||facts.rootless!==true||facts.podman_client_version!==e.runtime_version||facts.network_sha256!==e.network.sha256||!Array.isArray(network)||network.length!==1||network[0].internal!==true)fail('host/network mismatch');
 for(const key of ['image_digest','evaluator_image_digest']){const image=await command(e,['image','inspect','--format','json',e[key]],deps,deadline);if(!Array.isArray(image)||image.length!==1)fail('image identity mismatch');const rawId=image[0].Id,configId=typeof rawId==='string'&&/^(?:sha256:)?[a-f0-9]{64}$/.test(rawId)?'sha256:'+rawId.replace(/^sha256:/,''):null;if(image[0].Digest!==e[key]&&(!isV2(c)||configId!==e[key]))fail('image identity mismatch');}
 const broker=deps.broker(e,deadline),bi=await broker.identity();exact(bi,['artifact_digest','config_digest','route_digest','access_modes']);for(const key of ['artifact_digest','config_digest','route_digest'])if(bi[key]!==e.broker[key])fail('broker identity mismatch');exact(bi.access_modes,['target','proposal']);return {qualification:q,broker,identity:bi};
}
export function authAdmission(p:Obj,endpoint:string,mode:Obj|null):void {if(p.model.base_url!==endpoint)fail('captured endpoint mismatch');const a=p.model.auth;if(a.kind==='oauth')fail('OAuth optimizer topology is unqualified','UNSUPPORTED_BINDING');if(!mode)fail('broker auth policy missing');exact(mode,['kind','env_name']);if(a.kind==='none'){if(mode.kind!=='network'||mode.env_name!==null)fail('none-auth requires network identity');}else if(a.kind==='env'){if(mode.kind!=='env'||mode.env_name!==a.name)fail('env auth mismatch');}else fail('unsupported auth');}
/** Captured v2 host_generate proposer: one-request no-tool generate; auth:none fake or official OpenAI OAuth with a captured home. */
export function hostAdmission(p:Obj,c:Obj,proposalMode:unknown):void {const x=c.execution.proposal_execution;if(proposalMode!==null)fail('host proposer must not expose a broker proposal route');if(p.schema!=='millforge-profile/v2'||p.mode!=='generate'||p.tools.length!==0||p.capabilities.extensions.length!==0||p.capabilities.packages.length!==0||p.limits.model_requests!==1||p.limits.tool_calls!==0)fail('host proposer must be one-request no-tool generate','UNSUPPORTED_BINDING');if(p.model.base_url!==c.execution.model_endpoint.proposal)fail('captured endpoint mismatch');const a=p.model.auth;if(a.kind==='none'){if(x.auth_home!==null)fail('auth:none host proposer takes no auth home');}else if(a.kind==='oauth'){if(a.provider!=='openai'||p.model.provider!=='openai'||p.model.api!=='openai-responses'||p.model.base_url!=='https://api.openai.com/v1'||x.auth_home===null)fail('unsupported host OAuth binding','UNSUPPORTED_BINDING');}else fail('host proposer auth unsupported','UNSUPPORTED_BINDING');}
/** Public base CLI argument array for the host teacher; sanitized Node-directory PATH only, no Podman host environment. */
export function hostSpec(c:Obj,pdir:string,request:string,outputDir:string,cwd:string,deadline:number):ProcessSpec {const home=c.execution.proposal_execution.auth_home;return processSpec(process.execPath,[c.base.cli_path,'run','--profile',pdir,'--request',request,'--output-dir',outputDir,...(home===null?[]:['--auth-home',home])],cwd,deadline);}
/** Host physical closure: inference may remain disconnected_unknown for a validated failed prefix. */
export function hostClosed(result:Obj):boolean {const c=result.closure;return c?.worker==='closed'&&c.tools==='closed'&&c.writers==='closed'&&c.detached_effects==='none_observed';}
/** Trusted-base trace counts for a host generate run; inconsistent prefixes are uncertainty, never zero. */
export function hostCounts(trace:string,result:Obj):{model_starts:number;http_attempts:number}|null {let starts=0,http=0,tools=0;for(const line of trace.split('\n').filter(Boolean)){const kind=exactObject(parse(line)).kind;if(kind==='model_start')starts++;else if(kind==='http_attempt')http++;else if(kind==='tool_start')tools++;}if(starts>1||http>1||http>starts||tools!==0||result.counts?.tool_calls!==0||result.counts?.model_requests!==starts)return null;if(result.status==='completed'&&(starts!==1||http!==1))return null;return {model_starts:starts,http_attempts:http};}
export function accessEnvironment(p:Obj,response:Obj,campaignDigest:string,requestId:string,routeDigest:string):NodeJS.ProcessEnv {exact(response,['campaign_digest','request_id','route_digest','access']);if(response.campaign_digest!==campaignDigest||response.request_id!==requestId||response.route_digest!==routeDigest)fail('broker claim response mismatch');if(p.model.auth.kind==='none'){if(response.access!==null)fail('unexpected access');return {};}const a=exact(response.access,['env_name','value']);if(a.env_name!==p.model.auth.name||typeof a.value!=='string'||!a.value)fail('broker access mismatch');return {[a.env_name]:a.value};}
export function workerSpec(c:Obj,work:string,pdir:string,request:string,workspace:string,output:string,cidfile:string,deadline:number,env:NodeJS.ProcessEnv):ProcessSpec {const e=c.execution,args=['run','--pull=never','--name',`mfopt-${c.campaign_id}-${work}`,'--cidfile',cidfile,'--rm=false','--read-only','--userns=keep-id','--cap-drop=ALL','--security-opt=no-new-privileges','--network',e.network.name,'--pids-limit=128','--memory=2g','--memory-swap=2g','--cpus=4','--tmpfs','/tmp:rw,nosuid,nodev,size=64m','--workdir','/workspace','--volume',`${c.base.prefix_path}:/millforge:ro`,'--volume',`${pdir}:/profile:ro`,'--volume',`${request}:/request.json:ro`,'--volume',`${workspace}:/workspace:rw`,'--volume',`${output}:/output:rw`];for(const name of Object.keys(env))args.push('--env',name);args.push(e.image_digest,'/usr/local/bin/node','/millforge/'+path.relative(c.base.prefix_path,c.base.cli_path).split(path.sep).join('/'),'run','--profile','/profile','--request','/request.json','--output-dir','/output/run');return processSpec(e.runtime_path,args,output,deadline,{...e.host_environment,...env});}
export function evaluatorSpec(c:Obj,work:string,deliverables:string,receiptDir:string,cidfile:string,entrypoint:string,deadline:number):ProcessSpec {const e=c.execution;return processSpec(e.runtime_path,['run','--pull=never','--name',`mfopt-${c.campaign_id}-${work}-eval`,'--cidfile',cidfile,'--rm=false','--read-only','--userns=keep-id','--cap-drop=ALL','--security-opt=no-new-privileges','--network=none','--pids-limit=128','--memory=2g','--memory-swap=2g','--cpus=4','--tmpfs','/tmp:rw,nosuid,nodev,size=64m','--workdir','/deliverables','--volume',`${c.task.evaluator_path}:/evaluator:ro`,'--volume',`${deliverables}:/deliverables:ro`,'--volume',`${receiptDir}:/receipts:rw`,e.evaluator_image_digest,'/usr/local/bin/node','/evaluator/'+entrypoint,'--deliverables','/deliverables','--output','/receipts/evaluation.json'],receiptDir,deadline,e.host_environment??{});}
export async function containerClosure(c:Obj,result:ProcessResult,cidfile:string,deps:Dependencies,deadline:number):Promise<Obj>{let cid:string|null=null;let container='may_live';const {signal:_cancel,...cleanupDeps}=deps;try{cid=(await read(cidfile,256)).toString().trim();if(!/^[a-f0-9]{12,64}$/.test(cid))fail('invalid owned CID');const inspect=async():Promise<boolean>=>{const value=await command(c.execution,['inspect','--format','json',cid!],cleanupDeps,deadline);return Array.isArray(value)&&value.length===1&&value[0].Id===cid&&value[0].State?.Running===false;};const action=async(args:string[]):Promise<void>=>{const value=await cleanupDeps.runProcess(processSpec(c.execution.runtime_path,args,path.dirname(c.execution.runtime_path),deadline,c.execution.host_environment??{}));if(value.exit!==0||!value.closed)fail('owned container action failed');};let stopped=await inspect();if(!stopped&&deps.now()<deadline){await action(['kill','--signal','TERM',cid]);stopped=await inspect();if(!stopped&&deps.now()<deadline){await action(['kill','--signal','KILL',cid]);stopped=await inspect();}}if(stopped){container='closed';await action(['rm',cid]);}}catch{/* Preserve uncertainty; never guess ownership from name. */}return {pid:result.pid,pid_start:result.pid_start,pgid:result.pgid,container_id:cid,process:result.closed?'closed':'may_live',container};}
export const notStarted=():Obj=>({pid:null,pid_start:null,pgid:null,container_id:null,process:'not_started',container:'not_started'});
export function brokerReceipt(v:unknown,c:Obj,requestId:string,reserved:number):Obj {const r=exact(v,['schema','campaign_digest','request_id','route_digest','config_digest','reserved_model_requests','attempted','admitted','dispatched','denied','status','usage','cost']);if(r.schema!=='millforge-optimization-broker/v1'||r.campaign_digest!==hash(canonical(c))||r.request_id!==requestId||r.route_digest!==c.execution.broker.route_digest||r.config_digest!==c.execution.broker.config_digest||r.reserved_model_requests!==reserved)fail('broker receipt identity mismatch');for(const k of ['attempted','admitted','dispatched','denied'])if(!Number.isSafeInteger(r[k])||r[k]<0)fail('invalid broker count');if(r.dispatched>r.admitted||r.admitted>r.attempted||r.admitted>reserved||r.denied!==r.attempted-r.admitted)fail('broker count mismatch');member(r.status,['closed','uncertain']);for(const key of ['usage','cost'])if(r[key]!==null){if(!Array.isArray(r[key]))fail('usage list required');for(const e of r[key]){exact(e,['value','unit','source','source_receipt','route_digest']);if(e.value!==null&&(typeof e.value!=='number'||!Number.isFinite(e.value)||e.value<0))fail('invalid metric');sha(e.source_receipt);if(e.route_digest!==r.route_digest)fail('metric route mismatch');if(key==='usage'){member(e.unit,['input_tokens','output_tokens','cache_read_tokens','cache_write_tokens','reasoning_tokens']);if(e.source!=='reported')fail('usage source');}else{if(typeof e.unit!=='string'||!e.unit)fail('currency required');member(e.source,['reported','estimated']);}}}return r;}
class HttpBroker implements Broker {constructor(private endpoint:string,private deadline:number){const u=new URL(endpoint);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.search||u.hash)fail('invalid broker endpoint');}
 private async call(route:string,value?:Obj,deadline=this.deadline):Promise<Obj>{const bound=Math.min(this.deadline,deadline);if(bound<=performance.now())fail('broker deadline expired','TIMEOUT');const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),Math.min(2000,bound-performance.now()));try{const response=await fetch(this.endpoint.replace(/\/$/,'')+route,{method:value?'POST':'GET',redirect:'error',signal:controller.signal,...(value?{headers:{'content-type':'application/json'},body:canonical(value)}:{})});const chunks:Uint8Array[]=[];let size=0;if(response.body){const reader=response.body.getReader();while(true){const item=await reader.read();if(item.done)break;size+=item.value.length;if(size>65536){await reader.cancel();fail('broker response too large');}chunks.push(item.value);}}const result=objectResult(Buffer.concat(chunks).toString());if(response.status===409&&same(result,{code:'CLAIM_EXISTS'}))fail('broker claim already exists','CLAIM_EXISTS');if(!response.ok||route==='/v1/claims'&&response.status!==201)fail('broker request failed');return result;}finally{clearTimeout(timer);}}
 identity():Promise<Obj>{return this.call('/v1/identity');}admit(value:Obj):Promise<Obj>{return this.call('/v1/claims',value);}close(requestId:string,deadline?:number):Promise<Obj>{return this.call('/v1/claims/'+encodeURIComponent(requestId)+'/close',{},deadline);}}
