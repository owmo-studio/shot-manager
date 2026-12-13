import { createServer } from './app'

const token = process.env.SHOT_MANAGER_TOKEN
if (!token || !process.parentPort) throw new Error('Backend must be started by Shot Manager')

const server = createServer(token, (change) => {
  process.parentPort?.postMessage({ type: 'shots:changed', change })
}, process.env.SHOT_MANAGER_THUMBNAIL_CACHE, process.env.SHOT_MANAGER_FINGERPRINT_DIRECTORY, process.env.SHOT_MANAGER_ORGANIZATION_FILE, process.env.SHOT_MANAGER_CONFIGURATION_FILE, status => {
  process.parentPort?.postMessage({ type: 'ingestion:changed', status })
}, change => {
  process.parentPort?.postMessage({ type: 'library:changed', change })
}, (operation, message, shot, shotId) => process.parentPort?.postMessage({ type: 'diagnostic', operation, message, shot, shotId }),
change => process.parentPort?.postMessage({ type: 'library:reprocess-progress', change }))
let stopping = false

async function shutdown() {
  if (stopping) return
  stopping = true
  const started = Date.now()
  // A request in flight at shutdown can finish after the HTTP server's idle
  // connection sweep, leaving Clear Cache waiting for the keep-alive timeout.
  const drain = setInterval(() => server.server.closeIdleConnections(), 250)
  drain.unref()
  try { await server.close() }
  finally { clearInterval(drain) }
  server.log.info({ ms: Date.now() - started }, 'Backend shutdown finished')
  process.exit(0)
}

process.parentPort.on('message', ({ data }) => {
  if (data === 'shutdown') void shutdown()
})
process.on('SIGTERM', () => void shutdown())
process.on('SIGINT', () => void shutdown())

server.listen({ host: '127.0.0.1', port: 0 }).then((url) => {
  process.parentPort?.postMessage({ type: 'ready', url })
}).catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
