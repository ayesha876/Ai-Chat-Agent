/**
 * Database connection check: connect, run SELECT 1, disconnect.
 * Never prints DATABASE_URL or the password; any error text is redacted first.
 * Run with: npx tsx scripts/db-check.ts
 */
import dotenv from 'dotenv';
import pg from 'pg';

dotenv.config({ quiet: true });

const url = process.env.DATABASE_URL ?? '';

/** Removes the full URL and the password (raw and decoded) from any text. */
function redact(text: string): string {
  let out = text;
  const secrets = [url];
  try {
    const parsed = new URL(url);
    if (parsed.password) secrets.push(parsed.password, decodeURIComponent(parsed.password));
  } catch {
    // Unparseable URL: only the full string is redacted.
  }
  for (const s of secrets.filter((x) => x.length > 0)) out = out.split(s).join('***');
  return out;
}

function describeUrl(): string {
  try {
    const u = new URL(url);
    return `host=${u.hostname} port=${u.port || '(default)'} user=${u.username} db=${u.pathname.slice(1)}`;
  } catch {
    return 'DATABASE_URL is not a valid URL (often a password with unencoded special characters like @ # / ? %)';
  }
}

async function main(): Promise<void> {
  if (!url) throw new Error('DATABASE_URL is empty in .env');
  console.log(`Target: ${describeUrl()}`);

  const client = new pg.Client({
    connectionString: url,
    ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 10_000,
  });
  await client.connect();
  try {
    const res = await client.query<{ ok: number }>('SELECT 1 AS ok');
    console.log(`Connected. SELECT 1 returned ${res.rows[0]?.ok}`);
  } finally {
    await client.end();
    console.log('Disconnected.');
  }
}

main().catch((err: Error & { code?: string }) => {
  console.error(`Connection FAILED${err.code ? ` [${err.code}]` : ''}: ${redact(err.message)}`);
  process.exitCode = 1;
});
