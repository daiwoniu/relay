import type { ReactNode } from 'react';
import { tracker } from '../../analytics/tracker';
import { engineLabel } from '../../engine/catalog';
import type { ProjectConversationPreferencesDto } from '../../generated/relay-contracts';
import { useEngineModelsStore } from '../../stores/engine-models';

type DefaultSummary = Pick<ProjectConversationPreferencesDto, 'engine' | 'modelId'>;

export function ConversationDefaultSummary({ engine, modelId }: DefaultSummary) {
  const model = useEngineModelsStore(state => state.byEngine[engine]?.catalog?.models.find(item => item.id === modelId));
  return <span className="conversation-defaults__summary-value">{engineLabel(engine)} · {model?.displayName ?? modelId ?? '跟随引擎默认'}</span>;
}

export default function ConversationDefaultsDetails({ title, value, settingKey, open, onOpenChange, children }: {
  title: string;
  value: DefaultSummary;
  settingKey: 'default_engine' | 'project_conversation_default';
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  return <details className="conversation-defaults__details" open={open} onToggle={event => onOpenChange?.(event.currentTarget.open)}>
    <summary onClick={event => tracker.action({
      feature: 'settings', action: event.currentTarget.closest('details')?.open ? 'collapse' : 'expand',
      surface: 'settings', settingKey,
    })}>
      <span>{title}</span><ConversationDefaultSummary {...value} />
    </summary>
    {children}
  </details>;
}
