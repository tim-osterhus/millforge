import {afterEach,describe,it,expect,vi} from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {main,protocol} from '../src/cli.js';
import * as contracts from '../src/contracts.js';
import * as lifecycle from '../src/lifecycle.js';
import {prepareCampaign} from '../src/store.js';
import {makeHarness} from './fixtures/fake-process.mjs';

const roots:string[]=[];
afterEach(async()=>{
 vi.restoreAllMocks();
 for(const root of roots.splice(0))await fs.rm(root,{recursive:true,force:true});
});
describe('optional public command boundary',()=>{
 it('protocol is exact and side effect free',async()=>{let out='',err='';expect(await main(['protocol'],s=>out+=s,s=>err+=s)).toBe(0);expect(out).toBe(JSON.stringify(protocol)+'\n');expect(err).toBe('');});
 it.each([[],['protocol','extra'],['inspect'],['run','--campaign','x','--base-bin','a','--base-bin','b'],['prepare','--fake','true']].map(args=>({args})))('refuses malformed arguments %j',async({args})=>{let out='',err='';expect(await main(args,s=>out+=s,s=>err+=s)).toBe(2);expect(out).toBe('');expect(JSON.parse(err).code).toBe('INVALID_INPUT');});

 const effectfulCommands=['prepare','run','candidate','adopt'] as const;
 const mismatches=[
  {capturedVersion:'0.2.1',message:'campaign effects require Millforge 0.2.2'},
  {capturedVersion:'0.2.2',message:'installed Millforge package version or name differs from campaign'},
 ];
 const refusals=effectfulCommands.flatMap(command=>mismatches.map(mismatch=>({command,...mismatch})));
 it.each(refusals)('refuses $command with captured base $capturedVersion and an installed 0.2.1 base',async({command,capturedVersion,message})=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'mfopt-pair-'));
  roots.push(root);
  const f=await makeHarness(root,{...contracts,prepareCampaign},{installedVersion:'0.2.1'});
  const authored={...f.campaign,base:{...f.campaign.base,package_version:capturedVersion}};
  await fs.writeFile(f.author,contracts.canonical(authored)+'\n');
  const campaignDir=path.join(root,'captured'),destination=path.join(root,'destination');
  await fs.mkdir(campaignDir);
  await contracts.write(path.join(campaignDir,'campaign.json'),authored);
  const broker=vi.fn(f.deps.broker);
  vi.spyOn(lifecycle,'productionDependencies').mockReturnValue({...f.deps,scope:'test',broker});
  const inputs={prepare:['--output',destination],run:['--approval',path.join(root,'approval')],
   candidate:['--proposal',path.join(root,'proposal'),'--output',destination],
   adopt:['--report',path.join(root,'report'),'--approval',path.join(root,'approval'),'--destination',destination]};
  let out='',err='';
  const campaign=command==='prepare'?f.author:campaignDir;
  expect(await main([command,'--campaign',campaign,'--base-bin',f.baseBin,...inputs[command]],s=>out+=s,s=>err+=s)).toBe(2);
  expect(out).toBe('');
  expect(JSON.parse(err)).toMatchObject({code:'UNSUPPORTED_VERSION',message});
  expect(f.calls).toHaveLength(0);
  expect(broker).not.toHaveBeenCalled();
  expect(await fs.readdir(campaignDir)).toEqual(['campaign.json']);
  await expect(fs.lstat(destination)).rejects.toMatchObject({code:'ENOENT'});
 });
});
