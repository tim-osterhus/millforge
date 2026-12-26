/** Pure launch boundary. Pi is loaded only inside the owned child after preadmission. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {fork,type ChildProcess} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {type Closure,type Obj,type Request,type Result,MillforgeError,codes,runtimeCodes,choice,parseJson,refuse,tightenLimits,validateRequest} from './contracts.js';
import {loadProfile,regularFile,resolveProfile,hash,publicError,type SelectionEnv} from './profile.js';
import {artifactManifest,publishResult,requiredArtifacts} from './artifacts.js';
import {authHome,ownedEnvironment} from './auth.js';
import {queryBridgeProtocol} from './contracts-v7.js';
import {contextBridgeProtocol} from './contracts-v6.js';
import {portableProfile} from './contracts-v9.js';
import {loadPythonAdmission} from './python-r1-host.js';
import {type AdmittedMcp,admitMcp} from './mcp-binding.js';
import {OwnedReviews} from './reviews.js';
import {requestMemory} from './memory.js';
import {admitRuntime,runtimeNeed,type RuntimeAdmission} from './runtime-admission.js';
import {groupExists,signalGroup} from './process-group.js';
export interface ExternalTool extends Obj {name:string;path:string;sha256:string;size:number;stat:Obj}
export interface RunOptions {profile?:string;request:string;outputDir:string;env:NodeJS.ProcessEnv;signal?:AbortSignal;authHome?:string;mcpBinding?:string}
export interface WorkerInput {dir:string;profileDir:string;request:Request;credential?:string;authHome?:string;tools:ExternalTool[];deadlineNs:string;startedAt:string;runtime:RuntimeAdmission;mcp?:AdmittedMcp;python?:{manifest:string;sha256:string;scratch:string}}
export interface WorkerReply {draft:Result;spills:string[]}
export async function executableIdentity(name:string,searchPath:string):Promise<ExternalTool>{
  for(const location of searchPath.split(path.delimiter).filter(Boolean)){
    const file=path.resolve(location,name);try{await fs.access(file,fs.constants.X_OK);const real=await fs.realpath(file),st=await fs.stat(real);if(!st.isFile())continue;const data=await regularFile(real,32*1024*1024);return {name,path:real,sha256:hash(data),size:data.length,stat:{dev:st.dev,ino:st.ino,mode:st.mode,mtime_ms:st.mtimeMs}};}catch{/* Continue explicit PATH only. */}
  }return refuse(`required executable ${name} is unavailable`,'UNSUPPORTED_CAPABILITY');
}
export async function verifyExecutables(tools:ExternalTool[],searchPath?:string):Promise<void>{
  for(const expected of tools){try{const st=await fs.stat(expected.path),data=await regularFile(expected.path,32*1024*1024);const current:ExternalTool={name:expected.name,path:expected.path,sha256:hash(data),size:data.length,stat:{dev:st.dev,ino:st.ino,mode:st.mode,mtime_ms:st.mtimeMs}};if(JSON.stringify(current)!==JSON.stringify(expected)||searchPath!==undefined&&JSON.stringify(await executableIdentity(expected.name,searchPath))!==JSON.stringify(expected))refuse('captured executable identity changed','UNSUPPORTED_CAPABILITY');}catch{refuse('captured executable is unavailable or changed','UNSUPPORTED_CAPABILITY');}}
}
function scratchResidue(scratch:string,reason:string):never{
  return refuse(`Python IPC scratch retained at /tmp/${path.basename(scratch)} (${reason})`,'CLOSURE_UNCERTAIN');
}
async function removePythonScratch(scratch:string):Promise<void>{
  try{await fs.rm(scratch,{recursive:true,force:true});}catch{scratchResidue(scratch,'removal failed after process closure');}
}
async function waitForGroupAbsence(pid:number,deadline:number):Promise<boolean>{
  while(groupExists(pid)){
    const remaining=deadline-performance.now();
    if(remaining<=0)return false;
    await delay(Math.min(20,remaining));
  }
  return true;
}
/** End the groups that are still there after half a second. Resolves to whether all are gone. */
async function endGroups(pids:readonly number[]):Promise<boolean>{
  return (await Promise.all(pids.map(async pid=>{
    if(await waitForGroupAbsence(pid,performance.now()+500))return true;
    signalGroup(pid,'SIGKILL');return waitForGroupAbsence(pid,performance.now()+500);
  }))).every(Boolean);
}
/** One invocation, one worker, one monotonic deadline; no resumable execution state. */
export async function runInvocation(options:RunOptions):Promise<Result>{
  if(options.signal?.aborted)refuse('invocation cancelled','CANCELLED');
  const started=performance.now(),startedNs=process.hrtime.bigint(),startedAt=new Date().toISOString();
  const profileDir=await resolveProfile(options.profile,options.env as SelectionEnv),loaded=await loadProfile(profileDir);
  const request=validateRequest(parseJson(await regularFile(options.request,32*1024*1024)),loaded.profile,loaded.digest),limits=tightenLimits(loaded.profile,request.limits);
  requestMemory(request,loaded.profile);
  if(request.workspace!==null&&!((await fs.stat(request.workspace)).isDirectory()))refuse('workspace must be a directory');
  // Nothing is created, and no credential is read, until the installed SDK is admitted.
  const runtime=await admitRuntime(runtimeNeed(loaded.profile),options.env);
  const pythonProtocol=loaded.profile.schema==='millforge-profile/v6'?queryBridgeProtocol:
    loaded.profile.schema==='millforge-profile/v5'?contextBridgeProtocol:
    loaded.profile.schema==='millforge-profile/v4'?'inline/v1':undefined;
  const pythonAdmission=pythonProtocol
    ? await loadPythonAdmission(options.env.MILLFORGE_PYTHON_R1_MANIFEST,pythonProtocol)
    : undefined;
  const mcp=await admitMcp(loaded.profile.schema==='millforge-profile/v8'?loaded.profile.mcp:undefined,options.mcpBinding,options.env);
  const tools:ExternalTool[]=[];const native=loaded.profile.schema==='millforge-profile/v8'?portableProfile(loaded.profile).tools:loaded.profile.tools;for(const name of [...new Set(native.filter(n=>n==='find'||n==='grep').map(n=>n==='find'?'fd':'rg'))].sort())tools.push(await executableIdentity(name,options.env.PATH??''));
  const credentialName=loaded.profile.schema==='millforge-profile/v1'?loaded.profile.model.credential_env:loaded.profile.model.auth.kind==='env'?loaded.profile.model.auth.name:null,credential=loaded.profile.schema==='millforge-profile/v1'&&credentialName!==null?options.env[credentialName]:undefined;if(loaded.profile.schema==='millforge-profile/v1'&&credentialName!==null&&!credential)refuse('selected credential is unavailable','AUTH_UNAVAILABLE');
  const selectedAuthHome=loaded.profile.schema!=='millforge-profile/v1'&&loaded.profile.model.auth.kind==='oauth'?authHome(options.authHome,options.env):undefined;
  // Worker loads the original once more and must match the admitted request digest before creating effects.
  const dir=path.resolve(options.outputDir);try{await fs.lstat(dir);return refuse('output directory must be new');}catch(error){if(error instanceof MillforgeError)throw error;if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const python=pythonAdmission?{manifest:pythonAdmission.manifest,sha256:pythonAdmission.capture.admission_sha256,scratch:await fs.mkdtemp('/tmp/mfpy-')}:undefined;
  const env:NodeJS.ProcessEnv={...ownedEnvironment(dir,options.env),MILLFORGE_WORKER:'1',...(loaded.profile.schema==='millforge-profile/v3'?{PI_CODEMODE_MAX_WORKERS:'1'}:{})};
  let child:ChildProcess;
  try{child=fork(new URL('./pi-host.js',import.meta.url),[],{env,detached:true,stdio:['ignore','ignore','ignore','ipc'],serialization:'json',execArgv:[]});}
  catch(error){if(python)await removePythonScratch(python.scratch);throw error;}
  const hardDeadline=started+limits.elapsed_seconds*1000;
  let cleanupDeadline=hardDeadline;
  const servers=new Set<number>();let exited=false,reviewLeft=false;
  const reviews=loaded.profile.schema==='millforge-profile/v8'&&loaded.profile.reviewer?new OwnedReviews({dir,profile:loaded.profile,limits,request,run:own=>runInvocation({...own,env:options.env})}):undefined;
  let reply:WorkerReply|undefined,failure:MillforgeError|undefined,requested=false,termTimer:NodeJS.Timeout|undefined,killTimer:NodeJS.Timeout|undefined;
  // The worker cannot close before a cancelled review has ended, so its last signal comes at least two seconds after that.
  const kill=():void=>{
    if(exited)return;
    const wait=reviews?reviews.endedAt+2000-performance.now():0;
    if(reviews?.running)void reviews.settled().then(kill);else if(wait>0)killTimer=setTimeout(kill,wait);else signalGroup(child.pid,'SIGKILL');
  };
  // A signal after the worker has exited only marks the run as cancelled.
  const stop=():void=>{if(requested)return;requested=true;if(exited)return;cleanupDeadline=Math.min(cleanupDeadline,performance.now()+5000);if(child.connected)child.send({cancel:true},()=>{});reviews?.stop();termTimer=setTimeout(()=>signalGroup(child.pid,'SIGTERM'),1500);killTimer=setTimeout(kill,3500);};
  const release=():void=>{process.off('SIGINT',signalStop);process.off('SIGTERM',signalStop);options.signal?.removeEventListener('abort',signalStop);};
  const signalStop=():void=>stop();process.on('SIGINT',signalStop);process.on('SIGTERM',signalStop);options.signal?.addEventListener('abort',signalStop,{once:true});if(options.signal?.aborted)stop();
  const outer=setTimeout(()=>{failure=new MillforgeError('TIMEOUT','outer invocation deadline expired');signalGroup(child.pid,'SIGKILL');},Math.max(1,hardDeadline-performance.now()));
  try{
    await new Promise<void>((resolve,reject)=>{
      child.on('message',(message:unknown)=>{const m=message as {ready?:boolean;started?:number;gone?:number;credentialRequest?:boolean;review?:{number:number;task:string};cancelReview?:boolean;reply?:WorkerReply;error?:{code:string;message?:string}};if(m.ready){const input:WorkerInput={dir,profileDir,request,tools,deadlineNs:(startedNs+BigInt((limits.elapsed_seconds-5)*1e9)).toString(),startedAt,runtime,...(credential===undefined?{}:{credential}),...(selectedAuthHome?{authHome:selectedAuthHome}:{}),...(python?{python}:{}),...(mcp?{mcp}:{})};child.send(input);}else if(m.credentialRequest){const selected=requested||credentialName===null?undefined:options.env[credentialName];child.send({credentialReply:true,...(selected===undefined?{}:{credential:selected})});}else if(m.review)void reviews?.start(m.review.number,m.review.task).then(value=>{if(child.connected)child.send({reviewReply:value},()=>{});},()=>signalGroup(child.pid,'SIGKILL'));else if(m.cancelReview)reviews?.cancel();else if(m.started)servers.add(m.started);else if(m.gone)servers.delete(m.gone);else if(m.reply){reply=m.reply;reviewLeft=!!reviews?.running;}else if(m.error){const code=choice(m.error.code,[...codes,...runtimeCodes]);failure=new MillforgeError(code,(runtimeCodes as readonly string[]).includes(code)&&m.error.message?m.error.message:'worker refused before capture');}});
      child.once('error',reject);child.once('exit',(code)=>{if(code!==0&&!failure)failure=new MillforgeError('CLOSURE_UNCERTAIN','worker exited without normal closure');resolve();});
    });
  }catch(error){
    release();
    if(python){
      if(child.pid!==undefined)scratchResidue(python.scratch,'worker exit was not observed');
      await removePythonScratch(python.scratch);
    }
    throw error;
  }finally{exited=true;clearTimeout(outer);if(termTimer)clearTimeout(termTimer);if(killTimer)clearTimeout(killTimer);await reviews?.close();}
  let groupLeft=false;
  try{
    const pid=child.pid;
    // Pi's find tool does not wait for a search that it stopped, so the search can outlive the worker for a moment.
    // Only a run that ended early gets this time. What is still there afterwards is killed and reported.
    if(pid!==undefined&&!python&&reply&&reply.draft.status!=='completed')await waitForGroupAbsence(pid,performance.now()+500);
    groupLeft=pid!==undefined&&groupExists(pid);
    if(groupLeft){
      signalGroup(child.pid,'SIGKILL');failure=new MillforgeError('CLOSURE_UNCERTAIN','worker left owned processes');
      if(python&&pid!==undefined){
        if(!(await waitForGroupAbsence(pid,Math.min(cleanupDeadline,performance.now()+250)))){
          scratchResidue(python.scratch,'owned worker group is still present after force stop');
        }
        if(performance.now()>=cleanupDeadline)scratchResidue(python.scratch,'cleanup deadline reached after force stop');
      }
    }
  }catch(error){
    release();
    if(python&&!(error instanceof MillforgeError))scratchResidue(python.scratch,'owned worker group closure could not be verified');
    throw error;
  }
  try{
    if(python)await removePythonScratch(python.scratch);
    // A worker that replied has closed its MCP server and reported how that went. A lost worker could not.
    if(!reply&&!await endGroups([...servers]))failure=new MillforgeError('CLOSURE_UNCERTAIN','an MCP server process is still running');
  }finally{release();}
  // These runs have no complete account of a review. What it left is kept as it is.
  if(reviews&&(reviews.unrecorded||reviews.uncertain&&!reply))failure=new MillforgeError('CLOSURE_UNCERTAIN','a review may still be running');
  else if(reviewLeft)failure=new MillforgeError('CLOSURE_UNCERTAIN','a review was still running when its parent ended');
  if(!reply)throw failure??new MillforgeError(requested?'CANCELLED':'IO_ERROR','worker did not publish a closed candidate');
  if(failure||groupLeft)throw failure;if(requested&&reply.draft.status==='completed')throw new MillforgeError('CANCELLED','cancelled before publication cutoff');
  const draft=reply.draft;const closure:Closure={...draft.closure,worker:'closed'};draft.closure=closure;
  // All writers/processes are gone before final publication. Never adopt arbitrary paths from a scan.
  await fs.rm(path.join(dir,'pi'),{recursive:true,force:true});
  if(reply.spills.length===0)await fs.rmdir(path.join(dir,'tmp'));
  if(reviews&&!reviews.artifacts.length)await fs.rm(path.join(dir,'reviews'),{recursive:true,force:true});
  draft.artifacts=await artifactManifest(dir,[...requiredArtifacts(loaded),...reply.spills,...reviews?.artifacts??[]]);
  draft.timing.ended_at=new Date().toISOString();draft.timing.elapsed_ms=performance.now()-started;
  return publishResult(dir,draft);
}
