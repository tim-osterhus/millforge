import {createHash} from 'node:crypto';
import {bytes, currentRuntimeGuards, type Limits, type Obj, type UsageV3} from './contracts.js';
import {requestQuery} from './contracts-v7.js';

export type QueryStop = {problem:'CANCELLED';stop_origin:'operator'} |
  {problem:'TIMEOUT';stop_origin:'child_deadline'|'cell_deadline'|'work_deadline'};
export type ChildProblem = QueryStop['problem'] | 'CHILD_PAYLOAD' | 'CHILD_REQUEST_BOUNDS' |
  'ENCODED_LIMIT' | 'VISIBLE_LIMIT' | 'CHILD_TOOL_REPLY' | 'INVALID_CHILD_TERMINAL' |
  'NATIVE_INCOMPLETE' | 'REPLY_BOUNDS';
export interface ChildObservation {
  observations:Obj;
  usage:UsageV3|null;
  raw_finish_count:number;
  raw_finish_first:'stop'|'other'|null;
  raw_tool_delta:boolean;
  problem:ChildProblem|null;
  stop_origin:QueryStop['stop_origin']|null;
  text:string|null;
}
export type QueryReservation =
  {problem:'QUERY_USED'|'PROMPT_BOUNDS'|'REQUEST_RESERVE'|'OUTPUT_RESERVE'|'ENCODED_RESERVE'} |
  {problem:null;ordinal:number;visible:number;encoded:number};

export const digest = (value:string):string => createHash('sha256').update(value).digest('hex');

const responseCap=BigInt(currentRuntimeGuards.encoded_response_bytes);
const lesser=(a:bigint,b:bigint):bigint=>a<b?a:b;
const usageFields=['input_tokens','output_tokens','cache_read_tokens','cache_write_tokens','reasoning_tokens'] as const;

export class QueryLedger {
  private readonly started={root:0,child:0};
  private readonly http={root:0,child:0};
  private requests=0n;
  private encoded=0n;
  private visible=0n;
  private returned=0;
  private unsettled=0;
  private unknownUsage=false;
  private usageTotal:UsageV3|null=null;
  private delivered=0;
  private busy=false;
  private finalReserved=false;
  private finalStarted=false;

  constructor(private readonly limits:Limits){}
  get active():boolean{return this.busy;}
  get used():boolean{return this.started.child!==0;}
  get ordinal():number{return this.started.root+this.started.child+1;}
  get isFinalRoot():boolean{return this.finalReserved;}
  get rootBlocked():boolean{return this.used&&(!this.finalReserved||this.finalStarted);}

  reserve(prompt:string):QueryReservation {
    if(this.used)return {problem:'QUERY_USED'};
    if(!prompt.trim()||bytes(prompt)>requestQuery.prompt_max_bytes)return {problem:'PROMPT_BOUNDS'};
    if(this.limits.model_requests-this.ordinal+1<2)return {problem:'REQUEST_RESERVE'};
    const visible=BigInt(this.limits.output_bytes)-this.visible-BigInt(requestQuery.final_visible_reserve_bytes);
    if(visible<1n)return {problem:'OUTPUT_RESERVE'};
    const encoded=BigInt(this.limits.model_requests)*responseCap-this.encoded-responseCap;
    if(encoded<1n)return {problem:'ENCODED_RESERVE'};
    return {problem:null,ordinal:this.ordinal,visible:Number(lesser(visible,BigInt(requestQuery.reply_max_bytes))),
      encoded:Number(lesser(lesser(encoded,responseCap),BigInt(requestQuery.child_response_max_bytes)))};
  }

  start(role:'root'|'child', encodedCap=Number(responseCap), visibleCap?:number): QueryAttempt {
    const attempt=new QueryAttempt(this.ordinal,encodedCap,visibleCap??Number(BigInt(this.limits.output_bytes)-this.visible),
      size=>{this.http[role]++;this.requests+=BigInt(size);},
      size=>{this.encoded+=BigInt(size);},size=>{this.visible+=BigInt(size);});
    if(role==='root'&&this.finalReserved)this.finalStarted=true;
    this.started[role]++;this.busy=true;this.unsettled++;
    return attempt;
  }

  finish(attempt:QueryAttempt, authoritative:boolean, usage:UsageV3|null, sdkJoined:boolean):void {
    this.busy=false;
    if(sdkJoined&&attempt.readerState!=='uncertain')this.unsettled--;
    if(attempt.wire==='dispatched'&&attempt.sdkTerminal==='done'&&attempt.readerState==='joined'&&authoritative)this.returned++;
    if(usage===null)this.unknownUsage=true;
    if(!this.usageTotal)this.usageTotal=usage===null?null:{...usage};
    else if(usage!==null)for(const key of usageFields){
      const a=this.usageTotal[key],b=usage[key];
      if(a===null||b===null)this.usageTotal[key]=null;
      else if(Number.isSafeInteger(a+b))this.usageTotal[key]=a+b;
      else this.unknownUsage=true;
    }
  }

  confirmDelivery():void{this.delivered=1;}
  reserveFinalRoot():void{this.finalReserved=true;}
  closed():boolean{return this.unsettled===0;}
  inferenceReturned():boolean{return this.returned>0&&this.returned===this.http.root+this.http.child;}
  usage():UsageV3|null{return this.unknownUsage?null:this.usageTotal;}
  counts() {
    return {attempts:{started:{...this.started,total:this.started.root+this.started.child},http:{...this.http,total:this.http.root+this.http.child}},
      request_bytes:this.requests.toString(),response_bytes:this.encoded.toString(),visible_bytes:this.visible.toString(),
      child_delivered:this.delivered as 0|1};
  }
}

export class QueryAttempt {
  wire:'absent'|'uncertain'|'dispatched'='absent';
  sdkTerminal:'done'|'error'|null=null;
  readerState:'not_opened'|'joined'|'uncertain'='not_opened';
  visibleBytes=0;
  private requestBytes=0;
  private requestHash:string|null=null;
  private responseBytes=0;
  private reader?:ReadableStreamDefaultReader<Uint8Array>;
  private read?:Promise<ReadableStreamReadResult<Uint8Array>>;
  private cancel?:Promise<void>;
  private eof=false;

  constructor(readonly ordinal:number,private readonly encodedCap:number,private readonly visibleCap:number,
    private readonly chargeHttp:(size:number)=>void,private readonly chargeEncoded:(size:number)=>void,
    private readonly chargeVisible:(size:number)=>void){}

  get http():0|1{return this.wire==='absent'?0:1;}

  observeVisible(text:string):boolean {
    const size=bytes(text);
    this.visibleBytes+=size;this.chargeVisible(size);
    return this.visibleBytes<=this.visibleCap;
  }

  async fetch(fetcher:typeof fetch,input:RequestInfo|URL,init:RequestInit,body:string,overLimit:()=>never):Promise<Response> {
    this.requestBytes=bytes(body);this.requestHash=digest(body);
    this.chargeHttp(this.requestBytes);this.wire='uncertain';
    const response=await fetcher(input,{...init,redirect:'error'});
    this.wire='dispatched';
    if(!response.body)return response;
    const reader=this.reader=response.body.getReader();
    this.readerState='uncertain';
    return new Response(new ReadableStream<Uint8Array>({
      pull:async controller=>{
        try{
          const next=await this.readChunk(reader,overLimit);
          if(next.done)controller.close();
          else controller.enqueue(next.value);
        }catch(error){controller.error(error);}
      },
      cancel:()=>this.cancelReader(reader),
    },{highWaterMark:0}),{status:response.status,statusText:response.statusText,headers:response.headers});
  }

  private readChunk(reader:ReadableStreamDefaultReader<Uint8Array>,overLimit:()=>never):Promise<ReadableStreamReadResult<Uint8Array>> {
    const job=reader.read().then(next=>{
      if(next.done)this.eof=true;
      else{
        this.responseBytes+=next.value.byteLength;this.chargeEncoded(next.value.byteLength);
        if(this.responseBytes>this.encodedCap)overLimit();
      }
      return next;
    }).finally(()=>{delete this.read;});
    this.read=job;
    return job;
  }

  private cancelReader(reader:ReadableStreamDefaultReader<Uint8Array>):Promise<void>{
    return this.cancel??=reader.cancel().catch(()=>{});
  }

  async joinReader(drain:boolean,signal:AbortSignal,overLimit:()=>never):Promise<void>{
    const reader=this.reader;
    if(!reader)return;
    try{
      if(drain){
        if(this.read)await this.read;
        while(!this.eof&&!this.cancel&&!signal.aborted)await this.readChunk(reader,overLimit);
      }
    }finally{
      if(!this.eof)await this.cancelReader(reader);
      if(this.read)await this.read.catch(()=>{});
      await reader.closed.catch(()=>{});
      reader.releaseLock();
      this.readerState='joined';
    }
  }

  observations():Obj {
    return {http:this.http,wire:this.wire,request_bytes:String(this.requestBytes),request_sha256:this.requestHash,
      response_bytes:String(this.responseBytes),visible_bytes:String(this.visibleBytes),sdk_terminal:this.sdkTerminal,
      reader:this.readerState};
  }
}

/** Keep settling after abort within the owned worker's existing closure window. */
export async function joinAttempt(work:Promise<void>,signal:AbortSignal):Promise<boolean>{
  let timer:NodeJS.Timeout|undefined;
  let stopped:()=>void=()=>{};
  const bound=new Promise<boolean>(resolve=>{
    stopped=()=>{timer=setTimeout(()=>resolve(false),1000);};
    if(signal.aborted)stopped();
    else signal.addEventListener('abort',stopped,{once:true});
  });
  try{return await Promise.race([work.then(()=>true),bound]);}
  finally{if(timer)clearTimeout(timer);signal.removeEventListener('abort',stopped);}
}
