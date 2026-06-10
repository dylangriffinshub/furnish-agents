// Load .env before any module that reads config. Vitest runs this via
// test.setupFiles so config validation passes in the test process.
import '../src/config/env.js';

// Provide safe fallbacks if .env is absent (e.g. CI without a checked-in file).
process.env.AUTH_SECRET ??= 'test-secret-at-least-8-chars';
process.env.DATABASE_URL ??= 'postgres://administrator@localhost:5432/furnish_agents';
process.env.NODE_ENV ??= 'local';
