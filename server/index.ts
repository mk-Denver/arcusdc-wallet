import { config } from './config'
import { closeDb, migrate } from './db'
import { buildApi } from './api'
import { ensureBootstrapKeys } from './keys'
import { ensureBootstrapEndpoint } from './webhooks'
import { startBackgroundLoops } from './watcher'

await migrate()

const keys = await ensureBootstrapKeys()
await ensureBootstrapEndpoint()

const app = buildApi()
const server = Bun.serve({ port: config.port, fetch: app.fetch, idleTimeout: 60 })
const stopLoops = startBackgroundLoops()

console.log(
  `[arcpay] listening on :${config.port} network=${config.network} mode=${config.mode} ` +
    `addressMode=${config.addressMode} chains=${config.chains.map((c) => c.chainId).join(',')}`,
)
if (keys.generated) {
  console.log(`[arcpay] first run: generated API keys at ${keys.credentialsFile} — move them into SECRET_KEY / PUBLISHABLE_KEY and delete the file`)
}

async function shutdown(): Promise<void> {
  stopLoops()
  server.stop()
  await closeDb().catch(() => {})
  process.exit(0)
}

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
