import { z } from 'zod';
import { ProcessItemDtoSchema, ProcessTimelineEntrySchema } from '../contracts/index.js';

export const TURN_PROCESS_CHECKPOINT_BYTES = 512 * 1024;
export const TURN_PROCESS_CHECKPOINT_ENTRIES = 128;
export const TurnProcessSnapshotSchema = z.object({
  timeline: z.array(ProcessTimelineEntrySchema).max(TURN_PROCESS_CHECKPOINT_ENTRIES),
  items: z.array(ProcessItemDtoSchema).max(TURN_PROCESS_CHECKPOINT_ENTRIES),
}).strict();
export type TurnProcessSnapshot = z.infer<typeof TurnProcessSnapshotSchema>;
