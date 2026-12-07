import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fixture,markRead } from '../storage/storage-fixture.test-support.js';
import { StorageWorkerClient } from '../storage/worker-client.js';
import { StoredRuntimeGraph } from './stored-runtime-graph.js';
import { EngineRegistry } from '../engine/registry.js';
import type { EngineAdapter,EngineConnectionOptions,EngineEvent } from '../engine/adapter.js';
import { buildEngineTurnFact } from '../engine/turn-fact-builder.js';
import { codexInteractionAdapter } from '../codex/adapter.js';
import { collectChangedFiles } from '../messages/changed-files.js';
import { compactProcessItemsForStorage } from '../messages/storage.js';
import { StorageContractError } from '../storage/command-boundary.js';
const until=async(check:()=>boolean)=>{for(let n=0;n<400&&!check();n++)await new Promise(r=>setTimeout(r,5));assert.ok(check(),'recovery stage timed out');};

for(const mode of ['running','suspended','completed','lost-terminal-projection','interrupt','stopping','stopping-completed','stopping-interrupted','image-realtime','image-recovery','early-auto-approval','waiting-request','oversized-snapshot','transport-closed','transport-error','recovery-read-error','engine-not-ready','storage-unavailable'] as const)test(`Native cold recovery ${mode} never resends the original input`,async()=>{
  const deferred=['oversized-snapshot','transport-closed','transport-error','recovery-read-error','engine-not-ready'].includes(mode);
  const f=fixture(),sessionId=deferred?'0'+randomUUID().slice(1):randomUUID(),attemptId=randomUUID();
  const sibling='f'+randomUUID().slice(1),capacity=deferred?2:1;
  const projectRoot=dirname(f.filename);
  f.mutate('DELETE FROM engine_resource_leases;DELETE FROM messages;DELETE FROM sessions');
  let port=await StorageWorkerClient.open({filename:f.filename,storeId:'store',generation:1,initialize:true,defaultConcurrency:{'codex:default':capacity}});
  let graph:StoredRuntimeGraph|undefined,connections=0,sends=0,cancels=0,responses=0,options:EngineConnectionOptions|undefined,sequence=0,readinessChecks=0;
  const live=['running','suspended','stopping','image-realtime','early-auto-approval','waiting-request'].includes(mode);
  const diagnostics:string[]=[];
  const images=()=>Array.from({length:mode==='image-recovery'?5:3},(_,n)=>({id:`image-${n}`,type:'imageGeneration',status:'completed',result:'A'.repeat(4*1024*1024),savedPath:`image-${n}.png`}));
  const emit=(payload:EngineEvent,source:'recovery'|'realtime')=>options!.onEvent({engineId:'codex',payload,meta:{source,sequence:++sequence,observedAt:Date.now(),externalSessionId:'external',externalTurnId:'turn'}});
  try{
    if(mode==='image-recovery')for(let n=0;n<5;n++)writeFileSync(join(projectRoot,`image-${n}.png`),'synthetic image');
    const enqueued=await port.execute({...markRead(),operationId:'enqueue',command:{name:'turn.enqueue',input:{sessionId,attemptId,messageId:randomUUID(),engineId:'codex',resourceKey:'codex:default',content:'original input must not resend',metadata:null,expectedPreferencesRevision:0,origin:{kind:'direct'},draft:{projectId:'project',title:'Recovery',titleManuallySet:false}}}});assert.equal(enqueued.state,'committed');
    const claimed=await port.execute({...markRead(),operationId:'claim',principal:{kind:'system',purpose:'scheduler'},command:{name:'queue.claim',input:{resourceKey:'codex:default',claimToken:'claim'}}});
    assert.equal(claimed.state,'committed');if(claimed.state!=='committed'||!claimed.value)throw Error('claim missing');
    const principal={kind:'runtime',sessionId,attemptId,connectionId:'old-connection',runtimeVersion:1} as const;
    await port.registerRuntime({storeId:'store',workerGeneration:1,leaseToken:claimed.value.leaseToken,runtime:principal});
    const bound=await port.execute({...markRead(),principal,operationId:'bind',command:{name:'turn.bindExternalSession',input:{sessionId,engineId:'codex',expectedExternalSessionId:null,externalSessionId:'external'}}});assert.equal(bound.state,'committed');
    async function fact(payload:EngineEvent,n:number){const value=buildEngineTurnFact({engineId:'codex',payload,meta:{source:'realtime',sequence:n,observedAt:Date.now()-1000,externalSessionId:'external',externalTurnId:'turn'}},{sessionId,attemptId,connectionId:'old-connection',engineId:'codex',userStopRequested:false})!;
      const stored=await port.execute({...markRead(),principal,operationId:'fact-'+n,command:{name:'turn.appendFact',input:{fact:value}}});assert.equal(stored.state,'committed');return value;}
    const started=await fact({type:'turn_start',turnId:'turn'},1);
    const projected=await port.execute({...markRead(),principal,operationId:'started',command:{name:'turn.projectStarted',input:{sessionId,factId:started.id,externalTurnId:'turn'}}});assert.equal(projected.state,'committed');
    if(mode==='interrupt'||mode==='completed'||mode==='running'){
      if(mode==='interrupt')writeFileSync(join(projectRoot,'saved.txt'),'completed edit before shutdown');
      const saved=await port.execute({...markRead(),principal,operationId:'process-checkpoint',command:{name:'turn.checkpointProcess',input:{
        sessionId,turnId:'turn',sequence:2,snapshot:{timeline:[
          {type:'narrative',itemId:'progress',content:'Before restart'},{type:'operation',itemId:'tool'},
          ...(mode==='running'?[{type:'narrative' as const,itemId:'saved-tail',content:'Last saved comment'}]:[]),
          ...(mode==='interrupt'?[{type:'operation' as const,itemId:'unfinished'}]:[{type:'narrative' as const,itemId:'answer',content:'Partial answer'}]),
        ],
          items:mode==='interrupt'?compactProcessItemsForStorage([
            {id:'tool',type:'dynamicToolCall',status:'completed',details:{toolName:'edit',input:{file_path:'saved.txt',new_string:'A'.repeat(16_384)}}},
            {id:'unfinished',type:'dynamicToolCall',status:'incomplete',details:{toolName:'edit',input:{file_path:'unfinished.txt'}}},
          ]):[{id:'tool',type:'commandExecution',status:'completed',details:{command:'echo test'}}]},
      }}});
      assert.equal(saved.state,'committed');
      const stale=await port.execute({...markRead(),principal,operationId:'older-process-checkpoint',command:{name:'turn.checkpointProcess',input:{
        sessionId,turnId:'turn',sequence:1,snapshot:{timeline:[{type:'narrative',itemId:'progress',content:'Older version'}],items:[]},
      }}});
      assert.equal(stale.state,'committed');
    }
    if(mode==='lost-terminal-projection'){
      const question=await port.execute({...markRead(),principal,operationId:'durable-question',command:{name:'turn.recordAsyncQuestion',input:{sessionId,turnId:'turn',item:{id:'async-question:recover-question',type:'interaction',status:'in_progress',details:{interactionKind:'async_question',title:'Durable question',questions:[{title:'Durable question'}]}}}}});assert.equal(question.state,'committed');
      await fact({type:'message_complete',turnId:'turn',content:'recovered answer'},2);
    }
    if(mode==='stopping'||mode==='stopping-completed'||mode==='stopping-interrupted'){
      const stop=await port.execute({...markRead(),operationId:'stop-before-restart',command:{name:'turn.requestStop',input:{sessionId,expectedAttemptId:attemptId}}});assert.equal(stop.state,'committed');
    }
    if(mode==='early-auto-approval'){
      const trust=await port.execute({...markRead(),operationId:'trust',command:{name:'approvalTrust.set',input:{scope:'session',scopeId:sessionId,mode:'trusted',duration:'one_hour'}}});
      assert.equal(trust.state,'committed');
    }
    if(deferred){
      const queued=await port.execute({...markRead(),operationId:'enqueue-sibling',command:{name:'turn.enqueue',input:{sessionId:sibling,attemptId:randomUUID(),messageId:randomUUID(),engineId:'codex',resourceKey:'codex:default',content:'sibling input',metadata:null,expectedPreferencesRevision:0,origin:{kind:'direct'},draft:{projectId:'project',title:'Sibling',titleManuallySet:false}}}});assert.equal(queued.state,'committed');
      const next=await port.execute({...markRead(),operationId:'claim-sibling',principal:{kind:'system',purpose:'scheduler'},command:{name:'queue.claim',input:{resourceKey:'codex:default',claimToken:'claim-sibling'}}});
      assert.ok(next.state==='committed'&&next.value?.sessionId===sibling);
      const runtime={...principal,sessionId:sibling,attemptId:next.value.attemptId};
      await port.registerRuntime({storeId:'store',workerGeneration:1,leaseToken:next.value.leaseToken,runtime});
      const boundSibling=await port.execute({...markRead(),principal:runtime,operationId:'bind-sibling',command:{name:'turn.bindExternalSession',input:{sessionId:sibling,engineId:'codex',expectedExternalSessionId:null,externalSessionId:'external-sibling'}}});
      assert.equal(boundSibling.state,'committed');
    }
    await port.close();port=await StorageWorkerClient.open({filename:f.filename,storeId:'store',generation:2,defaultConcurrency:{'codex:default':capacity}});
    const execute=port.execute.bind(port);port.execute=(async request=>{
      if(mode==='storage-unavailable'&&request.command.name==='turn.appendFact')throw new StorageContractError('STORAGE_UNAVAILABLE');
      const result=await execute(request);if(result.state==='rejected')throw Error(`${request.command.name}: ${result.code}`);return result;
    }) as typeof port.execute;
    const registry=new EngineRegistry([{id:'codex',availability:{getCurrent:()=>({available:true})},interactions:codexInteractionAdapter,recovery:{restartMode:mode==='interrupt'?'interrupt':'resume'},runtime:{connect:(input:EngineConnectionOptions)=>{
      connections++;
      if(mode==='engine-not-ready')assert.equal(readinessChecks,2);
      if(input.sessionId===sibling){
        void Promise.resolve().then(async()=>{
          await input.onSessionReady('external-sibling');
          input.onEvent({engineId:'codex',payload:{type:'recovery_snapshot',turnId:'sibling-turn',status:'completed',content:'sibling answer',items:[],waitingOnInteraction:false},
            meta:{source:'recovery',sequence:1,observedAt:Date.now(),externalSessionId:'external-sibling',externalTurnId:'sibling-turn'}});
        });
        return{send:()=>{sends++;},cancel:async()=>{cancels++;},close:()=>input.onClosed()};
      }
      options=input;
      assert.equal(input.recoverTurnId,'turn');assert.equal(input.externalSessionId,'external');
      void Promise.resolve().then(async()=>{
        await input.onSessionReady('external');
        if(mode==='transport-error'||mode==='recovery-read-error'){
          const readError=mode==='recovery-read-error';
          input.onEvent({engineId:'codex',payload:{type:'error',diagnostic:{code:readError?'RESTART_RECOVERY_FAILED':'CODEX_CONNECTION_ERROR',
            phase:readError?'recovery':'connect',retryable:true,userMessage:'synthetic recovery error'}},
            meta:{source:readError?'recovery':'process_exit',sequence:++sequence,observedAt:Date.now()}});
          input.onClosed();
          return;
        }
        if(mode==='transport-closed'){input.onClosed();return;}
        if(mode==='early-auto-approval')emit({type:'server_request',requestId:1,method:'execCommandApproval',params:{}},'realtime');
        emit({type:'recovery_snapshot',turnId:'turn',status:live?'inProgress':mode==='stopping-interrupted'?'interrupted':'completed',content:deferred?'X'.repeat(17*1024*1024):live||mode==='stopping-interrupted'?'':'recovered answer',
          items:mode==='image-recovery'?[...images(),{id:'tool',type:'commandExecution',status:'completed',command:'example',aggregatedOutput:'tool output\n'+'B'.repeat(4*1024*1024)}]
            :mode==='completed'||mode==='running'?[{id:'tool',type:'commandExecution',status:'completed',command:'echo updated'}]:[],
          ...(mode==='completed'?{finalAnswerItemId:'answer',processTimeline:[
            {type:'operation' as const,itemId:'tool'},{type:'narrative' as const,itemId:'answer',content:'recovered answer'},
          ]}:{}),
          waitingOnInteraction:mode==='early-auto-approval'||mode==='waiting-request'},'recovery');
      });
      return{send:()=>{sends++;throw Error('recovery sent input');},cancel:async()=>{cancels++;emit({type:'error',diagnostic:{code:'CODEX_TURN_INTERRUPTED',phase:'send',retryable:false,userMessage:'synthetic interruption'}},'realtime');},respondToInteraction:()=>{responses++;},close:()=>input.onClosed()};
    }}} as unknown as EngineAdapter]);
    graph=new StoredRuntimeGraph({port,storeId:'store',generation:2,registry,assertExclusiveWriter:async()=>{},
      ...(mode==='engine-not-ready'?{readyForRecovery:async()=>++readinessChecks>1}:{}),
      collectFileChanges:async (_runtime,items)=>mode==='image-recovery'||mode==='interrupt'?{changedFiles:collectChangedFiles([...items],projectRoot)}:mode==='image-realtime'?{changedFiles:[{path:'image-0.png',changeType:'added'}]}:{},attachmentAvailability:()=>false,resolveResource:()=>({label:'Synthetic',defaultMaxActiveTurns:1}),diagnostic:code=>diagnostics.push(code)});
    if(mode==='storage-unavailable'){
      await assert.rejects(graph.restoreStartup(),{code:'STORAGE_UNAVAILABLE'});
      assert.equal(sends,0);
      assert.equal(f.scalar(`SELECT status FROM sessions WHERE id='${sessionId}'`),'recovering');
      await graph.suspend();
      return;
    }
    const result=await graph.restoreStartup();assert.equal(result.restored,1);assert.equal(sends,0);
    assert.equal(result.deferred,deferred?1:0);
    if(deferred){
      assert.equal(connections,mode==='engine-not-ready'?1:2);
      assert.equal(f.scalar(`SELECT content FROM messages WHERE session_id='${sibling}' AND role='assistant'`),'sibling answer');
      assert.equal(f.scalar(`SELECT status FROM sessions WHERE id='${sessionId}'`),'recovering');
      assert.equal(f.scalar(`SELECT active_attempt_id FROM sessions WHERE id='${sessionId}'`),attemptId);
      assert.equal(f.scalar(`SELECT count(*) FROM engine_resource_leases WHERE session_id='${sessionId}'`),1);
      assert.equal(graph.connections.getBinding(sessionId),undefined);
      if(options)emit({type:'message_complete',turnId:'turn',content:'late callback'},'realtime');
      await graph.suspend();
      assert.equal(f.scalar(`SELECT count(*) FROM messages WHERE session_id='${sessionId}' AND role='assistant'`),0);
      assert.equal(cancels,0);
      assert.ok(diagnostics.includes('NATIVE_RUNTIME_UNCONFIRMED'));
      return;
    }
    if(live&&mode!=='stopping'){
      assert.equal(f.scalar(`SELECT status FROM sessions WHERE id='${sessionId}'`),mode==='waiting-request'?'awaiting_action':'processing');
      assert.equal(responses,mode==='early-auto-approval'?1:0);
      assert.equal(graph.runtimes.get(sessionId)!.isRecovering,false);assert.equal(f.scalar(`SELECT count(*) FROM engine_resource_leases WHERE session_id='${sessionId}'`),1);
      if(mode==='suspended'){
        emit({type:'delta',phase:'commentary',itemId:'before-suspend',content:'Accepted just before suspend'},'realtime');
        const previous=options!;await graph.suspend();
        assert.match(String(f.scalar(`SELECT snapshot_json FROM turn_process_checkpoints WHERE attempt_id='${attemptId}'`)),/Accepted just before suspend/);
        assert.equal(f.scalar(`SELECT status FROM sessions WHERE id='${sessionId}'`),'processing');
        assert.equal(f.scalar(`SELECT count(*) FROM engine_resource_leases WHERE session_id='${sessionId}'`),1);
        assert.equal(f.scalar(`SELECT count(*) FROM messages WHERE session_id='${sessionId}' AND role='assistant'`),0);
        previous.onEvent({engineId:'codex',payload:{type:'message_complete',turnId:'turn',content:'discard late shutdown callback'},meta:{source:'realtime',sequence:++sequence,observedAt:Date.now(),externalSessionId:'external',externalTurnId:'turn'}});
        await port.close();port=await StorageWorkerClient.open({filename:f.filename,storeId:'store',generation:3,defaultConcurrency:{'codex:default':1}});
        graph=new StoredRuntimeGraph({port,storeId:'store',generation:3,registry,assertExclusiveWriter:async()=>{},collectFileChanges:async()=>({}),attachmentAvailability:()=>false,resolveResource:()=>({label:'Synthetic',defaultMaxActiveTurns:1}),diagnostic:code=>diagnostics.push(code)});
        assert.equal((await graph.restoreStartup()).restored,1);
      }
      if(mode==='image-realtime')for(const item of images())emit({type:'item_complete',item},'realtime');
      if(mode==='running'){
        emit({type:'delta',phase:'commentary',itemId:'new-progress',content:'After restart'},'realtime');
        await until(()=>String(f.scalar(`SELECT snapshot_json FROM turn_process_checkpoints WHERE attempt_id='${attemptId}'`)).includes('After restart'));
        assert.match(String(f.scalar(`SELECT snapshot_json FROM turn_process_checkpoints WHERE attempt_id='${attemptId}'`)),/Before restart/);
      }
      emit({type:'message_complete',turnId:'turn',content:'recovered answer',...(mode==='running'?{finalAnswerItemId:'answer'}:{})},'realtime');await until(()=>!graph!.runtimes.get(sessionId)!.isRunning);
    }
    assert.equal(connections,mode==='interrupt'?0:mode==='suspended'?2:1);
    assert.equal(f.scalar(`SELECT status FROM sessions WHERE id='${sessionId}'`),mode==='interrupt'||mode==='stopping-interrupted'?'interrupted':mode==='stopping'?'stopped':'completed');
    assert.equal(cancels,mode==='stopping'?1:0);
    assert.equal(f.scalar(`SELECT count(*) FROM messages WHERE session_id='${sessionId}' AND role='assistant'`),1);
    if(mode==='interrupt'||mode==='completed'||mode==='running'){
      const message=`FROM messages WHERE session_id='${sessionId}' AND role='assistant'`;
      const timeline=JSON.parse(String(f.scalar(`SELECT json_extract(metadata,'$.processTimeline') ${message}`)));
      assert.deepEqual(timeline.map((entry:{itemId:string})=>entry.itemId),mode==='running'?['progress','tool','saved-tail','new-progress']:mode==='interrupt'?['progress','tool','unfinished']:['progress','tool']);
      assert.equal(timeline[0].content,'Before restart');
      const items=JSON.parse(String(f.scalar(`SELECT items ${message}`)));
      assert.deepEqual(items.map((item:{id:string})=>item.id),mode==='interrupt'?['tool','unfinished']:['tool']);
      if(mode==='interrupt'){
        assert.equal(typeof items[0].details.input,'string');
        assert.equal(items[0].details.filePath,'saved.txt');
        const changedFiles=JSON.parse(String(f.scalar(`SELECT json_extract(metadata,'$.changedFiles') ${message}`)));
        assert.deepEqual(changedFiles.map(({path,changeType}:{path:string;changeType:string})=>({path,changeType})),[{path:'saved.txt',changeType:'modified'}]);
      }
      if(mode==='completed')assert.equal(items[0].details.command,'echo updated');
      assert.equal(f.scalar(`SELECT count(*) FROM turn_process_checkpoints WHERE attempt_id='${attemptId}'`),0);
    }
    if(mode==='suspended')assert.equal(f.scalar(`SELECT json_extract(metadata,'$.processTimeline[0].content') FROM messages WHERE session_id='${sessionId}' AND role='assistant'`),'Accepted just before suspend');
    if(mode==='stopping-completed')assert.equal(f.scalar(`SELECT content FROM messages WHERE session_id='${sessionId}' AND role='assistant'`),'recovered answer');
    if(mode==='lost-terminal-projection')assert.equal(f.scalar(`SELECT json_extract(items,'$[0].id') FROM messages WHERE session_id='${sessionId}' AND role='assistant'`),'async-question:recover-question');
    assert.equal(f.scalar(`SELECT count(*) FROM engine_resource_leases WHERE session_id='${sessionId}'`),0);
    if(mode.startsWith('image-')){
      const saved=String(f.scalar(`SELECT items FROM messages WHERE session_id='${sessionId}' AND role='assistant'`));
      assert.equal(JSON.parse(saved).length,mode==='image-recovery'?6:3);assert.ok(saved.length<4096);
      assert.equal(JSON.parse(saved)[0].details.result,undefined);
      assert.equal(JSON.parse(saved)[0].details.savedPath,'image-0.png');
      if(mode==='image-recovery')assert.equal(JSON.parse(saved).at(-1).details.outputSummary.firstLine,'tool output');
      assert.equal(f.scalar(`SELECT content FROM messages WHERE session_id='${sessionId}' AND role='assistant'`),'recovered answer');
      assert.equal(f.scalar(`SELECT json_extract(metadata,'$.changedFiles[0].path') FROM messages WHERE session_id='${sessionId}' AND role='assistant'`),'image-0.png');
      assert.equal(f.scalar(`SELECT count(*) FROM engine_terminal_decisions WHERE session_id='${sessionId}'`),1);
    }
    assert.deepEqual(diagnostics,[]);
  }finally{try{await graph?.close();}catch{/* Preserve assertions while always closing the worker. */}await port.close();f.cleanup();}
});
