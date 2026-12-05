import { NEWS_ENTITIES, NEWS_EVENT_TYPES, NEWS_TOPICS } from '../../generated/relay-contracts';

export const TOPICS = [['all', '所有话题'], ...NEWS_TOPICS] as const;
export const ENTITIES = [['all', '所有主体'], ...NEWS_ENTITIES] as const;
export const EVENT_TYPES = [['all', '所有事件类型'], ...NEWS_EVENT_TYPES] as const;
