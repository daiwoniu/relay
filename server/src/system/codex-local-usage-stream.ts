import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import type { CodexLocalUsageEvent } from './codex-local-usage.js';
import { readTokenConsumption, type TokenConsumption } from '../engine/token-consumption.js';

export interface CodexHistoricalRequest {
  threadId: string;
  observedAt: number;
  usage: Extract<TokenConsumption, { source: 'codex_request' }>;
  model: string | null;
  effort: string | null;
}

function fail():never{throw new Error('USAGE_SCAN_CAPACITY_OR_SCOPE');}
const key=(value:string)=>process.platform==='win32'?value.toLowerCase():value;
function inside(root:string,filename:string){const target=key(filename),base=key(root);return target.startsWith(base+path.sep);}
/** A bounded prefix may prove a huge record irrelevant, but never proves a target record safe to truncate. */
function irrelevant(prefix:string, includeHistory: boolean){
  // New Codex logs put ordinal alongside timestamp before type. Only known scalar headers are safe to skip.
  const top=/^\s*\{\s*(?:(?:"timestamp"\s*:\s*"(?:[^"\\]|\\.)*"|"ordinal"\s*:\s*(?:0|[1-9]\d*))\s*,\s*)*"type"\s*:\s*"([a-z_]+)"/.exec(prefix);if(!top)return false;
  if(top[1]==='turn_context'&&includeHistory)return false;
  if(!['session_meta','event_msg'].includes(top[1]!))return true;
  if(top[1]==='event_msg'){const nested=/^\s*,\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"([a-z_]+)"/.exec(prefix.slice(top[0].length));return !!nested&&nested[1]!=='token_count'&&(!includeHistory||!['task_started','task_complete','turn_aborted'].includes(nested[1]!));}return false;
}
async function* files(root:string,maxFiles:number){
  const pending=[path.join(root,'archived_sessions'),path.join(root,'sessions')],top=new Set(pending);let count=0;
  while(pending.length){const directory=pending.pop()!;let dir;
    try{dir=await fs.opendir(directory);}catch(error){if(error&&typeof error==='object'&&'code'in error&&error.code==='ENOENT'&&top.has(directory))continue;throw error;}
    try{
      if(!inside(root,await fs.realpath(directory)))fail();
      for await(const entry of dir){if(++count>maxFiles)fail();if(entry.isSymbolicLink())continue;const filename=path.join(directory,entry.name);
        if(entry.isDirectory())pending.push(filename);else if(entry.isFile()&&entry.name.endsWith('.jsonl'))yield filename;
      }
    }finally{try{await dir.close();}catch{/* for-await already closes the directory. */}}
  }
}
async function* lines(filename:string,root:string,since:number,maxLine:number,scanned:(size:number)=>void,includeHistory:boolean){
  const before=await fs.lstat(filename,{bigint:true});if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||!inside(root,await fs.realpath(filename)))fail();if(Number(before.mtimeMs)<since)return;
  const handle=await fs.open(filename,constants.O_RDONLY|(constants.O_NOFOLLOW??0));let stream:ReturnType<typeof handle.createReadStream>|undefined;
  try{
    const opened=await handle.stat({bigint:true});if(opened.dev!==before.dev||opened.ino!==before.ino||!opened.isFile()||opened.nlink!==1n)fail();
    stream=handle.createReadStream({autoClose:false,highWaterMark:65536});let parts:Buffer[]=[],size=0,discard=false;
    for await(const raw of stream){const bytes=raw as Buffer;scanned(bytes.length);let start=0;
      while(start<bytes.length){const newline=bytes.indexOf(10,start),end=newline<0?bytes.length:newline,part=bytes.subarray(start,end);
        if(!discard){
          if(size+part.length>maxLine){const prefix=Buffer.concat([...parts,part],Math.min(4096,size+part.length)).toString('utf8');if(!irrelevant(prefix,includeHistory))fail();discard=true;parts=[];size=0;}
          else{parts.push(part);size+=part.length;}
        }
        if(newline>=0){if(!discard&&size)yield Buffer.concat(parts,size).toString('utf8').replace(/\r$/,'');parts=[];size=0;discard=false;}
        start=newline<0?bytes.length:newline+1;
      }
    }
    if(!discard&&size)yield Buffer.concat(parts,size).toString('utf8');
  }finally{stream?.destroy();await handle.close();}
}
/** New candidate iterator: bounded records and no all-history array/seen set. Durable fingerprint checks live in the Worker. */
export async function* streamCodexLocalUsageEvents(root:string,since:Date,until:Date,options:{maxFiles?:number;maxLineBytes?:number;maxBytes?:number;includeHistory?:boolean;onInvalidHistoryRecord?:()=>void;signal?:AbortSignal}={}):AsyncGenerator<CodexLocalUsageEvent & { historicalRequest?: CodexHistoricalRequest }>{
  const maxFiles=options.maxFiles??100000,maxLine=options.maxLineBytes??1048576,maxBytes=options.maxBytes??4294967296;
  if(!Number.isSafeInteger(maxFiles)||maxFiles<1||maxFiles>100000||!Number.isSafeInteger(maxLine)||maxLine<1024||maxLine>4194304||!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>4294967296||!Number.isFinite(since.getTime())||until.getTime()<=since.getTime())fail();
  root=await fs.realpath(root);const formatter=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});let scanned=0,observed=0;
  for await(const filename of files(root,maxFiles)){
    options.signal?.throwIfAborted();
    let originator:string|null=null,provider:string|null=null,accountId:string|null=null,previousTotal:number|null=null;
    let threadId:string|null=null,turnId:string|null=null,model:string|null=null,effort:string|null=null;
    const includeHistory=options.includeHistory===true;
    for await(const line of lines(filename,root,since.getTime(),maxLine,n=>{options.signal?.throwIfAborted();scanned+=n;if(scanned>maxBytes)fail();},includeHistory)){
      if(++observed%256===0)await yieldTurn();if(!line.includes('session_meta')&&!line.includes('token_count')&&(!includeHistory||!/(?:turn_context|task_started|task_complete|turn_aborted)/.test(line)))continue;
      let entry:any;
      try{entry=JSON.parse(line);}catch{
        if(includeHistory&&!irrelevant(line.slice(0,4096),true)){
          options.onInvalidHistoryRecord?.();
          // After an unreadable boundary, do not assign later tokens to the preceding turn.
          if(line.slice(0,4096).includes('"session_meta"'))threadId=null;
          turnId=model=effort=null;
        }
        continue;
      }
      if(entry?.type==='session_meta'){originator=entry.payload?.originator??null;provider=entry.payload?.model_provider??null;accountId=typeof entry.payload?.creator_account_id==='string'&&entry.payload.creator_account_id?entry.payload.creator_account_id:null;
        if(includeHistory){threadId=typeof entry.payload?.id==='string'&&entry.payload.id.length<=256?entry.payload.id:null;turnId=model=effort=null;}
        continue;}
      if(includeHistory&&entry?.type==='event_msg'&&entry.payload?.type==='task_started'){
        turnId=typeof entry.payload.turn_id==='string'?entry.payload.turn_id:null;model=effort=null;continue;
      }
      if(includeHistory&&entry?.type==='turn_context'&&turnId&&entry.payload?.turn_id===turnId){
        model=typeof entry.payload.model==='string'&&entry.payload.model.length>0&&entry.payload.model.length<=200?entry.payload.model:null;
        effort=typeof entry.payload.effort==='string'&&entry.payload.effort.length>0&&entry.payload.effort.length<=64?entry.payload.effort:null;continue;
      }
      if(includeHistory&&entry?.type==='event_msg'&&['task_complete','turn_aborted'].includes(entry.payload?.type)&&entry.payload.turn_id===turnId){turnId=model=effort=null;continue;}
      if(originator!=='relay'||provider!=='openai'||entry?.type!=='event_msg'||entry.payload?.type!=='token_count')continue;
      const info = entry.payload.info;
      // Codex can publish rate-limit updates without a token delta.
      if (info == null) continue;
      const timestamp = Date.parse(entry.timestamp);
      if (!Number.isFinite(timestamp)) { if (includeHistory) options.onInvalidHistoryRecord?.(); continue; }
      const last = info.last_token_usage, total = info.total_token_usage?.total_tokens;
      if (!Number.isSafeInteger(last?.total_tokens) || last.total_tokens < 0 || !Number.isSafeInteger(last?.input_tokens)
        || !Number.isSafeInteger(last?.output_tokens) || !Number.isSafeInteger(total) || total < 0) {
        if (includeHistory && timestamp >= since.getTime() && timestamp < until.getTime()) options.onInvalidHistoryRecord?.();
        continue;
      }
      const increment=previousTotal===null||total<previousTotal?last.total_tokens:total-previousTotal;previousTotal=total;
      if(timestamp<since.getTime()||timestamp>=until.getTime()||increment<=0)continue;
      const values=Object.fromEntries(formatter.formatToParts(timestamp).map(({type,value})=>[type,value]));
      const request = includeHistory&&threadId&&turnId&&increment===last.total_tokens&&total>=increment ? readTokenConsumption({
        source:'codex_request',turnId,threadTotal:total,inputTokens:last.input_tokens,outputTokens:last.output_tokens,totalTokens:last.total_tokens,
        ...(last.cached_input_tokens===undefined?{}:{cachedInputTokens:last.cached_input_tokens}),
        ...(last.reasoning_output_tokens===undefined?{}:{reasoningOutputTokens:last.reasoning_output_tokens}),
        ...(last.cache_write_input_tokens===undefined?{}:{cacheWriteInputTokens:last.cache_write_input_tokens}),
      }):undefined;
      yield{fingerprint:createHash('sha256').update(line).digest('hex'),day:`${values.year}-${values.month}-${values.day}`,accountId,tokens:increment,
        inputTokens:last.input_tokens,cachedInputTokens:Number.isSafeInteger(last.cached_input_tokens)?last.cached_input_tokens:0,outputTokens:last.output_tokens,
        ...(request?.source==='codex_request'&&threadId?{historicalRequest:{threadId,observedAt:timestamp,usage:request,model,effort}}:{})};
    }
  }
}
