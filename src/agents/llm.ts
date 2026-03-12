import Anthropic from '@anthropic-ai/sdk';
import { config } from '../config/index.js';
import { logger } from '../lib/logger.js';
import { pool } from '../db/pool.js';

/**
 * LLM client wrapper. Provides:
 *  - structured output validated against a JSON schema
 *  - a configured provider fallback (primary -> fallback) so a single-provider
 *    outage degrades rather than downs the system
 *  - per-run token/cost tracking rolled up into llm_usage_daily
 *  - timeout + safe-retry classification
 *  - a deterministic OFFLINE STUB so the whole system runs end to end with no
 *    API key (used for local dev, CI, and evals-without-cost).
 *
 * Model ids come from config, never hardcoded in agent files.
 */

export interface LlmRunResult<T> {
  data: T;
  usage: { inputTokens: number; outputTokens: number };
  model: string;
}

export type StubHandler = (params: {
  system: string;
  user: string;
}) => unknown;

let client: Anthropic | null = null;
function getClient(): Anthropic {
  if (!client) client = new Anthropic({ apiKey: config.llm.apiKey });
  return client;
}

async function recordUsage(agent: string, inputTokens: number, outputTokens: number): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  await pool.query(
    `INSERT INTO llm_usage_daily(day, agent, input_tokens, output_tokens, run_count)
     VALUES ($1,$2,$3,$4,1)
     ON CONFLICT (day, agent) DO UPDATE SET
       input_tokens = llm_usage_daily.input_tokens + EXCLUDED.input_tokens,
       output_tokens = llm_usage_daily.output_tokens + EXCLUDED.output_tokens,
       run_count = llm_usage_daily.run_count + 1`,
    [day, agent, inputTokens, outputTokens],
  );
}

/**
 * Run a structured-output completion. When live=false or no API key, invokes
 * the provided deterministic stub instead of the network — same return shape,
 * so callers are model-agnostic.
 */
export async function runStructured<T>(opts: {
  agent: string;
  system: string;
  user: string;
  /** JSON schema the model output must conform to. */
  schema: Record<string, unknown>;
  /** Deterministic offline handler; required so the system runs without a key. */
  stub: StubHandler;
  maxTokens?: number;
  correlationId?: string;
}): Promise<LlmRunResult<T>> {
  const log = logger.child({ agent: opts.agent, correlationId: opts.correlationId });

  if (!config.llm.live) {
    const data = opts.stub({ system: opts.system, user: opts.user }) as T;
    // Approximate token accounting for the offline path so cost dashboards and
    // job budgets still move.
    const inputTokens = Math.ceil((opts.system.length + opts.user.length) / 4);
    const outputTokens = Math.ceil(JSON.stringify(data).length / 4);
    await recordUsage(opts.agent, inputTokens, outputTokens);
    log.debug({ mode: 'stub', inputTokens, outputTokens }, 'llm stub run');
    return { data, usage: { inputTokens, outputTokens }, model: 'offline-stub' };
  }

  const models = [config.llm.modelId, config.llm.fallbackModelId];
  let lastErr: unknown;
  for (const model of models) {
    try {
      // output_config is newer than the installed SDK's request types; the API
      // accepts it. Cast to reach the parameter without loosening the SDK.
      const resp = await getClient().messages.create({
        model,
        max_tokens: opts.maxTokens ?? 4096,
        system: opts.system,
        messages: [{ role: 'user', content: opts.user }],
        output_config: { format: { type: 'json_schema', schema: opts.schema } },
      } as unknown as Anthropic.MessageCreateParamsNonStreaming);
      const textBlock = resp.content.find((b): b is Anthropic.TextBlock => b.type === 'text');
      const data = JSON.parse(textBlock?.text ?? '{}') as T;
      const usage = {
        inputTokens: resp.usage.input_tokens,
        outputTokens: resp.usage.output_tokens,
      };
      await recordUsage(opts.agent, usage.inputTokens, usage.outputTokens);
      log.info({ model, usage }, 'llm run');
      return { data, usage, model };
    } catch (err) {
      lastErr = err;
      const retryable = isRetryable(err);
      log.warn({ model, retryable, err: String(err) }, 'llm call failed');
      if (!retryable) break;
      // else fall through to fallback model
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('LLM call failed');
}

function isRetryable(err: unknown): boolean {
  if (err instanceof Anthropic.APIError) {
    const status = err.status ?? 0;
    return status === 429 || status >= 500;
  }
  // network errors are retryable
  return err instanceof Error && /econn|timeout|network/i.test(err.message);
}
