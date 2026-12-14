import type { EngineEventEnvelope } from '../engine/events.js';
import { updateTurnModelSnapshot,type SessionRuntime } from '../engine/runtime.js';
import type { RuntimeStorage } from '../storage/runtime-storage.js';
import { accumulateTurnOutputUsage } from '../token-usage-accumulator.js';
import { tokenConsumptionObservationSchema } from '../engine/token-consumption.js';
import { normalizeOpenCodeStep } from '../storage/codex-history-contract.js';
import { publishStoredRuntimeEvent,type StoredStreamOptions } from './stored-runtime-stream.js';

type Context=Parameters<Parameters<RuntimeStorage['process']>[1]>[1];
/** Metrics share the ordered Native event queue. Persist both usage projections before publication. */
export async function projectStoredRuntimeMetrics(runtime:SessionRuntime,envelope:EngineEventEnvelope,context:Context,options:StoredStreamOptions={}):Promise<boolean>{
  const event=envelope.payload;
  if(event.type!=='model_info'&&event.type!=='token_usage'&&event.type!=='capacity_observation')return false;
  context.guard.assertCurrent();
  const localRetry = event.type === 'capacity_observation' && envelope.meta.source === 'local';
  if(!localRetry && envelope.meta.source!=='realtime'&&envelope.meta.source!=='request_response')return true;
  if(event.type==='capacity_observation'){
    await context.persistCapacity(event.observation);context.guard.assertCurrent();
  }else if(event.type==='model_info'){
    runtime.modelInfo=event;updateTurnModelSnapshot(runtime,event);
    await publishStoredRuntimeEvent({...event,sessionId:runtime.sessionId},context.guard,options);
  }else{
    const steps = runtime.engine === 'opencode' ? event.openCodeSteps : undefined;
    const latestStep = steps?.at(-1);
    const latest = latestStep && normalizeOpenCodeStep(latestStep);
    const snapshot = latest ? {
      inputTokens: latest.input, outputTokens: latest.output, totalTokens: latest.total,
      cachedInputTokens: latest.cacheRead, reasoningOutputTokens: latest.reasoning,
      modelContextWindow: event.usage.modelContextWindow,
    } : event.usage;
    const accumulated=steps ? event.usage : accumulateTurnOutputUsage(runtime.latestTokenUsage,runtime.tokenUsage,event.usage);
    const requested = runtime.turnModelSnapshot?.preferences;
    const model = runtime.turnModelSnapshot?.modelInfo ? runtime.modelInfo : null;
    const amounts = event.consumption && { usage: event.consumption, observedAt: envelope.meta.observedAt };
    const observation = amounts && tokenConsumptionObservationSchema.safeParse({
      ...amounts,
      ...(model?.model ? { model: model.model } : {}),
      ...(model?.modelProvider ? { provider: model.modelProvider } : {}),
      ...(model?.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
      ...(requested?.modelId ? { requestedModel: requested.modelId } : {}),
      ...(requested?.reasoningEffort ? { requestedReasoningEffort: requested.reasoningEffort } : {}),
      ...(requested?.serviceTier ? { requestedServiceTier: requested.serviceTier } : {}),
    });
    const validated = amounts && (observation?.success ? observation : tokenConsumptionObservationSchema.safeParse(amounts));
    const result=await context.persistUsage({...accumulated},{...snapshot},steps ? { steps } : validated?.success ? validated.data : undefined);
    context.guard.assertCurrent();
    if(!result.value.updated)throw new Error('RUNTIME_USAGE_UNCONFIRMED');
    runtime.latestTokenUsage=snapshot;runtime.tokenUsage=accumulated;
    await publishStoredRuntimeEvent({type:'token_usage',sessionId:runtime.sessionId,usage:snapshot,
      currentTurn:true,turnOutputUsage:accumulated},context.guard,options);
  }
  return true;
}
