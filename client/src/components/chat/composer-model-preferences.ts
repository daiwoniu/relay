import type { EngineId, EngineModelDto, ProjectConversationPreferencesDto, PublicUserDto } from '../../generated/relay-contracts';
import { normalizeModelPreferences } from './model-settings-presentation.ts';
type Preferences={modelId:string|null;reasoningEffort:string|null;serviceTier?:string|null};

export function reconcileProjectModelPreferences(project: ProjectConversationPreferencesDto | undefined, models?: EngineModelDto[]) {
  if (!project || !models) return { preferences: project, missingModel: false };
  if (project.modelId !== null && !models.some(model => model.id === project.modelId)) {
    return { preferences: { ...project, modelId: null, reasoningEffort: null, serviceTier: null }, missingModel: true };
  }
  return { preferences: { ...project, ...normalizeModelPreferences(models, project) }, missingModel: false };
}

/** Saved sessions and explicit drafts win, including explicit null (follow engine). */
export function resolveComposerModelPreferences(engine:EngineId|null,user:PublicUserDto|null,authority?:Preferences,draft?:Preferences,project?:ProjectConversationPreferencesDto):Preferences {
  if(authority)return authority;
  if(draft)return draft;
  if(project && project.engine === engine)return {modelId:project.modelId,reasoningEffort:project.reasoningEffort,serviceTier:project.serviceTier};
  if(!user||engine!==user.defaultEngine)return{modelId:null,reasoningEffort:null,serviceTier:null};
  return{modelId:user.defaultModelId,reasoningEffort:user.defaultReasoningEffort??null,serviceTier:user.defaultServiceTier??null};
}
