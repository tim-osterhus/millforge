/** Synthetic installed-layout checks. The release proof measures isolation in the admitted guest. */
import {afterEach,describe,expect,it,vi} from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import {homedir,tmpdir} from 'node:os';
import {main} from '../src/cli.js';
import * as contracts from '../src/contracts.js';
import * as lifecycle from '../src/lifecycle.js';
import {deploymentPaths} from '../src/protected-deployment.js';
import {inspectCapturedCampaign,prepareCampaign,verifyCodemodeAssessmentScope} from '../src/store.js';
import {makeHarness} from './fixtures/fake-process.mjs';

// Use the historical protocol identity only to exercise the retained verifier past its entry gate.
const identity=vi.hoisted(()=>({historical:undefined as string|undefined}));
vi.mock('../src/versions.js',async importOriginal=>{
 const original=await importOriginal<typeof import('../src/versions.js')>();
 return {...original,protocol:{...original.protocol,get version(){return identity.historical??original.protocol.version;}}};
});

const {canonical,hash,json,read,tree,write}=contracts;
const roots:string[]=[];
afterEach(async()=>{
 identity.historical=undefined;
 vi.restoreAllMocks();
 for(const root of roots.splice(0))await fs.rm(root,{recursive:true,force:true});
});

async function setup(parent=tmpdir()){
 const root=await fs.mkdtemp(path.join(parent,'mfopt-protected-test-'));
 roots.push(root);
 const f=await makeHarness(root,{...contracts,prepareCampaign},{
  codemode:true,validation:true,nativeTools:['read','write'],noEditableAssets:true,envAuth:true,equalOutcome:true,
  qualificationPatch:{scope:'deployed'}
 });
 const paths=deploymentPaths(path.join(root,'optimizer/node_modules/@millrace-ai/millforge-optimization/dist/src/cli.js'))!;
 await write(paths.entry,'// fixture entry identity\n');
 const baseline=path.join(f.campaign.baseline.profile_path,'profile.json');
 await fs.writeFile(baseline,canonical({...await json(baseline),assets:[]})+'\n');
 f.campaign.baseline.profile_digest=(await f.load(path.dirname(baseline))).digest;
 f.campaign.mutable_fields=[];
 f.campaign.budget={max_model_requests:3,max_tool_calls:5,max_work_items:1,elapsed_seconds:90,
  executor_seconds:30,proposal_seconds:null,evaluation_seconds:10};
 await fs.writeFile(f.author,canonical(f.campaign)+'\n');
 const loaded=await f.prepare('campaign');
 const authority={...await json(path.join(loaded.dir,'approval-template.json')),expires_at:new Date(Date.now()+3600000).toISOString()};
 await write(paths.authority,authority);
 const broker=vi.fn(f.deps.broker);
 vi.spyOn(lifecycle,'productionDependencies').mockReturnValue({...f.deps,scope:'deployed',codemodeDeployment:paths,broker});
 f.calls.length=0;
 return {f,paths,loaded,broker};
}

describe('protected Codemode compatibility gate',()=>{
 it.each(['prepare','candidate','adopt'] as const)('refuses %s outside the permitted protected baseline before effects',async command=>{
  const {f,paths,loaded,broker}=await setup();
  const dest=path.join(f.root,'destination'),before=(await tree(loaded.dir)).digest;
  const input=command==='prepare'?f.author:loaded.dir;
  const options={
   prepare:['--output',dest],
   candidate:['--proposal',path.join(f.root,'proposal'),'--output',dest],
   adopt:['--report',path.join(f.root,'report'),'--approval',paths.authority,'--destination',dest],
  };
  let out='',err='';
  const exit=await main([command,'--campaign',input,'--base-bin',f.baseBin,...options[command as keyof typeof options]],s=>out+=s,s=>err+=s);
  expect(exit).toBe(2);
  expect(out).toBe('');
  expect(JSON.parse(err)).toEqual(command==='prepare'
   ?{code:'UNSUPPORTED_VERSION',message:'deployed Codemode optimization is not admitted for this pair'}
   :{code:'INVALID_INPUT',message:'protected Codemode admits only baseline validation and readback'});
  expect(f.calls).toHaveLength(0);
  expect(broker).not.toHaveBeenCalled();
  expect(f.claims.size).toBe(0);
  expect((await tree(loaded.dir)).digest).toBe(before);
  await expect(fs.lstat(dest)).rejects.toMatchObject({code:'ENOENT'});
 });

 it('admits bounded current effects and keeps historical readback available',async()=>{
  const {loaded}=await setup();
  expect(()=>contracts.requireEffectfulCampaign(loaded.c,'deployed',true)).not.toThrow();
  for(const package_version of ['0.2.1','0.2.2']){
   const historic={...loaded.c,base:{...loaded.c.base,package_version}};
   expect(()=>contracts.requireOptimizerScope(historic,'deployed',true)).not.toThrow();
   expect(()=>contracts.requireEffectfulCampaign(historic,'deployed',true)).toThrow('not admitted for this pair');
  }
  expect(()=>contracts.requireEffectfulCampaign({...loaded.c,allowed_tools:['read']},'deployed',true)).toThrow('bounded baseline shape');
  identity.historical='0.1.1';
  expect(()=>contracts.requireEffectfulCampaign(loaded.c,'deployed',true)).toThrow('not admitted for this pair');
 });
});

async function command(args:string[]){
 let stdout='',stderr='';
 const exit=await main(args,s=>stdout+=s,s=>stderr+=s);
 return {exit,value:JSON.parse(stdout||stderr)};
}

describe.skipIf(process.platform!=='linux'||process.getuid?.()===0)('current protected Codemode baseline',()=>{
 it('prepares, runs one baseline, then inspects and assesses the retained proof without dispatch',async()=>{
  const {f,paths,loaded,broker}=await setup(await fs.realpath(homedir()));
  await fs.rename(loaded.dir,path.join(f.root,'setup-campaign'));
  const base=['--base-bin',f.baseBin],captured=['--campaign',paths.campaign,...base];
  expect(await command(['prepare','--campaign',f.author,'--output',paths.campaign,...base]))
   .toMatchObject({exit:0,value:{campaign_digest:loaded.digest,path:paths.campaign}});
  expect(broker).not.toHaveBeenCalled();
  const baseline=['run',...captured,'--approval',paths.authority];
  expect(await command(baseline)).toMatchObject({exit:0});
  expect(f.claims.size).toBe(1);
  f.calls.length=0;
  broker.mockClear();
  expect(await command(baseline)).toMatchObject({exit:2,value:{message:'campaign already started'}});
  expect(f.calls).toHaveLength(0);
  await fs.unlink(paths.authority);
  await fs.unlink(loaded.c.execution.qualification.path);
  expect(await command(['inspect',...captured])).toMatchObject({exit:0,value:{status:'completed',protection_scope:'deployed'}});
  expect(await command(['assess',...captured,'--evidence',path.join(paths.campaign,'evidence.json'),
   '--output',path.join(f.root,'assessment')])).toMatchObject({exit:0,value:{recommendation:'baseline',protection_scope:'deployed'}});
  expect(f.calls.every((call:contracts.Obj)=>call.args[0]===f.baseBin)).toBe(true);
  expect(broker).not.toHaveBeenCalled();
  expect(f.claims.size).toBe(1);
 });

 it.each(['authority','qualification','installation','historical'] as const)('refuses %s before base calls, reservations or output',async reason=>{
  const {f,paths,loaded,broker}=await setup(await fs.realpath(homedir()));
  const base=['--base-bin',f.baseBin];
  if(reason==='authority'){
   const copied=path.join(f.root,'copied-authority.json');
   await fs.copyFile(paths.authority,copied);
   expect(await command(['run','--campaign',paths.campaign,'--approval',copied,...base]))
    .toMatchObject({exit:2,value:{message:'approval is outside the protected authority path'}});
   await expect(fs.lstat(path.join(paths.campaign,'run.json'))).rejects.toMatchObject({code:'ENOENT'});
  }else{
   await fs.rename(loaded.dir,path.join(f.root,'setup-campaign'));
   if(reason==='qualification')await fs.appendFile(f.campaign.execution.qualification.path,' ');
   if(reason==='installation')await fs.chmod(paths.entry,0o660);
   if(reason==='historical'){
    f.campaign.base.package_version='0.2.1';
    await fs.writeFile(f.author,canonical(f.campaign)+'\n');
   }
   expect(await command(['prepare','--campaign',f.author,'--output',paths.campaign,...base]))
    .toMatchObject({exit:2,value:{message:{qualification:'qualification changed',installation:'unprotected deployment path',
      historical:'deployed Codemode optimization is not admitted for this pair'}[reason]}});
   await expect(fs.lstat(paths.campaign)).rejects.toMatchObject({code:'ENOENT'});
  }
  expect(f.calls).toHaveLength(0);
  expect(broker).not.toHaveBeenCalled();
  expect(f.claims.size).toBe(0);
 });
});

const historicalPairs=[['0.2.1','0.1.1'],['0.2.2','0.1.2']] as const;
async function historicalReadback([baseVersion,optimizerVersion]:readonly [string,string]=historicalPairs[0]){
 const {f,paths,loaded,broker}=await setup(await fs.realpath(homedir()));
 const dir=loaded.dir;
 const manifest=path.join(f.campaign.base.prefix_path,'node_modules/@millrace-ai/millforge/package.json');
 await fs.writeFile(manifest,canonical({name:'@millrace-ai/millforge',version:baseVersion})+'\n');
 const base={...loaded.c.base,package_version:baseVersion,tree_sha256:(await tree(loaded.c.base.prefix_path,Number.MAX_SAFE_INTEGER,true)).digest};
 const q={...await json(loaded.c.execution.qualification.path),base};
 const qualification=Buffer.from(canonical(q)+'\n');
 const c:contracts.Obj={...loaded.c,base,execution:{...loaded.c.execution,qualification:{...loaded.c.execution.qualification,sha256:hash(qualification)}}};
 const map=contracts.workMap(c,loaded.baseline.profile,null);
 const receipt=(name:string)=>path.join(dir,'receipts',name+'.json');
 const started='2026-11-24T00:00:00.000Z',expires='2026-11-24T01:00:00.000Z';
 const authority={...await json(paths.authority),campaign_digest:map.campaign_digest,expires_at:expires};
 const authorityBytes=Buffer.from(canonical(authority)+'\n');
 await fs.writeFile(path.join(dir,'campaign.json'),canonical(c)+'\n');
 await fs.writeFile(path.join(dir,'work-map.json'),canonical(map)+'\n');
 await write(receipt('authority'),authorityBytes);
 await write(receipt('qualification'),qualification);
 await write(path.join(dir,'run.json'),{
  schema:'millforge-optimization-run/v1',campaign_id:c.campaign_id,campaign_digest:map.campaign_digest,
  execution_root:dir,authority_sha256:hash(authorityBytes),started_at:started,elapsed_seconds:c.budget.elapsed_seconds,
  optimizer:{path:paths.entry,sha256:hash(await read(paths.entry)),protocol:'millforge-optimization/v1',
   package:'@millrace-ai/millforge-optimization',version:optimizerVersion},
 });
 const slot=map.slots[0];
 if(!slot)throw new Error('missing fixture baseline');
 const claimSha=hash('saved baseline claim');
 const closure={schema:'millforge-optimization-closure/v1',scope:'deployed',campaign_id:c.campaign_id,
  work_id:slot.work_id,request_id:slot.request_id,claim_sha256:claimSha};
 const closureBytes=Buffer.from(canonical(closure)+'\n');
 await write(receipt('baseline-closure'),closureBytes);
 const evidence=path.join(dir,'evidence.json');
 await write(evidence,{
  schema:'millforge-optimization-evidence/v1',protection_scope:'deployed',campaign_id:c.campaign_id,
  bindings:null,reuse_evidence:[],ordinary_execution:null,
  claims:{baseline:{run_dir:'runs/baseline',closure_receipt_sha256:hash(closureBytes),claim_sha256:claimSha}},
  runs:{baseline:{run_dir:'runs/baseline'},general:null,domain:null,composed:null},
  evaluations:{baseline:null,general:null,domain:null,composed:null},
 });
 await fs.unlink(paths.authority);
 await fs.unlink(loaded.c.execution.qualification.path);
 vi.spyOn(Date,'now').mockReturnValue(Date.parse(expires)+1);
 return {f,paths,dir,c,receipt,evidence,broker,deps:{...f.deps,scope:'deployed' as const,codemodeDeployment:paths,broker}};
}

describe.skipIf(process.platform!=='linux'||process.getuid?.()===0)('historical protected Codemode readback',()=>{
 it.each(historicalPairs)('rejects the original identity of pair %s / %s with the current protocol and verifies it with the historical protocol fixture',async(baseVersion,optimizerVersion)=>{
  const {f,paths,dir,c,evidence,broker,deps}=await historicalReadback([baseVersion,optimizerVersion]);
  await expect(verifyCodemodeAssessmentScope(dir,c,evidence,paths)).rejects.toThrow('retained optimizer identity mismatch');
  await expect(inspectCapturedCampaign(dir,f.baseBin,deps)).rejects.toThrow('retained optimizer identity mismatch');
  expect(f.calls).toHaveLength(0);
  identity.historical=optimizerVersion;
  const before=(await tree(dir)).digest;
  await expect(verifyCodemodeAssessmentScope(dir,c,evidence,paths)).resolves.toBe(true);
  await expect(inspectCapturedCampaign(dir,f.baseBin,deps)).resolves.toMatchObject({status:'uncertain'});
  expect((await tree(dir)).digest).toBe(before);
  expect(f.calls.length).toBeGreaterThan(0);
  expect(f.calls.every((spec:contracts.Obj)=>spec.args[0]===f.baseBin)).toBe(true);
  expect(broker).not.toHaveBeenCalled();
 });

 it.each([
  ['entry','retained optimizer identity mismatch'],['authority','captured authority changed'],
  ['qualification','qualification changed'],['evidence','qualification scope mismatch'],
  ['closure','deployed receipt hash mismatch'],['other-root','unregistered Codemode campaign root'],
  ['other-evidence','assessment requires fixed retained evidence'],
 ] as const)('refuses changed historical %s before base or broker calls',async(change,message)=>{
  const {f,paths,dir,c,receipt,evidence,broker,deps}=await historicalReadback();
  identity.historical='0.1.1';
  let root=dir,selected=evidence;
  if(change==='entry')await fs.appendFile(paths.entry,' ');
  if(change==='authority')await fs.appendFile(receipt('authority'),' ');
  if(change==='qualification')await fs.appendFile(receipt('qualification'),' ');
  if(change==='evidence')await fs.writeFile(evidence,canonical({...await json(evidence),protection_scope:'test'})+'\n');
  if(change==='closure')await fs.appendFile(receipt('baseline-closure'),' ');
  if(change==='other-root'){
   root=path.join(f.root,'other-campaign');
   await fs.rename(dir,root);
   selected=path.join(root,'evidence.json');
  }
  if(change==='other-evidence'){
   selected=path.join(f.root,'other-evidence.json');
   await fs.copyFile(evidence,selected);
  }
  if(change!=='other-evidence')await expect(inspectCapturedCampaign(root,f.baseBin,deps)).rejects.toThrow(message);
  await expect(verifyCodemodeAssessmentScope(root,c,selected,paths)).rejects.toThrow(message);
  expect(f.calls).toHaveLength(0);
  expect(broker).not.toHaveBeenCalled();
  expect(f.claims.size).toBe(0);
 });
});
