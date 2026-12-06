import { SQL } from 'bun'
import { config } from './config'

/** Single shared Postgres pool (Bun's native client). */
export const sql = new SQL(config.databaseUrl, { max: 10, idleTimeout: 30, connectionTimeout: 30 })

/** Run the schema against the configured database. Idempotent. */
export async function migrate(): Promise<void> {
  const text = await Bun.file(new URL('./schema.sql', import.meta.url)).text()
  const cleaned = text.replace(/^\s*--.*$/gm, '')
  const statements = cleaned
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0)
  for (const statement of statements) {
    await sql.unsafe(statement)
  }
}

export async function closeDb(): Promise<void> {
  await sql.close()
}
