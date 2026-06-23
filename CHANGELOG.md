# Changelog

## 0.1.0 — initial build

Phase 0 — scaffold
- Validated config module (refuses to start on missing/invalid env), dependency-free `.env` loader, pino structured logging with correlation ids, pg pool with numeric-safe type parsing and transaction helper.

Phase 1 — data & fixtures
- Full schema migration: 20 tables, append-only `events` trigger, numeric money + timestamptz, soft deletes, optimistic-concurrency version columns, pgvector + pg_trgm.
- Forward-only migration runner (idempotent).
- Idempotent seed: ~200 SKUs across 6 categories with variants + embeddings, one user per role, 3 demo projects; refuses production without `--force`.
- Fixtures with injected errors: clean CSV, messy CSV (inches, `$1,899.00`, missing lead times, mojibake, duplicate), JSON dump (conflicting price), 5 HTML snapshots (one adversarial), 3 PDF spec sheets (cross-source price conflict).
- Real auth: scrypt password hashing, HMAC session tokens, three roles.
- NotificationProvider interface with console default; idempotent sends.

Phase 2 — ingestion
- Pipeline: sanitize (injection defense) → LLM extraction (schema-validated) → deterministic normalize → deterministic validate (cross-field sanity) → dedupe (pg_trgm + pgvector) → confidence → route.
- Idempotency keys, dead-lettering per record, per-job token budget, append-to-events on every write.
- Postgres job queue: SKIP LOCKED claim, backoff+jitter retry, dead-letter, replay.
- Review store: FOR UPDATE SKIP LOCKED claim, optimistic-concurrency approval, corrections_log on edits.

Phase 3 — design agent
- Stage 1 SQL hard-constraint filter (dimensions/budget/stock/excluded materials) — model never sees violating products.
- Stage 2 pgvector style ranking. Stage 3 composition with per-item rationale + alternatives.
- Guardrail: re-check against candidate pools, auto-retry once, fail gracefully; empty proposals rejected.

Phase 4 — project agent
- Proposal → project with scope items, budget lines, vendor-grouped draft POs.
- Approval-gated PO submission persisted in Postgres (restart-survivable), role-gated, separation of duties (approver ≠ requester); budget commit on approval.
- Grounded Q&A (DB reads only; refuses nonexistent projects). Idempotent per-period digests.

Server / worker / UI
- Hono API with auth+role middleware, health checks, correlation-id logging, graceful shutdown, static web UI (design chat / review queue / project dashboard).
- Queue worker with restart-survival and idempotent handlers.

Tests & evals
- 47 tests: unit (normalize/validate/sanitize/embedding/auth) + integration against real Postgres (full ingestion run, injection resistance, cross-field validation, duplicate-delivery idempotency, restart-survival approvals, separation of duties, concurrent-reviewer SKIP LOCKED, optimistic-concurrency conflict).
- Eval suites: ingestion (60+ field checks over a gold set; injection resistance hard gate), design (100% constraint-satisfaction gate, budget adherence, graceful failure), project (Q&A factuality + refusal-on-missing). Dated report + diff in `/reports`.
- Eval loop caught and fixed 4 real parser bugs (CSV inch-mark quoting, lead-time field alias, category coercion order, table depth floor for consoles).

Docs & CI
- README (architecture diagram, data model, decisions/tradeoffs), RUNBOOK, docker-compose (Postgres+pgvector, MinIO), GitHub Actions CI (typecheck, lint, migrate, tests against PG service container, eval gate, npm audit).
