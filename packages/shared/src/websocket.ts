import { z } from 'zod';

export const WebSocketCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('project.subscribe'), projectId: z.string().min(1).max(256) }),
  z.object({ type: z.literal('project.unsubscribe') }),
  z.object({ type: z.literal('run.subscribe'), runId: z.string().min(1).max(256) }),
  z.object({ type: z.literal('run.unsubscribe'), runId: z.string().min(1).max(256) }),
]);
