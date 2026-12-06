import { closeDb, migrate } from './db'

await migrate()
console.log('[migrate] schema applied')
await closeDb()
