# RUNBOOK — furnish-agents

Operational procedures for running and maintaining the platform.

## Deploy and rollback

- **Staging** deploys automatically on merge to `main`: build image → run migrations (forward-only, expand/contract, before the new version takes traffic) → deploy behind `/readyz` → a failed health check rolls back to the previous image.
- **Production** is a manual promotion of a staging-verified build (same image, migrations already applied on staging schema-compatibly). Never run un-reviewed migrations against production.
- **Rollback**: redeploy the previous image tag. Because migrations are expand/contract, the prior version runs against the new schema. If a migration must be reverted, write a new forward migration — never edit an applied one.

## Health checks

- `GET /healthz` — process is up.
- `GET /readyz` — DB reachable; returns notification provider and LLM mode. CD and the load balancer use these.

## Environment configuration

Config is validated at startup ([`src/config/index.ts`](src/config/index.ts)); the app refuses to boot on missing/invalid values. Secrets come from the deploy target's secret store in staging/production, `.env` locally. Required: `DATABASE_URL`, `AUTH_SECRET`. Optional: `ANTHROPIC_API_KEY` (+ `MODEL_ID`, `MODEL_FALLBACK_ID`) to use the live model; without it the deterministic stub runs.

## Restore the database from backup

Managed Postgres ([PG_HOST]) has automated daily backups + PITR. To restore:

1. Identify the recovery target time.
2. Provision a PITR restore of the cluster to that time.
3. Point `DATABASE_URL` at the restored cluster (or promote it).
4. Run `npm run smoke` against the environment to confirm read paths.

**Last tested restore:** _record the date here each time you rehearse it. A backup you have not restored is not a backup._

## Drain / replay the dead-letter queue

Jobs that exhaust `max_attempts` land in `status='dead_letter'` on the `jobs` table and are visible via `GET /api/queue/:name/depth` (admin).

```sql
-- inspect
SELECT id, queue, attempts, last_error FROM jobs WHERE status='dead_letter';
```

To replay after fixing the root cause, use the queue helper:

```ts
import { replayDeadLetters } from './src/lib/queue.js';
await replayDeadLetters('ingestion');   // resets to queued, attempts=0
```

## Rotate secrets

- **AUTH_SECRET**: rotating invalidates all existing session tokens (users re-login). Roll it in the secret store, redeploy. For zero-downtime, support two secrets transiently (accept old, sign new) — not implemented here; a brief re-login is acceptable.
- **ANTHROPIC_API_KEY / DB credentials**: update the secret store and redeploy; the pool reconnects with new credentials on restart.

## Alerts and responses

Wire these to the notification provider + [ALERT_CHANNEL]. Response per alert:

| Alert | Response |
| --- | --- |
| Ingestion dead-letter | Inspect `jobs`/`ingestion_records` for the error; fix root cause; `replayDeadLetters`. |
| Guardrail violation (design) | A constraint-violating proposal was blocked — check `events` `design_guardrail_failed`; usually a data/threshold issue, not user-facing. |
| Model fallback engaged | Primary provider degraded; confirm fallback is serving; check provider status. |
| Daily LLM spend over budget | Inspect `llm_usage_daily`; a runaway job pauses itself (`budget_exceeded`) — find and fix it. |
| Queue depth over threshold | Scale workers or investigate a stuck handler. |
| Failed notification delivery | `notifications.status='failed'` with `error`; retry after fixing the provider. |

## Raise / lower confidence thresholds per vendor

Routing to review vs auto-approve is governed by `vendors.confidence_threshold` (per vendor, data not code):

```sql
UPDATE vendors SET confidence_threshold = 0.85 WHERE name = 'Nordic House';
```

Higher = more records go to human review (safer, slower). Lower = more auto-approval (faster, riskier). Watch `corrections_log` volume after a change — rising corrections mean the threshold is too low.

## Growing the eval gold set from real corrections

Reviewer edits are captured in `corrections_log`. Periodically export confirmed corrections into the ingestion gold set so the eval suite grows from real reviewer labor, and re-baseline thresholds. `npm run evals` writes a dated report to `/reports` with a diff vs the previous run so regressions are visible in CI.
