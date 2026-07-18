import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

// Rollback da ULTIMA migration aplicada (drizzle-kit nao gera down).
// Executa drizzle/down/<tag>.sql e remove o registro do journal do banco,
// tudo em uma transacao — meio-rollback nao existe.

interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}

interface Journal {
  entries: JournalEntry[];
}

const migrationDatabaseUrl =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';

async function migrateDown(): Promise<void> {
  const drizzleDir = join(__dirname, '..', 'drizzle');
  const journal = JSON.parse(
    readFileSync(join(drizzleDir, 'meta', '_journal.json'), 'utf8'),
  ) as Journal;

  if (journal.entries.length === 0) {
    throw new Error('Journal vazio: nenhuma migration conhecida.');
  }
  const last = journal.entries.reduce((a, b) => (a.idx > b.idx ? a : b));

  const downSql = readFileSync(
    join(drizzleDir, 'down', `${last.tag}.sql`),
    'utf8',
  );
  const statements = downSql
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const client = new Client({ connectionString: migrationDatabaseUrl });
  await client.connect();
  try {
    const { rows } = await client.query<{ id: number; created_at: string }>(
      'SELECT id, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at DESC, id DESC LIMIT 1',
    );
    if (rows.length === 0) {
      throw new Error(
        'Nenhuma migration aplicada no banco: nada para reverter.',
      );
    }
    const applied = rows[0];
    if (Number(applied.created_at) !== last.when) {
      throw new Error(
        `Divergencia: ultima migration do banco (created_at=${applied.created_at}) ` +
          `nao corresponde a ultima do journal (${last.tag}, when=${last.when}). Abortando.`,
      );
    }

    await client.query('BEGIN');
    for (const statement of statements) {
      await client.query(statement);
    }
    await client.query(
      'DELETE FROM drizzle.__drizzle_migrations WHERE id = $1',
      [applied.id],
    );
    await client.query('COMMIT');
    console.log(
      `Rollback aplicado: ${last.tag} (${statements.length} statements).`,
    );
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

migrateDown().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
