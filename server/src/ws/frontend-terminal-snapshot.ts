import type { EngineEvent } from '../engine/adapter.js';
import type { SessionRuntime } from '../engine/runtime.js';
import type { EngineTerminalProjectionSnapshot } from '../services/engine-terminal-projection.js';
import type { MessageMetadata } from '../message-metadata.js';
import { compactProcessItemsForStorage } from '../messages/storage.js';
import { collectRuntimeProcess } from './runtime-process-checkpoint.js';

export type TerminalFileChanges=Pick<MessageMetadata,'changedFiles'|'changedFilesIncomplete'>;

/** Shared by the actual legacy entry and its Native replacement; no database or filesystem access. */
export function buildRuntimeAssistantSnapshot(runtime:SessionRuntime,event:Extract<EngineEvent,{type:'message_complete'}>,options:{
  messageId:string;fileChanges:TerminalFileChanges;now:number;
}):EngineTerminalProjectionSnapshot{
  const { items, timeline } = collectRuntimeProcess(runtime);
  // Some adapters return one final body assembled from several individually identified deltas.
  const answerIds = event.content.trim() && runtime.finalAnswerContent.trim() === event.content.trim()
    ? new Set(runtime.finalAnswerItemIds) : new Set<string>();
  if (event.finalAnswerItemId) answerIds.add(event.finalAnswerItemId);
  return{
    messageId:options.messageId,turnId:event.turnId,content:event.content,
    // Compact before the Worker envelope is bounded, not only after it reaches SQL.
    items:items.length?JSON.stringify(compactProcessItemsForStorage(items)):null,duration:runtime.turnStartTime?options.now-runtime.turnStartTime:null,
    metadata:{
      processContent:event.processContent?.trim()||undefined,
      processTimeline:answerIds.size ? timeline.filter(entry => entry.type !== 'narrative' || !answerIds.has(entry.itemId)) : timeline,
      ...options.fileChanges,
      executionStage:'responding',tokenUsage:runtime.tokenUsage||undefined,
      ...(runtime.turnModelSnapshot?.modelInfo?{modelInfo:runtime.turnModelSnapshot.modelInfo}:{}),
    },
  };
}
