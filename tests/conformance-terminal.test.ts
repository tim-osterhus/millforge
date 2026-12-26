import {describe,expect,it} from 'vitest';
import {spawn,spawnSync} from 'node:child_process';
import * as fs from 'node:fs/promises';
import {existsSync} from 'node:fs';
import * as path from 'node:path';
import {tmpdir} from 'node:os';

const checker=path.resolve('conformance/pi-runtime.mjs');
const running=(pid:number):boolean=>{const state=spawnSync('/bin/sh',['-c',`ps -o stat= -p ${pid}`],{encoding:'utf8'}).stdout.trim();return state!==''&&!state.startsWith('Z');};

/** Run only the terminal check, against an installation whose CLI is the stub. */
async function check(root:string,behavior:string,interrupt=false){
  const base=path.join(root,'node_modules/@millrace-ai/millforge/dist/node/src');
  const pi=path.join(root,'node_modules/@earendil-works/pi-coding-agent');
  await fs.mkdir(base,{recursive:true});await fs.mkdir(pi,{recursive:true});
  await fs.writeFile(path.join(pi,'package.json'),'{"version":"0.0.0"}');
  await fs.writeFile(path.join(root,'node_modules/@millrace-ai/millforge/package.json'),'{"type":"module"}');
  await fs.copyFile('tests/fixtures/conformance/stub-cli.mjs',path.join(base,'cli.js'));
  await fs.writeFile(path.join(base,'behavior.txt'),behavior);
  const source=await fs.readFile(checker,'utf8'),only=source.replace("await exercise(options.project, Object.keys(checks))","await exercise(options.project, ['tui.session'])")
    // The stub covers one profile. The installed check covers every route.
    .replace("for (const api of ['openai-completions', 'anthropic-messages']) for (const source of ['operator', 'catalog'])","for (const api of ['openai-completions']) for (const source of ['operator'])");
  expect(only.length).toBeLessThan(source.length);
  await fs.writeFile(path.join(root,'checker.mjs'),only);
  const child=spawn(process.execPath,[path.join(root,'checker.mjs'),'exercise','--project',root],{stdio:['ignore','pipe','ignore'],env:{...process.env,TMPDIR:path.join(root,'temp')}});
  let stdout='';child.stdout.on('data',data=>stdout+=String(data));
  if(interrupt)void (async()=>{while(!existsSync(path.join(base,'pids.json')))await new Promise(resolve=>setTimeout(resolve,50));await new Promise(resolve=>setTimeout(resolve,300));child.kill('SIGINT');})();
  const code=await new Promise<number|null>(resolve=>child.once('close',resolve));
  const [result]=JSON.parse(stdout||'[]') as {id:string;status:string;detail:string}[];
  const pids=JSON.parse(await fs.readFile(path.join(base,'pids.json'),'utf8')) as number[];
  return {code,result,pids,approval:existsSync(path.join(root,'millforge-runtime'))};
}

describe.skipIf(!existsSync('/usr/bin/script'))('conformance checker terminal cleanup',()=>{
  it.concurrent.each<{behavior:string;interrupt?:boolean;status:string|undefined;code:number;detail:string}>([
    {behavior:'normal',status:'passed',code:0,detail:''},
    {behavior:'stuck',status:'failed',code:1,detail:'timed out waiting for the TUI to start'},
    ...['a group member','a job','a detached child'].map(left=>({behavior:'leaves '+left,status:'failed',code:1,detail:'timed out waiting for every process of the TUI to exit'})),
    {behavior:'stuck',interrupt:true,status:undefined,code:2,detail:''},
  ])('ends every process: $behavior, interrupt $interrupt, status $status',async({behavior,interrupt,status,code,detail})=>{
    const root=await fs.mkdtemp(path.join(tmpdir(),'millforge-terminal-'));
    const bystander=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});
    const temp=path.join(root,'temp');await fs.mkdir(temp);
    try{
      const seen=await check(root,behavior,interrupt);
      const survivors=seen.pids.filter(running);for(const pid of survivors)process.kill(pid,'SIGKILL');
      expect(survivors).toEqual([]);
      expect(seen.result?.status).toBe(status);
      expect(seen.result?.detail??'').toContain(detail);
      expect(await fs.readdir(temp)).toEqual([]);
      expect(seen.code).toBe(code);
      expect(seen.approval).toBe(false);
      expect(running(bystander.pid!)).toBe(true);
    }finally{bystander.kill('SIGKILL');await fs.rm(root,{recursive:true,force:true});}
  },40000);
});
