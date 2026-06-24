# PLAN.md — furnish-agents

The implementation plan this build follows. Kept in-repo per the brief's working rules.

## File tree (as built)

```
furnish-agents/
  src/
    config/         env loader + validated config module
    db/             pool, migrate runner, migrations/*.sql, seed
    lib/            logger, schemas (zod), embedding, auth, events, queue
    agents/         llm client (structured output + fallback + offline stub)
    ingestion/      sanitize, extract, normalize, validate, dedupe, pipeline,
                    review, fixtures, run-fixtures
    design/         agent (filter -> rank -> compose + guardrail)
    project/        agent (proposal->project, approvals, Q&A, digests)
    notifications/  provider interface + console impl
    server/         Hono app + auth/role middleware
    worker/         queue worker
    evals/          gold set + ingestion/design/project suites + runner
    scripts/        smoke test
  fixtures/         clean/messy CSV, JSON dump, HTML snapshots, PDF spec text
  tests/            unit + integration (vitest)
  web/              minimal 3-view UI
  reports/          dated eval reports (committed)
  docker-compose.yml  .github/workflows/ci.yml  README  RUNBOOK  CHANGELOG
```

## Data model

See [`src/db/migrations/001_init.sql`](src/db/migrations/001_init.sql) for exact DDL. Tables: `users`, `vendors`, `products`, `product_variants`, `product_embeddings` (vector(64)), `ingestion_jobs`, `ingestion_records`, `review_queue`, `corrections_log`, `projects`, `scope_items`, `budget_lines`, `design_proposals`, `purchase_orders`, `po_lines`, `approvals`, `notifications`, `events` (append-only), `llm_usage_daily`, `jobs`.

## Agents / tools / workflows and their schemas

- **Ingestion workflow** (agent step = extraction): `sanitize → extract (CanonicalProduct-ish) → normalize → validate → dedupe → route`. Schemas: `CanonicalProductSchema`, `ConfidenceSchema` ([`src/lib/schemas.ts`](src/lib/schemas.ts)).
- **Design agent**: `candidatesForSlot` (SQL) → pgvector rank → `compose` (LLM/stub) → `checkHardConstraints`. Schemas: `DesignRequestSchema`, `DesignProposalSchema`.
- **Project agent**: `createProjectFromProposal`, `requestPurchaseOrderApproval`, `decideApproval`, `answerProjectQuestion`, `sendProjectDigest`.
- **LLM client**: `runStructured<T>({ system, user, schema, stub })` — structured output with provider fallback and offline stub.

## Eval plan

- Ingestion: hand-labeled gold set over fixtures; field precision, unit-normalization accuracy, validation accuracy, injection-resistance pass/fail (hard gate).
- Design: constraint-satisfaction (100% gate), budget adherence, coherence proxy, graceful-failure on infeasible requests.
- Project: Q&A factuality vs DB ground truth + refusal-on-missing.
- Runner writes a dated `/reports/eval-YYYY-MM-DD.md` with a diff vs the previous run; exits non-zero on breach to gate CI.

## Top 5 risks and mitigations

1. **Prompt injection via vendor data** → sanitize before any prompt; injection-flagged records never auto-approve; hard eval gate + integration test.
2. **Duplicate / double-processed records** → idempotency key (content hash + vendor + source id) with a unique index; duplicate-delivery integration test asserts zero new rows.
3. **A constraint-violating design reaching the user** → hard constraints enforced in SQL (model never sees violators) + a guardrail that re-checks and fails gracefully; design eval gates satisfaction at 100%.
4. **Lost work on restart / crash** → Postgres job queue (SKIP LOCKED, retry, dead-letter) and DB-persisted approvals; restart-survival integration test.
5. **Unbounded LLM cost** → per-job token budget that pauses a runaway job (`budget_exceeded`); daily usage rollup for alerting.
