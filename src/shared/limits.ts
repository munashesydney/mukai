import { z } from 'zod';

export const modelSerializationSchema = z
  .object({
    enabled: z.boolean(),
    models: z
      .array(
        z
          .object({
            providerId: z.string().trim().min(1).max(500),
            modelId: z.string().trim().min(1).max(500),
          })
          .strict(),
      )
      .max(1000),
  })
  .strict();
export type ModelSerializationSettings = z.infer<typeof modelSerializationSchema>;
export const DEFAULT_MODEL_SERIALIZATION: ModelSerializationSettings = {
  enabled: false,
  models: [],
};

export interface LimitsSettings {
  pursuitConcurrency: number;
  aiConcurrency: number;
  modelSerialization: ModelSerializationSettings;
}
export const DEFAULT_AI_CONCURRENCY = 4;
export const MAX_AI_CONCURRENCY = 50;
export const DEFAULT_PURSUIT_CONCURRENCY = 5;
export const MAX_PURSUIT_CONCURRENCY = 50;
