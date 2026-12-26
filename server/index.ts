import { config } from './config'
import { closeDb, migrate } from './db'
import { buildApi } from './api'
import { ensureBootstrapKeys } from './keys'
import { ensureBootstrapEndpoint } from './webhooks'
import { startBackgroundLoops } from './watcher'

await migrate()

await ensureBootstrapKeys()
await ensureBootstrapEndpoint()

const app = buildApi()
const server = Bun.serve({ port: config.port, fetch: app.fetch, idleTimeout: 60 })
const stopLoops = startBackgroundLoops()

console.log(
  `[arcpay] listening on :${config.port} network=${config.network} mode=${config.mode} ` +
    `addressMode=${config.addressMode} chains=${config.chains.map((c) => `${c.key}:${c.chainId}`).join(',')}`,
)
if (config.adminPassword) {
  console.log(`[arcpay] wallet settings: ${config.publicBaseUrl}/settings`)
} else {
  console.log('[arcpay] wallet settings disabled: set ADMIN_PASSWORD (8+ chars) and open /settings to create API keys')
}

async function shutdown(): Promise<void> {
  stopLoops()
  server.stop()
  await closeDb().catch(() => {})
  process.exit(0)
}

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
