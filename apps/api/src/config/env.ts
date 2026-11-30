import { z } from 'zod';
import { DOCTOR_SOURCES, FULFILLMENT_PROVIDERS } from '@telecare/shared';

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    HOST: z.string().default('0.0.0.0'),
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    /** Signs access tokens. Generate with: openssl rand -base64 48 */
    JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
    /** p2p = free direct video (no account); daily = via Daily.co; hms = via 100ms; fake = rooms and tokens without real media (demos, tests); none = chat-only. */
    VIDEO_PROVIDER: z.enum(['p2p', 'daily', 'hms', 'fake', 'none']).default('fake'),
    /** Daily.co API key (dashboard → Developers). Required when VIDEO_PROVIDER=daily. */
    DAILY_API_KEY: z.string().optional(),
    /** 100ms credentials (dashboard → Developer). Required when VIDEO_PROVIDER=hms. */
    HMS_ACCESS_KEY: z.string().optional(),
    HMS_APP_SECRET: z.string().optional(),
    HMS_TEMPLATE_ID: z.string().optional(),
    /** Role names in the 100ms template. */
    HMS_DOCTOR_ROLE: z.string().default('host'),
    HMS_PATIENT_ROLE: z.string().default('guest'),
    /** Comma-separated web origins allowed to call the API (the Expo web build). */
    CORS_ORIGINS: z
      .string()
      .default('http://localhost:8081,http://localhost:8082')
      .transform((v) =>
        v
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean),
      ),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
    /** Chatterbox TTS service base URL (text-to-speech voice output). */
    TTS_BASE_URL: z.url().default('http://localhost:4123'),
    /** Sarvam AI key (dashboard.sarvam.ai): voice in 23 Indian languages. Empty = on-device English/Hindi only. */
    SARVAM_API_KEY: z.string().optional(),
    /** Optional: OpenAI as the voice "brain" (understanding). Unset = Sarvam's own model. */
    OPENAI_API_KEY: z.string().optional(),
    /** The OpenAI chat model to use, e.g. a small "mini" model from platform.openai.com/docs/models. */
    OPENAI_MODEL: z.string().optional(),
    /** e.g. none (fastest, if the model supports it) / low. Unset = the model's default. */
    OPENAI_REASONING_EFFORT: z.string().optional(),
    /** TURN relay for P2P video on networks that block direct calls. Comma-separated turn:/turns: URLs. */
    TURN_URLS: z.string().optional(),
    TURN_USERNAME: z.string().optional(),
    TURN_CREDENTIAL: z.string().optional(),
    /** local = Postgres doctor directory; practo = external partner (stub until credentials exist). */
    DOCTOR_PROVIDER: z.enum(DOCTOR_SOURCES).default('local'),
    /** local = in-house pharmacy queue; partner = external delivery partner (stub until credentials exist). */
    FULFILLMENT_PROVIDER: z.enum(FULFILLMENT_PROVIDERS).default('local'),
  })
  .refine((c) => c.VIDEO_PROVIDER !== 'hms' || (c.HMS_ACCESS_KEY && c.HMS_APP_SECRET && c.HMS_TEMPLATE_ID), {
    message: 'VIDEO_PROVIDER=hms needs HMS_ACCESS_KEY, HMS_APP_SECRET and HMS_TEMPLATE_ID',
    path: ['VIDEO_PROVIDER'],
  })
  .refine((c) => !c.OPENAI_API_KEY || c.OPENAI_MODEL, {
    message: 'OPENAI_API_KEY needs OPENAI_MODEL (the chat model name)',
    path: ['OPENAI_MODEL'],
  })
  .refine((c) => c.VIDEO_PROVIDER !== 'daily' || c.DAILY_API_KEY, {
    message: 'VIDEO_PROVIDER=daily needs DAILY_API_KEY',
    path: ['VIDEO_PROVIDER'],
  });

export type Config = z.infer<typeof EnvSchema>;

/**
 * Validates configuration once at startup. The server refuses to boot with
 * missing or malformed config instead of failing later on first use.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid configuration:\n${problems}\nSee apps/api/.env.example`);
  }
  return result.data;
}
