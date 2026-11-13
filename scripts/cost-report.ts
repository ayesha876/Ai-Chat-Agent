/**
 * Message cost report (Phase 7): today and this month (admin.timezone in rules.yaml) from the
 * message_costs table. Same text as the owner's `cost` command.
 * Run: npx tsx scripts/cost-report.ts          (DB_SCHEMA from .env, default public)
 */
const { buildCostReport } = await import('../src/core/costTracking.js');
const { pool } = await import('../src/db/pool.js');

try {
  console.log(await buildCostReport());
} catch (err) {
  console.error(`Cost report failed: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
