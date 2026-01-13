import './env.js';
import { z } from 'zod';

/**
 * Validated configuration module. The app refuses to start with a clear
 * message if required env is missing or malformed — no silent defaults for
 * anything that would cause a hard-to-diagnose runtime failure later.
 */
const EnvSchema = z.object({
  // 'test' is accepted (vitest sets it) and behaves like 'local'.
  NODE_ENV: z.enum(['local', 'staging', 'production', 'test']).default('local'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  DATABASE_URL: z.string().url().or(z.string().startsWith('postgres')),

  PORT: z.coerce.number().int().positive().default(8787),

  ANTHROPIC_API_KEY: z.string().optional().default(''),
  MODEL_ID: z.string().min(1).default('claude-opus-4-8'),
  MODEL_FALLBACK_ID: z.string().min(1).default('claude-sonnet-5'),

  INGESTION_JOB_TOKEN_BUDGET: z.coerce.number().int().positive().default(200_000),
  INGESTION_CONFIDENCE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.75),

  AUTH_SECRET: z.string().min(8, 'AUTH_SECRET must be at least 8 chars'),

  NOTIFICATION_PROVIDER: z.enum(['console', 'twilio', 'email']).default('console'),
});

export type AppConfig = {
  env: 'local' | 'staging' | 'production' | 'test';
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  databaseUrl: string;
  port: number;
  llm: {
    apiKey: string;
    /** True when a real key is present; otherwise the deterministic stub model runs. */
    live: boolean;
    modelId: string;
    fallbackModelId: string;
  };
  ingestion: {
    jobTokenBudget: number;
    confidenceThreshold: number;
  };
  authSecret: string;
  notificationProvider: 'console' | 'twilio' | 'email';
};

function build(): AppConfig {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    // Fail loud and early. This is the intended behavior for a misconfigured deploy.
    // eslint-disable-next-line no-console -- fail-loud on misconfig is intentional
    console.error(
      `\nInvalid configuration. The application cannot start.\n${issues}\n\n` +
        `Copy .env.example to .env and fill in the required values.\n`,
    );
    process.exit(1);
  }
  const e = parsed.data;
  return {
    env: e.NODE_ENV,
    logLevel: e.LOG_LEVEL,
    databaseUrl: e.DATABASE_URL,
    port: e.PORT,
    llm: {
      apiKey: e.ANTHROPIC_API_KEY,
      live: e.ANTHROPIC_API_KEY.trim().length > 0,
      modelId: e.MODEL_ID,
      fallbackModelId: e.MODEL_FALLBACK_ID,
    },
    ingestion: {
      jobTokenBudget: e.INGESTION_JOB_TOKEN_BUDGET,
      confidenceThreshold: e.INGESTION_CONFIDENCE_THRESHOLD,
    },
    authSecret: e.AUTH_SECRET,
    notificationProvider: e.NOTIFICATION_PROVIDER,
  };
}

export const config: AppConfig = build();
