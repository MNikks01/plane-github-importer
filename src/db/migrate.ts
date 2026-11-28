import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Db } from './index.js';

// Migrations ship as .sql next to the source; dist/ builds resolve back to src/.
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)).replace(`${path.sep}dist${path.sep}`, path.sep), 'migrations');

export async function migrate(db: Db): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  // One transaction under an advisory lock: API and worker containers can boot at the same time.
  return db.tx(async (q) => {
    await q.query('SELECT pg_advisory_xact_lock(727275)');
    await q.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await q.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const applied: string[] = [];
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(path.join(dir, file), 'utf8');
      // Split on statement terminators; migrations contain no functions or DO blocks.
      for (const stmt of sql.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) await q.query(stmt);
      await q.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      applied.push(file);
    }
    return applied;
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { createDb } = await import('./index.js');
  const { loadConfig } = await import('../config.js');
  const db = createDb(loadConfig().DATABASE_URL);
  console.log('applied:', await migrate(db));
  await db.close();
}
