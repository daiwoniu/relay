import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { CommandTracker, connectCommandTracker } from './command-track.js';
import { collectChangedFiles } from './changed-files.js';
import type { EngineConnectionOptions, EngineEvent } from '../engine/adapter.js';

const command = (text:string) => ({ id:'cmd', type:'commandExecution', command:text, status:'completed', exitCode:0 });
function workspace(t: test.TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'relay-cmd-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return { root, file:path.join(root,'a.txt'), tracker:new CommandTracker(root) };
}

test('simple writes, move, script output and delete use before/after evidence',t=>{
  const {root,file,tracker} = workspace(t);
  const write = command("Set-Content -LiteralPath 'a.txt' -Value test");
  tracker.start(write);
  fs.writeFileSync(file,'test');
  fs.writeFileSync(path.join(root,'other'),'user');
  assert.deepEqual(tracker.finish(write),[{path:'a.txt',changeType:'added'}]);
  const script = command('python make.py --output a.txt');
  tracker.start(script); fs.writeFileSync(file,'more bytes');
  assert.deepEqual(tracker.finish(script),[{path:'a.txt',changeType:'modified'}]);
  const move = command('Move-Item -LiteralPath a.txt -Destination b.txt');
  tracker.start(move); fs.renameSync(file,path.join(root,'b.txt'));
  assert.deepEqual(tracker.finish(move),[{path:'a.txt',changeType:'deleted'},{path:'b.txt',changeType:'added'}]);
  const remove = command('Remove-Item b.txt');
  tracker.start(remove); fs.unlinkSync(path.join(root,'b.txt'));
  assert.deepEqual(tracker.finish(remove),[{path:'b.txt',changeType:'deleted'}]);
});
test('ACP tools expose arguments in details and require explicit success',t=>{
  const {file,tracker} = workspace(t);
  const start = {id:'acp',type:'dynamicToolCall',status:'in_progress',details:{toolName:'Bash',input:{command:'echo hello > a.txt'}}};
  for (const success of [false,undefined,true]) {
    tracker.start(start);
    fs.appendFileSync(file,'hello');
    const files=tracker.finish({...start,status:'completed',details:{success}});
    assert.deepEqual(files,success?[{path:'a.txt',changeType:'modified'}]:[]);
  }
});
test('overlap, failed, cancelled, unchanged and quoted operator do not create claims',t=>{
  const {root,file,tracker} = workspace(t);
  const other = new CommandTracker(root);
  const write = command('echo x > a.txt');
  tracker.start(write); other.start(write); fs.writeFileSync(file,'x');
  assert.deepEqual(tracker.finish(write),[]);
  assert.deepEqual(other.finish(write),[]);
  tracker.start(write); tracker.clear(); fs.writeFileSync(file,'xx');
  assert.deepEqual(tracker.finish(write),[]);
  tracker.start(write); fs.writeFileSync(file,'xxx');
  assert.deepEqual(tracker.finish({...write,exitCode:1}),[]);
  tracker.start(write);
  assert.deepEqual(tracker.finish(write),[]);
  for (const text of ['echo "x > a.txt"','echo ignored ; echo x > a.txt','Get-Content a.txt']) {
    const read = command(text);
    tracker.start(read); fs.appendFileSync(file,'x');
    assert.deepEqual(tracker.finish(read),[]);
  }
});
test('emitted evidence reaches Relay file aggregation and ends with the owning turn',t=>{
  const { root,file } = workspace(t);
  let opts!:EngineConnectionOptions;
  const items:unknown[]=[];
  const c=connectCommandTracker('opencode',{sessionId:'test',externalSessionId:null,cwd:root,
    hostContext:{delivered:true,onDelivered(){}},onSessionReady(){},onClosed(){},
    onEvent({payload}){if(payload.type==='item_complete') items.push(payload.item);}},
    o=>{opts=o;return {send(){},close(){},async cancel(){},respondToInteraction(){}};});
  const emit=(payload:EngineEvent)=>opts.onEvent({engineId:'opencode',meta:{source:'realtime',observedAt:Date.now(),sequence:1},payload});
  const item=command('echo hello > a.txt');
  emit({type:'turn_start',turnId:'t'});
  emit({type:'item_start',item});
  emit({type:'turn_start',turnId:'previous-turn'});
  emit({type:'turn_complete',turnId:'previous-turn'});
  fs.writeFileSync(file,'hello');
  emit({type:'item_complete',item});
  emit({type:'turn_complete',turnId:'t'});
  assert.deepEqual(collectChangedFiles(items,root),[{path:'a.txt',changeType:'added',size:5}]);
  c.close();
});
