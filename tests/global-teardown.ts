import { pool } from '../src/db/pool.js';

// Close the shared pool once, after all test files complete. Integration test
// files share the singleton pool (fileParallelism is off), so per-file teardown
// would close it out from under later files.
export default async function teardown(): Promise<void> {
  await pool.end();
}
