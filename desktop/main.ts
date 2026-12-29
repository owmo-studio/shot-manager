import type { ViewingLut } from '../shared/viewing'
import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, session, shell, utilityProcess } from 'electron'
import type { IpcMainInvokeEvent, UtilityProcess } from 'electron'
import { randomBytes } from 'node:crypto'
import { SessionDiagnostics } from './diagnostics'
import type { IngestStatus } from '../shared/ingestion'
import { isWorkQueue, workerSetupInstructions } from '../shared/ingestion'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { mkdir, open, readFile, realpath, unlink } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import type { LibraryLocation } from '../server/library'
import { inspectLibrary } from '../server/library'
import { assertCacheReady, cacheFiles, cacheInventory, clearSelectedCache, managedCacheDirectory, prepareLibraryCache } from '../server/cacheFiles'
import type { CacheSelection } from '../server/cacheFiles'
import { readConfiguration, saveConfiguration } from './configuration'
import { validateOptionRemovals, validateOrganizationAction } from '../shared/organization'
import type { ExportPrimary, OrganizationAction } from '../shared/organization'
import { DebouncedWrites, RetainedWrites, WriteQueue } from './writeQueue'
import { createMenuBarIcon, installApplicationMenu } from './menu'
import { isConnectionFailure, requestBackend } from './backendRequest'
import { AppError, errorDetails } from '../shared/errors'
import type { ApplicationStatus, BackendHealth, BackendStatus } from '../shared/desktop'
import type { ShotCollection, WorkspaceRestore } from '../shared/shots'
import { exportContents, type ExportContents } from '../shared/sync'

// This editor plays file audio and never records audio input.
app.commandLine.appendSwitch('disable-audio-input')

// Keep Electron's existing profile path when changing its display name.
const profilePath = app.getPath('userData')
const lutDirectory = app.isPackaged
  ? join(profilePath, 'Resources', 'LUT')
  : join(app.getAppPath(), 'resources', 'luts')
// The warning can be pasted into Terminal even if the app or profile path contains shell metacharacters.
const shellQuote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'"
const setupScript = app.isPackaged
  ? join(process.resourcesPath, 'setup-resources.py')
  : join(app.getAppPath(), 'scripts', 'setup-resources.py')
const whisperxScript = join(dirname(setupScript), 'whisperx-transcribe.py')
const standardProfile = join(app.getPath('home'), 'Library', 'Application Support', 'shot-manager')
const setupDestination = app.isPackaged && profilePath === standardProfile ? '--installed'
  : '--destination ' + shellQuote(dirname(lutDirectory))
const workerSetupArgs = shellQuote(setupScript) + ' worker ' + setupDestination
app.setName('Shot Manager')
app.setPath('userData', profilePath)

let mainWindow: BrowserWindow | null = null
let menuBar: ReturnType<typeof createMenuBarIcon> | undefined
const SHOT_ID = /^[a-f0-9]{64}$/
let diagnosticsWindow: BrowserWindow | null = null
let diagnosticNotice: ReturnType<typeof setImmediate> | undefined
const diagnostics = new SessionDiagnostics(() => {
  if (!diagnosticNotice) diagnosticNotice = setImmediate(() => {
    diagnosticNotice = undefined
    diagnosticsWindow?.webContents.send('diagnostics:changed')
    mainWindow?.webContents.send('diagnostics:changed')
  })
})
let lastStatusIssue = ''
let backend: UtilityProcess | null = null
let backendURL: string | null = null
let backendState: 'starting' | 'unavailable' = 'starting'
let restartingBackend = false
let quitting = false
// Each quit step and how long it took. A slow quit is saved and shown in Session diagnostics on the next launch,
// because a packaged app has nowhere else to show it.
const quitPhases: string[] = []
const lastQuitFile = () => join(app.getPath('userData'), 'last-quit.json')
const SLOW_QUIT_MS = 3000
function saveQuitTiming(totalMs: number, timedOut: boolean) {
  try { writeFileSync(lastQuitFile(), JSON.stringify({ at: new Date().toISOString(), totalMs, timedOut, phases: quitPhases })) }
  catch (error) { console.warn('Could not save quit timing', error) }
}
async function reportLastQuit() {
  let saved: unknown
  try { saved = JSON.parse(await readFile(lastQuitFile(), 'utf8')) } catch { return }
  await unlink(lastQuitFile()).catch(() => undefined)
  if (typeof saved !== 'object' || saved === null || !('totalMs' in saved) || typeof saved.totalMs !== 'number') return
  const timedOut = 'timedOut' in saved && saved.timedOut === true
  if (saved.totalMs < SLOW_QUIT_MS && !timedOut) return
  const phases = 'phases' in saved && Array.isArray(saved.phases) ? saved.phases.filter((phase): phase is string => typeof phase === 'string').slice(0, 40) : []
  diagnostics.record('Slow quit', `The last quit took ${(saved.totalMs / 1000).toFixed(1)} s${timedOut ? ' and the backend was stopped after 10 s' : ''}. ${phases.join('; ')}`)
}
let shutdownComplete = false
const token = randomBytes(32).toString('hex')
let choosingSource = false
let choosingLibrary = false
const organizationWrites = new WriteQueue()
const draftWrites = new RetainedWrites(organizationWrites, publishSaveStatus)
const textWrites = new DebouncedWrites(draftWrites, 500)
let backendStopping = false

function publishSaveStatus() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('organization:save-status', {
    ...draftWrites.status(), closing: quitting, shutdownPhase: backendStopping ? 'backend' : 'saving'
  })
}

async function flushDrafts() {
  await textWrites.flush()
  await draftWrites.drain()
}

async function assertSourceAddingReady() {
  const status = await backendRequest<ApplicationStatus>('/api/application-status')
  if (status.level === 'error') throw new Error(`${status.message}. Resolve this issue before adding shots.`)
}

async function managedCacheLocation() {
  const parent = await realpath(app.getPath('userData'))
  const root = join(parent, managedCacheDirectory)
  const location = await inspectLibrary(parent)
  return { parent, root, mount: location.mount }
}
const pendingIPC = new Set<Promise<unknown>>()
const mediaShutdown = new AbortController()
let viewShutdown = new AbortController()

function handle(channel: string, listener: Parameters<typeof ipcMain.handle>[1]) {
  ipcMain.handle(channel, (event, ...args) => {
    // Calls already accepted are drained; late renderer calls must not restart work.
    if (quitting) return { ok: false, error: errorDetails(new AppError('The app is closing.', 'APP_CLOSING')) }
    const request = Promise.resolve().then(() => listener(event, ...args))
    pendingIPC.add(request)
    return request.then(value => {
      if (channel === 'shots:list') diagnostics.check(channel)
      return { ok: true, value }
    }, error => {
      const details = errorDetails(error)
      if (!quitting && details.code !== 'APP_CLOSING' && details.code !== 'BACKEND_STARTING' && event.sender === mainWindow?.webContents) {
        if (channel === 'shots:list') diagnostics.check(channel, details.message, isConnectionFailure(error))
        else if (!(channel === 'library:reprocess-review' && details.code === 'SHOT_IN_USE')) diagnostics.record(channel, details.message)
      }
      return { ok: false, error: details }
    })
      .finally(() => pendingIPC.delete(request))
  })
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'shot-media', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true } }
])

async function backendRequest<T = unknown>(path: string, options: RequestInit = {}) {
  if (restartingBackend || (!backendURL && backendState === 'starting')) throw new AppError('Starting backend…', 'BACKEND_STARTING')
  const url = backendURL
  try { return await requestBackend<T>(url, token, path, options) }
  catch (error) {
    if (isConnectionFailure(error) && (restartingBackend || (backendURL && url !== backendURL)))
      throw new AppError('Backend restarted during the read.', 'BACKEND_STARTING')
    throw error
  }
}

// Only renderer reads and refreshes may be abandoned. Accepted writes still drain on quit.
async function viewRequest<T = unknown>(path: string, options: RequestInit = {}) {
  const { signal } = viewShutdown
  signal.throwIfAborted()
  try { return await backendRequest<T>(path, { ...options, signal }) }
  catch (error) { signal.throwIfAborted(); throw error }
}

function requireMainWindow(event: IpcMainInvokeEvent): BrowserWindow {
  if (!mainWindow || event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame) {
    throw new Error('Untrusted sender')
  }
  return mainWindow
}

let cacheRefreshDeferred = false

async function startBackend(): Promise<void> {
  const configurationPath = join(app.getPath('userData'), 'configuration.json')
  const cache = await managedCacheLocation()
  const storage = cacheFiles(cache.root)
  await assertCacheReady(cache.parent, storage.root, cache.mount)
  await prepareLibraryCache(storage.root)
  backendState = 'starting'
  backend = utilityProcess.fork(join(__dirname, 'backend.cjs'), [], {
    serviceName: 'Shot Manager Backend',
    env: { ...process.env, SHOT_MANAGER_TOKEN: token, SHOT_MANAGER_DEFER_LIBRARY: cacheRefreshDeferred ? '1' : '0',
      // Finder does not inherit the shell PATH that finds Homebrew media tools.
      PATH: [...new Set([...(process.env.PATH ?? '').split(':'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].filter(Boolean))].join(':'),
      SHOT_MANAGER_THUMBNAIL_CACHE: storage.thumbnails, SHOT_MANAGER_FINGERPRINT_DIRECTORY: storage.fingerprints,
      SHOT_MANAGER_ORGANIZATION_FILE: storage.metadata, SHOT_MANAGER_CACHE_ROOT: storage.root,
      SHOT_MANAGER_CACHE_PARENT: cache.parent, SHOT_MANAGER_CACHE_MOUNT: cache.mount,
      SHOT_MANAGER_SETUP_SCRIPT: setupScript, SHOT_MANAGER_WORKER_SETUP_ARGS: workerSetupArgs,
      SHOT_MANAGER_CONFIGURATION_FILE: configurationPath, SHOT_MANAGER_LUT_DIRECTORY: lutDirectory,
      SHOT_MANAGER_FALLBACK_LUT_DIRECTORY: app.isPackaged ? '' : join(profilePath, 'Resources', 'LUT'),
      SHOT_MANAGER_OLLAMA_MODELS: join(dirname(lutDirectory), 'Ollama'),
      SHOT_MANAGER_WHISPERX_HOME: process.env.SHOT_MANAGER_WHISPERX_HOME ?? join(dirname(lutDirectory), 'WhisperX'),
      SHOT_MANAGER_WHISPERX_SCRIPT: whisperxScript }
  })
  const started = new Promise<void>((resolve, reject) => {
    backend!.on('message', (message: unknown) => { if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'ready') resolve() })
    backend!.once('exit', code => reject(new Error(`Backend exited before ready (${code}).`)))
  })
  let knownFailures = new Set<string>()
  backend.on('message', (message: unknown) => {
    if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'shutdown-step' &&
        'step' in message && typeof message.step === 'string' && 'ms' in message && typeof message.ms === 'number') {
      quitPhases.push(`backend ${message.step} ${message.ms} ms`)
      return
    }
    if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'diagnostic' &&
        'operation' in message && typeof message.operation === 'string' && 'message' in message && typeof message.message === 'string') {
      diagnostics.record(message.operation, message.message, 'shot' in message && typeof message.shot === 'string' ? message.shot : undefined,
        'shotId' in message && typeof message.shotId === 'string' && SHOT_ID.test(message.shotId) ? message.shotId : undefined)
      // Startup also validates a saved Worker setting. Serialize the correction with user settings changes.
      if (message.operation === 'Worker setup') void started.then(() => organizationWrites.run(async () => {
        const saved = await readConfiguration(configurationPath)
        if (!saved.workerMode) return
        const { work } = await backendRequest<IngestStatus>('/api/ingestion')
        if (work?.workerEnabled === false && work.missingRequirements?.length)
          await saveConfiguration(configurationPath, { ...saved, workerMode: false })
      })).catch(error => diagnostics.record('Saving Worker Mode', String(error)))
      return
    }
    if (typeof message === 'object' && message !== null && 'type' in message &&
        message.type === 'ingestion:changed' && 'status' in message) {
      const failures = (message.status as IngestStatus).errors
      for (const failure of failures ?? []) if (!knownFailures.has(failure.eventId))
        diagnostics.record(failure.kind === 'sync' ? 'Export' : failure.kind === 'proxy' ? 'Processing' : 'Commit', failure.message, failure.filename, failure.id)
      knownFailures = new Set((failures ?? []).map(failure => failure.eventId))
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ingestion:changed', message.status)
      return
    }
    if (typeof message === 'object' && message !== null && 'type' in message &&
        (message.type === 'shots:changed' || message.type === 'library:changed' || message.type === 'library:reprocess-progress') && 'change' in message) {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(message.type, message.change)
      return
    }
    if (typeof message === 'object' && message !== null && 'type' in message &&
        message.type === 'ready' && 'url' in message && typeof message.url === 'string') {
      backendURL = message.url
      diagnostics.check('Backend unavailable')
      diagnostics.check('Application status')
      diagnostics.check('shots:list')
      console.info(`Backend ready at ${backendURL}`)
    }
  })
  backend.on('exit', (code) => {
    if (backendURL && !backendStopping && !restartingBackend && !quitting)
      diagnostics.record('Backend unavailable', `Backend exited unexpectedly (code ${code}). Relaunch Shot Manager to reconnect.`)
    backend = null
    backendURL = null
    backendState = 'unavailable'
    console.info(`Backend exited (${code})`)
    if (backendStopping) {
      shutdownComplete = true
      mainWindow?.destroy()
      app.quit()
    }
  })
  return started
}

// The Dock icon follows the main window: hiding the window leaves only the menu bar icon.
let hidingDockIcon: NodeJS.Timeout | undefined
function hideDockIcon() {
  clearTimeout(hidingDockIcon)
  hidingDockIcon = undefined
  app.dock?.hide()
  // Electron ignores a request to hide the icon within a second of showing it, so ask again until it's gone.
  if (app.dock?.isVisible()) hidingDockIcon = setTimeout(hideDockIcon, 250)
}

let windowWanted = true
function showMainWindow() {
  if (quitting || !mainWindow) return
  // Opening an empty window is a fresh request for it, whatever happened before.
  if (recoveryStopped || mainWindow.webContents.isCrashed()) { recoveries = []; recoverWindow(true) }
  windowWanted = true
  clearTimeout(hidingDockIcon)
  hidingDockIcon = undefined
  const window = mainWindow
  const reveal = () => {
    // The window can be hidden again while the Dock icon is still on its way.
    if (quitting || !windowWanted || window.isDestroyed()) return
    if (app.isHidden()) app.show()
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    menuBar?.refresh()
  }
  // Showing the window waits for the Dock icon, so the window comes forward with focus.
  if (app.dock && !app.dock.isVisible()) void app.dock.show().then(reveal, reveal)
  else reveal()
}

function hideMainWindow() {
  if (quitting) return
  diagnosticsWindow?.hide()
  mainWindow?.hide()
  windowWanted = false
  hideDockIcon()
  menuBar?.refresh()
}

// Losing the renderer process, such as under memory pressure, leaves an empty window that nothing else repairs.
// Reload it first. If that fails or it is lost again soon, replace the window, and give up after a few tries.
const RECOVERY_LIMIT = 3
const RECOVERY_PERIOD_MS = 10 * 60_000
const RECOVERY_LOAD_MS = 15_000
let recoveries: number[] = []
let recoveryCheck: NodeJS.Timeout | undefined
let recoveryStopped = false
function windowLost(window: BrowserWindow, message: string) {
  if (quitting || window !== mainWindow || window.isDestroyed()) return
  clearTimeout(recoveryCheck)
  recoveries = recoveries.filter(time => Date.now() - time < RECOVERY_PERIOD_MS)
  console.warn(message)
  if (recoveries.length < RECOVERY_LIMIT) {
    diagnostics.record('Window', message)
    recoverWindow(recoveries.length > 0)
    return
  }
  recoveryStopped = true
  diagnostics.record('Window', `${message} It was restored ${RECOVERY_LIMIT} times in 10 minutes, so Shot Manager stopped trying. Show the window again to retry.`)
  if (!window.isVisible()) return
  void dialog.showMessageBox(window, {
    type: 'warning', message: 'The Shot Manager window keeps closing unexpectedly.',
    detail: 'Processing, Commits and Exports continue in the background.',
    buttons: ['Try Again', 'Hide Window'], defaultId: 0, cancelId: 1
  }).then(({ response }) => {
    if (window !== mainWindow) return
    if (response === 0) showMainWindow()
    else hideMainWindow()
  })
}

function recoverWindow(replace: boolean) {
  if (!mainWindow) return
  recoveryStopped = false
  recoveries.push(Date.now())
  if (replace) replaceWindow(mainWindow)
  else mainWindow.webContents.reload()
  const window = mainWindow
  clearTimeout(recoveryCheck)
  recoveryCheck = setTimeout(() => windowLost(window, 'The window did not load again.'), RECOVERY_LOAD_MS)
  window.webContents.once('did-finish-load', () => { if (window === mainWindow) clearTimeout(recoveryCheck) })
}

function replaceWindow(old: BrowserWindow) {
  const bounds = old.getNormalBounds(), fullScreen = old.isFullScreen(), minimized = old.isMinimized()
  const visible = old.isVisible(), focused = old.isFocused()
  // Closing the last window quits the app, so open the new one first.
  const window = createWindow(false)
  window.setBounds(bounds)
  diagnosticsWindow?.setParentWindow(window)
  if (minimized) window.minimize()
  else if (visible) {
    if (focused) window.show()
    else window.showInactive()
    if (fullScreen) window.setFullScreen(true)
  }
  old.destroy()
}

function createWindow(show: boolean) {
  const window = new BrowserWindow({
    show,
    width: 1800,
    height: 1118,
    minWidth: 1100,
    minHeight: 560,
    title: 'Shot Manager',
    backgroundColor: '#111318',
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  mainWindow = window
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, url) => {
    // Clear Cache restarts the backend and reloads this page to reset snapshot revisions.
    if (url !== window.webContents.getURL()) event.preventDefault()
  })
  window.webContents.on('render-process-gone', (_event, { reason, exitCode }) => {
    const message = `The window's process ended unexpectedly (${reason}, code ${exitCode}) while the window was ${window.isVisible() ? 'open' : 'hidden'}.`
    // Electron is still handling the loss here, so recover afterwards.
    setImmediate(() => windowLost(window, message))
  })
  window.on('close', event => {
    if (!shutdownComplete) { event.preventDefault(); hideMainWindow() }
  })
  const refreshMenu = () => setImmediate(() => menuBar?.refresh())
  window.on('show', refreshMenu)
  window.on('hide', refreshMenu)
  window.on('minimize', refreshMenu)
  window.on('restore', refreshMenu)
  window.on('closed', () => { if (mainWindow === window) mainWindow = null })

  const loading = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
    ? window.loadURL(process.env.ELECTRON_RENDERER_URL)
    : window.loadFile(join(__dirname, '../renderer/index.html'))
  loading.catch(error => console.warn('The window did not finish loading.', error))
  return window
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', showMainWindow)
  app.on('web-contents-created', (_event, contents) => {
    contents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key.toLowerCase() === 'q' && input.meta && !input.control && !input.alt && !input.shift) {
        event.preventDefault()
        hideMainWindow()
      }
    })
  })

  app.whenReady().then(async () => {
    void reportLastQuit()
    const allowedPermission = (permission: string) => ['fullscreen', 'clipboard-sanitized-write', 'screen-wake-lock'].includes(permission)
    session.defaultSession.setPermissionCheckHandler((_contents, permission) => allowedPermission(permission))
    session.defaultSession.setPermissionRequestHandler((_contents, permission, respond) => respond(allowedPermission(permission)))
    const sendToWindow = (channel: string) => () => {
      if (!quitting && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel)
    }
    installApplicationMenu(lutDirectory, hideMainWindow, {
      openOrphanCleanup: sendToWindow('library:open-orphan-cleanup'),
      openReprocess: sendToWindow('library:open-reprocess'),
    })
    const validateIngestIds = (value: unknown): string[] => {
      if (!Array.isArray(value) || !value.length || value.length > 1000 || value.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) throw new Error('Invalid commit selection')
      return [...new Set(value)]
    }
    handle('workspace:cancel', async (event, value: unknown, kind: unknown = 'commit', libraryCommits?: unknown) => {
      requireMainWindow(event)
      const shotIds = validateIngestIds(value)
      const libraryCommitIds = kind === 'library' ? validateIngestIds(libraryCommits) : undefined
      if (libraryCommitIds?.some(id => !shotIds.includes(id))) throw new Error('Invalid Library Commit selection.')
      if (kind !== 'library' && kind !== 'commit' && kind !== 'sync') throw new Error('Invalid transfer selection.')
      await flushDrafts()
      return organizationWrites.run(() => backendRequest('/api/workspace/cancel', {
        method: 'POST', body: JSON.stringify({ shotIds, kind, libraryCommitIds })
      }))
    })
    handle('workspace:eject', async (event, value: unknown) => {
      requireMainWindow(event)
      const shotIds = validateIngestIds(value)
      await flushDrafts()
      return organizationWrites.run(() => backendRequest('/api/workspace/eject', {
        method: 'POST', body: JSON.stringify({ shotIds })
      }))
    })
    handle('ingestion:status', event => { requireMainWindow(event); return viewRequest('/api/ingestion') })
    handle('library:list', event => { requireMainWindow(event); return viewRequest('/api/library') })
    handle('sync:choose-destination', async event => {
      const owner = requireMainWindow(event)
      const result = await dialog.showOpenDialog(owner, { title: 'Choose Export Destination', buttonLabel: 'Choose Destination', properties: ['openDirectory', 'createDirectory'] })
      if (result.canceled || !result.filePaths[0]) return null
      return backendRequest('/api/sync/destinations', { method: 'POST', body: JSON.stringify({ path: await realpath(result.filePaths[0]) }) })
    })
    for (const action of ['review', 'start'] as const) handle(`sync:${action}`, async (event, first: unknown, second: unknown, third: unknown = action === 'review' ? 'full' : undefined) => {
      requireMainWindow(event)
      const shotIds = validateIngestIds(action === 'review' ? first : second)
      const token = action === 'review' ? second : first
      if (typeof token !== 'string' || !/^[a-f0-9-]{36}$/.test(token)) throw new Error('Invalid Export review or destination')
      if (action === 'review' && !exportContents.includes(third as ExportContents)) throw new Error('Invalid Export contents')
      const primary = action === 'start' ? third : undefined
      if (primary !== undefined && (!primary || typeof primary !== 'object' || Array.isArray(primary) ||
        (['brand', 'series', 'production'] as const).some(key => { const value = (primary as Record<string, unknown>)[key]; return value !== null && typeof value !== 'string' }))) throw new Error('Invalid Export primary')
      await flushDrafts()
      return organizationWrites.run(() => backendRequest(`/api/sync/${action}`, { method: 'POST', body: JSON.stringify(action === 'review' ? { shotIds, destinationToken: token, contents: third }
        : { shotIds, token, ...(primary ? { primary: { brand: (primary as ExportPrimary).brand, series: (primary as ExportPrimary).series, production: (primary as ExportPrimary).production } } : {}) }) }))
    })
    handle('library:vocabulary', event => { requireMainWindow(event); return viewRequest('/api/library/vocabulary') })
    handle('library:retry-processing', async (event, value?: unknown) => {
      requireMainWindow(event)
      const ids = value === undefined ? undefined : validateIngestIds(Array.isArray(value) ? value : [value])
      await flushDrafts()
      if (ids) return backendRequest('/api/library/processing/retry-selected', { method: 'POST', body: JSON.stringify({ shotIds: ids }) })
      return backendRequest('/api/library/processing/retry', { method: 'POST' })
    })
    handle('library:refresh', async event => { requireMainWindow(event); await flushDrafts(); return viewRequest('/api/library/refresh', { method: 'POST' }) })
    for (const action of ['review', 'revert'] as const) handle(`library:${action}`, async (event, value: unknown) => {
      requireMainWindow(event); const shotIds = validateIngestIds(value); await flushDrafts()
      return organizationWrites.run(() => backendRequest(`/api/library/${action}`, { method: 'POST', body: JSON.stringify({ shotIds }) }))
    })
    handle('library:commit', async (event, reviewToken: unknown, value: unknown) => {
      requireMainWindow(event); const shotIds = validateIngestIds(value)
      if (typeof reviewToken !== 'string' || reviewToken.length > 64) throw new Error('Invalid Library review')
      await flushDrafts()
      return backendRequest('/api/library/commit', { method: 'POST', body: JSON.stringify({ token: reviewToken, shotIds }) })
    })
    handle('library:delete-review', async (event, value: unknown) => {
      requireMainWindow(event); const shotIds = validateIngestIds(value)
      await flushDrafts()
      return organizationWrites.run(() => backendRequest('/api/library/delete/review', { method: 'POST', body: JSON.stringify({ shotIds }) }))
    })
    handle('library:delete', async (event, token: unknown, value: unknown) => {
      requireMainWindow(event); const shotIds = validateIngestIds(value)
      if (typeof token !== 'string' || !token || token.length > 64) throw new Error('Invalid Delete review')
      await flushDrafts()
      // Serialize with Cache clearing and location changes, as well as draft writes.
      return organizationWrites.run(() => backendRequest('/api/library/delete', { method: 'POST', body: JSON.stringify({ token, shotIds }) }))
    })
    handle('library:reprocess-enabled', (event, enabled: unknown) => {
      requireMainWindow(event)
      const item = Menu.getApplicationMenu()?.getMenuItemById('reprocess-shots')
      if (item) item.enabled = enabled === true
    })
    handle('library:reprocess-review', (event, value: unknown) => {
      requireMainWindow(event)
      return backendRequest('/api/library/reprocess/review', { method: 'POST', body: JSON.stringify({ shotIds: validateIngestIds(value) }) })
    })
    handle('library:reprocess', async (event, token: unknown, value: unknown, kinds: unknown) => {
      requireMainWindow(event)
      if (typeof token !== 'string' || !token || token.length > 64) throw new Error('Review the selected shots again.')
      const shotIds = validateIngestIds(value)
      await flushDrafts()
      return organizationWrites.run(() => backendRequest('/api/library/reprocess', { method: 'POST', body: JSON.stringify({ token, shotIds, kinds }) }))
    })
    handle('library:orphans-review', event => {
      requireMainWindow(event)
      return viewRequest('/api/library/orphans/review')
    })
    handle('library:orphans-delete', async (event, token: unknown, fileIds: unknown) => {
      requireMainWindow(event)
      if (typeof token !== 'string' || !token || token.length > 64 || !Array.isArray(fileIds) ||
          !fileIds.length || fileIds.some(id => !Number.isSafeInteger(id) || id < 0)) throw new Error('Invalid orphan cleanup selection')
      await flushDrafts()
      return organizationWrites.run(() => backendRequest('/api/library/orphans', { method: 'POST', body: JSON.stringify({ token, fileIds }) }))
    })
    handle('library:update', (event, value: unknown, action: OrganizationAction) => {
      requireMainWindow(event); const shotIds = validateIngestIds(value); const normalized = validateOrganizationAction(action)
      const operation = () => backendRequest('/api/library/organization', { method: 'PATCH', body: JSON.stringify({ shotIds, action: normalized }) })
      if (normalized.field === 'notes' || normalized.field === 'scene' || normalized.field === 'sequence' || normalized.field === 'shot' || normalized.field === 'take') return textWrites.schedule(`library:${normalized.field}:${shotIds.sort().join(',')}`, operation)
      void textWrites.flush().catch(() => undefined)
      return draftWrites.run(operation)
    })
    for (const asset of ['thumbnail', 'details'] as const) handle(`library:${asset}`, async (event, id: unknown) => {
      requireMainWindow(event)
      if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid Library shot ID')
      const result = await viewRequest<{ dataUrl: string | null }>(`/api/library/${id}/${asset}`)
      return asset === 'thumbnail' ? result.dataUrl : result
    })
    handle('library:set-thumbnail', async (event, id: unknown, dataUrl: unknown) => {
      requireMainWindow(event)
      if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid Library shot ID')
      if (typeof dataUrl !== 'string' || dataUrl.length > 3000000 || !dataUrl.startsWith('data:image/jpeg;base64,')) throw new Error('Invalid thumbnail')
      await flushDrafts()
      return organizationWrites.run(() => backendRequest(`/api/library/${id}/thumbnail`, { method: 'PUT', body: JSON.stringify({ dataUrl }) }))
    })
    handle('ingestion:refresh-library', event => { requireMainWindow(event); return viewRequest('/api/ingestion/library/refresh', { method: 'POST' }) })
    handle('work:control-queue', (event, queue: unknown, pause: unknown) => {
      requireMainWindow(event)
      if (!isWorkQueue(queue) || typeof pause !== 'boolean') throw new Error('Invalid queue control.')
      return backendRequest('/api/work/queue', { method: 'POST', body: JSON.stringify({ queue, pause }) })
    })
    handle('ingestion:review', async (event, value: unknown, includeSynced: unknown = false) => {
      requireMainWindow(event)
      const shotIds = validateIngestIds(value)
      if (typeof includeSynced !== 'boolean') throw new Error('Invalid Commit scope')
      await flushDrafts()
      return backendRequest('/api/ingestion/review', { method: 'POST', body: JSON.stringify({ shotIds, includeSynced }) })
    })
    handle('ingestion:start', async (event, token: unknown, value: unknown) => {
      requireMainWindow(event)
      const shotIds = validateIngestIds(value)
      if (typeof token !== 'string' || token.length > 64) throw new Error('Invalid commit review')
      await flushDrafts()
      return backendRequest('/api/ingestion', { method: 'POST', body: JSON.stringify({ token, shotIds }) })
    })
    handle('work:stop', event => { requireMainWindow(event); return backendRequest('/api/work/stop', { method: 'POST' }) })
    handle('work:resume', event => { requireMainWindow(event); return backendRequest('/api/work/resume', { method: 'POST' }) })
    handle('ingestion:dismiss-error', (event, id: unknown) => {
      requireMainWindow(event)
      if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(id)) throw new Error('Invalid error ID')
      return backendRequest(`/api/ingestion/errors/${id}`, { method: 'DELETE' })
    })
    handle('organization:save-status', event => { requireMainWindow(event); return { ...draftWrites.status(), closing: quitting } })
    handle('organization:revert', async (event, value: unknown) => {
      requireMainWindow(event)
      const shotIds = validateIngestIds(value)
      await flushDrafts()
      return organizationWrites.run(() => backendRequest('/api/organization/revert', { method: 'POST', body: JSON.stringify({ shotIds }) }))
    })
    handle('organization:retry-saves', async event => {
      requireMainWindow(event)
      await textWrites.flush().catch(() => undefined)
      await draftWrites.retry()
    })
    handle('configuration:preview-options', async (event, value: unknown) => {
      requireMainWindow(event)
      const removals = validateOptionRemovals(value)
      await flushDrafts()
      return organizationWrites.run(() => backendRequest('/api/organization/vocabulary/preview', { method: 'POST', body: JSON.stringify(removals) }))
    })
    handle('configuration:save-options', async (event, value: unknown, reviewToken: unknown) => {
      requireMainWindow(event)
      const removals = validateOptionRemovals(value)
      await flushDrafts()
      if (typeof reviewToken !== 'string' || !/^[a-f0-9]{64}$/.test(reviewToken)) throw new Error('Invalid removal review.')
      return organizationWrites.run(() => backendRequest('/api/organization/vocabulary', {
        method: 'PATCH', body: JSON.stringify({ ...removals, reviewToken })
      }))
    })
    handle('local-data:summary', (event) => {
      requireMainWindow(event)
      return backendRequest('/api/local-data')
    })
    handle('local-data:clear', async (event, value: unknown) => {
      requireMainWindow(event)
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
        ['metadata', 'thumbnails', 'fingerprints', 'proxies'].some(key => typeof (value as Record<string, unknown>)[key] !== 'boolean') ||
        ((value as Record<string, unknown>).catalogue !== undefined && typeof (value as Record<string, unknown>).catalogue !== 'boolean') ||
        Object.keys(value).some(key => !['metadata', 'thumbnails', 'fingerprints', 'proxies', 'catalogue'].includes(key)) ||
        !Object.values(value).some(Boolean)) throw new Error('Choose Cache files to clear.')
      await flushDrafts()
      return organizationWrites.run(async () => {
        const configuration = await readConfiguration(join(app.getPath('userData'), 'configuration.json'))
        const cache = await managedCacheLocation()
        const storage = cacheFiles(cache.root)
        await assertCacheReady(cache.parent, storage.root, cache.mount)
        const status = await backendRequest<{ active: boolean; libraryDeleting?: number }>('/api/ingestion')
        if (status.active) throw new Error('Wait for the sync queue to finish before clearing Cache.')
        if (status.libraryDeleting) throw new Error('Wait for Library Delete to finish before clearing Cache.')
        await backendRequest('/api/work/stop', { method: 'POST' })
        if ((value as CacheSelection).thumbnails) await backendRequest('/api/thumbnail-drafts', { method: 'DELETE' })
        const restore = await backendRequest<WorkspaceRestore>('/api/workspace/restore-plan')
        let clearError: unknown
        let cleared = false
        restartingBackend = true
        try {
          if (backend) {
            const previous = backend
            const exited = new Promise<void>(resolve => previous.once('exit', () => resolve()))
            previous.postMessage('shutdown')
            await exited
          }
          await assertCacheReady(cache.parent, storage.root, cache.mount)
          await clearSelectedCache(storage.root, value as CacheSelection, configuration.libraryPath)
          cleared = true
        } catch (error) { clearError = error }
        finally {
          cacheRefreshDeferred ||= cleared
          try { await startBackend() }
          catch (error) { backendState = 'unavailable'; throw error }
          finally { restartingBackend = false }
        }
        await backendRequest('/api/workspace/restore', { method: 'POST', body: JSON.stringify(restore) })
        if (clearError) throw clearError
        return { configuration, collection: await backendRequest('/api/shots'), workspaceReset: true }
      })
    })
    handle('local-data:browse', async event => {
      requireMainWindow(event)
      const cache = await managedCacheLocation()
      await assertCacheReady(cache.parent, cache.root, cache.mount)
      await mkdir(cache.root, { recursive: true, mode: 0o700 })
      const error = await shell.openPath(cache.root)
      if (error) throw new Error(`Finder could not open Cache: ${error}`)
    })
    handle('local-data:inventory', async event => {
      requireMainWindow(event)
      const cache = await managedCacheLocation()
      await assertCacheReady(cache.parent, cache.root, cache.mount)
      return cacheInventory(cache.root)
    })
    handle('organization:flush-text', event => {
      requireMainWindow(event)
      return textWrites.flush()
    })
    handle('organization:vocabulary', (event) => {
      requireMainWindow(event)
      return backendRequest('/api/organization/vocabulary')
    })
    handle('organization:update', (event, shotIds: unknown, action: OrganizationAction) => {
      requireMainWindow(event)
      if (!Array.isArray(shotIds) || !shotIds.length || shotIds.length > 1000 || shotIds.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) throw new Error('Invalid selection')
      const normalized = validateOrganizationAction(action)
      const operation = () => backendRequest('/api/organization', {
        method: 'PATCH', body: JSON.stringify({ shotIds, action: normalized })
      })
      if (normalized.field === 'notes' || normalized.field === 'scene' || normalized.field === 'sequence' || normalized.field === 'shot' || normalized.field === 'take') return textWrites.schedule(`${normalized.field}:${[...new Set(shotIds)].sort().join(',')}`, operation)
      void textWrites.flush().catch(() => undefined)
      return draftWrites.run(operation)
    })
    const configurationPath = join(app.getPath('userData'), 'configuration.json')
    handle('diagnostics:open', async (event, shotId?: unknown) => {
      const parent = requireMainWindow(event)
      if (shotId !== undefined && (typeof shotId !== 'string' || !SHOT_ID.test(shotId))) throw new Error('Invalid shot ID')
      const focus = () => { if (shotId) diagnosticsWindow?.webContents.send('diagnostics:focus', shotId) }
      if (diagnosticsWindow) { diagnosticsWindow.show(); diagnosticsWindow.focus(); focus(); return }
      const viewer = new BrowserWindow({ parent, width: 760, height: 400, title: 'Session diagnostics',
        backgroundColor: '#111318', webPreferences: { preload: join(__dirname, '../preload/index.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false } })
      diagnosticsWindow = viewer
      viewer.on('closed', () => { diagnosticsWindow = null })
      viewer.webContents.on('render-process-gone', () => setImmediate(() => { if (!viewer.isDestroyed()) viewer.destroy() }))
      viewer.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      viewer.webContents.on('will-navigate', event => event.preventDefault())
      // The first focus rides on the URL, since the viewer subscribes to focus events only once it has rendered.
      const hash = shotId ? `diagnostics?shot=${shotId}` : 'diagnostics'
      if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) await viewer.loadURL(process.env.ELECTRON_RENDERER_URL + '#' + hash)
      else await viewer.loadFile(join(__dirname, '../renderer/index.html'), { hash })
    })
    handle('shots:reveal', (event, shotId: unknown) => {
      if (event.sender !== diagnosticsWindow?.webContents || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted sender')
      if (typeof shotId !== 'string' || !SHOT_ID.test(shotId)) throw new Error('Invalid shot ID')
      if (!mainWindow || mainWindow.isDestroyed()) return
      mainWindow.webContents.send('shots:reveal', shotId)
      mainWindow.show(); mainWindow.focus()
    })
    handle('diagnostics:take-issues', (event, notes: unknown) => {
      requireMainWindow(event)
      if (!Array.isArray(notes) || notes.length > 50) throw new Error('Invalid Take notes')
      for (const note of notes) {
        if (typeof note?.shotId !== 'string' || !SHOT_ID.test(note.shotId) || typeof note.shot !== 'string' ||
          !(note.message === null || typeof note.message === 'string')) throw new Error('Invalid Take notes')
        diagnostics.note('Take', note.shotId, note.shot, note.message)
      }
    })
    handle('diagnostics:clear', event => {
      if (event.sender !== diagnosticsWindow?.webContents || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted sender')
      diagnostics.clear()
    })
    handle('diagnostics:list', event => {
      if (event.sender !== diagnosticsWindow?.webContents || event.senderFrame !== event.sender.mainFrame) requireMainWindow(event)
      return diagnostics.snapshot()
    })
    handle('configuration:resume-library', async event => {
      requireMainWindow(event)
      if (cacheRefreshDeferred) {
        await backendRequest('/api/library/resume-polling', { method: 'POST' })
        cacheRefreshDeferred = false
      }
    })
    handle('configuration:get', (event) => {
      requireMainWindow(event)
      return readConfiguration(configurationPath)
    })
    handle('worker:requirements', async event => {
      requireMainWindow(event)
      await shell.openExternal('https://github.com/owmo-studio/shot-manager/blob/main/README.md#requirements')
    })
    const locationChoices = new Map<string, { token: string; location: LibraryLocation; baseline: string }>()
    for (const kind of ['library'] as const) handle(`configuration:choose-${kind}`, async event => {
      const owner = requireMainWindow(event)
      if (choosingLibrary) return null
      choosingLibrary = true
      try {
        const current = await readConfiguration(configurationPath)
        const currentPath = current.libraryPath
        const result = await dialog.showOpenDialog(owner, {
          title: 'Set Library Location',
          buttonLabel: 'Set Library',
          ...(currentPath ? { defaultPath: currentPath } : {}), properties: ['openDirectory', 'createDirectory']
        })
        if (result.canceled || !result.filePaths[0]) return null
        const location = await inspectLibrary(await realpath(result.filePaths[0]))
        const choice = { token: randomBytes(24).toString('hex'), location, baseline: JSON.stringify(current) }
        locationChoices.set(kind, choice)
        return { token: choice.token, path: location.path }
      } finally { choosingLibrary = false }
    })
    handle('configuration:save-locations', async (event, changes: unknown) => {
      requireMainWindow(event)
      if (!changes || typeof changes !== 'object' || Array.isArray(changes) ||
        !Object.keys(changes).length || Object.keys(changes).some(key => key !== 'library' && key !== 'workerMode')) throw new Error('Invalid configuration changes.')
      await flushDrafts()
      return organizationWrites.run(async () => {
        const current = await readConfiguration(configurationPath)
        const next = { ...current }
        if ('workerMode' in changes) {
          if (typeof changes.workerMode !== 'boolean') throw new Error('Invalid Worker Mode setting.')
          next.workerMode = changes.workerMode
        }
        if (!('library' in changes)) {
          await saveConfiguration(configurationPath, next)
          if ('workerMode' in changes) {
            const { work } = await backendRequest<IngestStatus>('/api/work/configure', { method: 'POST' })
            if (next.workerMode && work?.workerEnabled === false) {
              next.workerMode = false
              await saveConfiguration(configurationPath, next)
              return { configuration: next, workerSetup: workerSetupInstructions(workerSetupArgs, work.pythonCheckFailed) }
            }
          }
          return { configuration: next }
        }
        const selected = []
        for (const kind of ['library'] as const) {
          if (!(kind in changes)) continue
          if ((changes as Record<string, unknown>)[kind] === null) {
            next.libraryPath = null; delete next.libraryMount
            selected.push(kind)
            continue
          }
          const choice = locationChoices.get(kind)
          if (!choice || choice.token !== (changes as Record<string, unknown>)[kind]) throw new Error('Choose the location again before saving.')
          if (choice.baseline !== JSON.stringify(current)) throw new Error('Configuration changed. Close Configuration and choose the locations again.')
          const location = await inspectLibrary(choice.location.path)
          if (location.identity !== choice.location.identity || location.mount !== choice.location.mount) throw new Error('The selected folder or volume changed. Choose it again.')
          next.libraryPath = location.path; next.libraryMount = location.mount
          selected.push(kind)
        }
        const workspace = await backendRequest<{ shots: { filePath: string }[] }>('/api/shots')
        const sourcePaths = [...new Set(workspace.shots.map(shot => dirname(shot.filePath)))]
        if (next.libraryPath) await inspectLibrary(next.libraryPath, sourcePaths)
        const status = await backendRequest<{ active: boolean; stopping: boolean; libraryDeleting?: number; work?: { paused: boolean } }>('/api/ingestion')
        if (status.active || status.stopping) throw new Error('Wait for the sync queue to finish or stop it before saving locations.')
        if (status.libraryDeleting) throw new Error('Wait for Library Delete to finish before saving locations.')
        const wasPaused = status.work?.paused === true
        await backendRequest('/api/work/stop', { method: 'POST' })
        try { await saveConfiguration(configurationPath, next) }
        catch (error) {
          if (!wasPaused) await backendRequest('/api/work/resume', { method: 'POST' }).catch(() => undefined)
          throw error
        }
        for (const kind of selected) locationChoices.delete(kind)
        try {
          await backendRequest('/api/ingestion/library/refresh', { method: 'POST' })
          if (!wasPaused) await backendRequest('/api/work/resume', { method: 'POST' })
          return { configuration: next }
        } catch (error) {
          return { configuration: next, warning: `Locations saved, but background work could not refresh. Use Refresh to resume. ${error instanceof Error ? error.message : String(error)}` }
        }
      })
    })
    handle('cache:summary', (event) => {
      requireMainWindow(event)
      return viewRequest('/api/cache')
    })
    handle('cache:clear', (event) => {
      requireMainWindow(event)
      return backendRequest('/api/cache', { method: 'DELETE' })
    })
    handle('preview:proxy', (event, value: unknown) => {
      requireMainWindow(event)
      return viewRequest(`/api/library/${validateIngestIds([value])[0]}/preview-proxy`)
    })
    // The Proxy and LUT toggles are global preferences. They are saved with the other settings but have no Configuration control.
    handle('preview:set-preference', async (event, name: unknown, enabled: unknown) => {
      requireMainWindow(event)
      if ((name !== 'proxy' && name !== 'lut') || typeof enabled !== 'boolean') throw new Error('Invalid preview preference.')
      const key = name === 'proxy' ? 'previewProxy' : 'previewLut'
      await organizationWrites.run(async () => {
        const current = await readConfiguration(configurationPath)
        if (current[key] !== enabled) await saveConfiguration(configurationPath, { ...current, [key]: enabled })
      })
    })
    protocol.handle('shot-media', async (request) => {
      const url = new URL(request.url)
      const match = /^\/(shots|library)\/([a-f0-9]{64})\/(original|proxy)$/.exec(url.pathname)
      const validQuery = !url.search || (match?.[3] === 'proxy' && /^\?start=\d{1,10}(?:\.\d{1,3})?$/.test(url.search))
      if (url.hostname !== 'local' || !validQuery || !match || (match[3] === 'proxy' && match[1] !== 'library') || !['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 404 })
      if (quitting || !backendURL) return new Response(null, { status: 503 })
      const headers = new Headers({ Authorization: `Bearer ${token}` })
      const range = request.headers.get('range')
      if (range) headers.set('Range', range)
      try {
        const response = await fetch(`${backendURL}/api/${match[1]}/${match[2]}/media/${match[3]}${url.search}`, {
          method: request.method, headers, signal: AbortSignal.any([request.signal, mediaShutdown.signal])
        })
        const responseHeaders = new Headers(response.headers)
        responseHeaders.set('Access-Control-Allow-Origin', '*')
        return new Response(response.body, { status: response.status, headers: responseHeaders })
      } catch { return new Response(null, { status: 503 }) }
    })
    handle('preview:lut', async (event, profile: unknown) => {
      requireMainWindow(event)
      if (profile !== 'sony-slog3-cine' && profile !== 'apple-log') throw new Error('Invalid viewing profile')
      return (await viewRequest<{ lut: ViewingLut | null }>(`/api/preview/lut/${profile}`)).lut
    })
    handle('shots:details', async (event, id: unknown) => {
      requireMainWindow(event)
      if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid shot ID')
      return viewRequest(`/api/shots/${id}/details`)
    })
    let observedImportIssues = new Set<string>()
    handle('shots:list', async (event) => {
      requireMainWindow(event)
      const collection = await viewRequest<ShotCollection>('/api/shots')
      const current = new Set<string>()
      const observe = (operation: string, shot: string, message: string, shotId?: string) => {
        const key = JSON.stringify([operation, shotId ?? shot, message])
        if (!observedImportIssues.has(key) && !current.has(key)) diagnostics.record(operation, message, shot, shotId)
        current.add(key)
      }
      for (const scan of collection.scans) for (const message of [...scan.warnings, ...(scan.error ? [scan.error] : [])])
        observe('Import scan', scan.path ?? scan.discoveryId, message)
      for (const shot of collection.shots) {
        for (const warning of shot.warnings) observe('Inspect media', shot.filename, warning, shot.id)
        if (shot.thumbnailStatus === 'failed') observe('Thumbnail', shot.filename, 'Could not generate a thumbnail.', shot.id)
      }
      observedImportIssues = current
      return collection
    })
    handle('shots:thumbnail', async (event, id: unknown) => {
      requireMainWindow(event)
      if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid shot ID')
      const result = await viewRequest<{ dataUrl: string | null }>(`/api/shots/${id}/thumbnail`)
      return result.dataUrl
    })
    handle('shots:set-thumbnail', async (event, id: unknown, dataUrl: unknown) => {
      requireMainWindow(event)
      if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid shot ID')
      if (typeof dataUrl !== 'string' || dataUrl.length > 3000000 || !dataUrl.startsWith('data:image/jpeg;base64,')) throw new Error('Invalid thumbnail')
      await backendRequest(`/api/shots/${id}/thumbnail`, { method: 'PUT', body: JSON.stringify({ dataUrl }) })
    })
    handle('workspace:drop', async (event, path: unknown) => {
      requireMainWindow(event)
      await assertSourceAddingReady()
      if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) {
        throw new Error('Drop a video file or folder from your computer')
      }
      await flushDrafts()
      return backendRequest('/api/workspace/discover', { method: 'POST', body: JSON.stringify({ path }) })
    })
    handle('workspace:choose', async (event) => {
      const owner = requireMainWindow(event)
      await assertSourceAddingReady()
      if (choosingSource) return null
      choosingSource = true
      try {
        const result = await dialog.showOpenDialog(owner, {
          title: 'Add Shots',
          buttonLabel: 'Add Shots',
          message: 'Choose the root of a mounted card, or a folder containing video files.',
          properties: ['openDirectory']
        })
        if (result.canceled || !result.filePaths[0]) return null
        await flushDrafts()
        return await backendRequest('/api/workspace/discover', { method: 'POST', body: JSON.stringify({ path: result.filePaths[0] }) })
      } finally {
        choosingSource = false
      }
    })
    handle('backend:status', async (event): Promise<BackendStatus> => {
      requireMainWindow(event)
      if (restartingBackend) return { state: 'starting', message: 'Restarting backend…' }
      if (!backendURL) return { state: backendState, message: backendState === 'starting' ? 'Starting backend…' : 'Backend stopped. Relaunch the app to reconnect.' }
      const url = backendURL
      const { signal } = viewShutdown
      try {
        const health = await requestBackend<BackendHealth>(url, token, '/api/health', { signal }, fetch, 2000)
        diagnostics.check('Backend unavailable')
        let application: ApplicationStatus
        try {
          application = await viewRequest<ApplicationStatus>('/api/application-status')
          diagnostics.check('Application status')
        } catch (error) {
          signal.throwIfAborted()
          if (restartingBackend || url !== backendURL) throw error
          diagnostics.check('Application status', errorDetails(error).message, isConnectionFailure(error))
          application = { level: 'error', message: 'Status Unavailable', detail: 'Could not check application status. The app will retry shortly.' }
          return { state: 'connected', health, application }
        }
        const issue = application.level !== 'ready' && application.detail && application.message !== 'Library Not Configured' ? application.detail : ''
        if (issue && issue !== lastStatusIssue) diagnostics.record(application.message, issue)
        lastStatusIssue = issue
        return { state: 'connected', health, application }
      } catch (error) {
        signal.throwIfAborted()
        if (restartingBackend || (backendURL && url !== backendURL)) return { state: 'starting', message: 'Restarting backend…' }
        if (backendURL) diagnostics.check('Backend unavailable', errorDetails(error).message, isConnectionFailure(error))
        return { state: 'unavailable', message: 'Backend is not responding.' }
      }
    })
    let startHidden = await readConfiguration(configurationPath).then(value => value.startHidden === true, error => {
      diagnostics.record('Configuration', error instanceof Error ? error.message : String(error))
      return false
    })
    if (quitting) return
    void startBackend().catch(error => {
      backendState = 'unavailable'
      diagnostics.record('Startup', error instanceof Error ? error.message : String(error))
      console.error('Backend could not start.', error)
    })
    if (startHidden) app.dock?.hide()
    createWindow(!startHidden)
    // The menu bar icon owns the startup preference: toggling it saves immediately and takes effect on the next launch.
    const toggleStartHidden = () => {
      const wanted = !startHidden
      startHidden = wanted
      menuBar?.refresh()
      void organizationWrites.run(async () => {
        const current = await readConfiguration(configurationPath)
        await saveConfiguration(configurationPath, { ...current, startHidden: wanted })
      }).catch(error => {
        if (startHidden === wanted) startHidden = !wanted
        menuBar?.refresh()
        const message = error instanceof Error ? error.message : String(error)
        diagnostics.record('Configuration', message)
        dialog.showErrorBox('Could not save Hide on Launch', message)
      })
    }
    menuBar = createMenuBarIcon(() => !!mainWindow?.isVisible() && !mainWindow.isMinimized() && !app.isHidden(), showMainWindow, hideMainWindow,
      { get: () => startHidden, toggle: toggleStartHidden })
    app.on('did-become-active', () => menuBar?.refresh())
    app.on('did-resign-active', () => menuBar?.refresh())
    app.on('activate', showMainWindow)
  }).catch((error: unknown) => {
    console.error(error)
    app.quit()
  })

  app.on('will-quit', () => menuBar?.destroy())
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', (event) => {
    if (shutdownComplete) return
    event.preventDefault()
    if (quitting) return
    quitting = true
    const quitStarted = Date.now()
    quitPhases.length = 0
    const phase = (name: string) => { const ms = Date.now() - quitStarted; quitPhases.push(`${name} after ${ms} ms`); console.info(`Quit: ${name} after ${ms} ms`) }
    viewShutdown.abort(new AppError('The app is closing.', 'APP_CLOSING'))
    publishSaveStatus()
    void (async () => {
      await textWrites.flush().catch(() => undefined)
      phase('text writes flushed')
      await Promise.allSettled([...pendingIPC])
      phase('pending requests settled')
      await organizationWrites.drain()
      phase('organization writes drained')
      while (draftWrites.status().failed) {
        const choice = await dialog.showMessageBox({
          type: 'warning', title: 'Unsaved changes',
          message: 'Some shot changes could not be saved.',
          detail: 'Keep working to review them, retry saving, or explicitly discard them before quitting.',
          buttons: ['Keep Working', 'Retry Saves', 'Quit Without Saving'], defaultId: 0, cancelId: 0
        })
        if (choice.response === 0) { viewShutdown = new AbortController(); quitting = false; showMainWindow(); publishSaveStatus(); return }
        if (choice.response === 2) { draftWrites.discard(); break }
        await draftWrites.retry().catch(() => undefined)
      }
      // Accepted edits have settled successfully or were explicitly discarded.
      mediaShutdown.abort()
      backendStopping = true
      publishSaveStatus()
      if (!backend) { shutdownComplete = true; mainWindow?.destroy(); app.quit(); return }
      backend.postMessage('shutdown')
      backend.once('exit', () => { phase('backend exited'); saveQuitTiming(Date.now() - quitStarted, false) })
      setTimeout(() => {
        phase('backend shutdown timed out')
        saveQuitTiming(Date.now() - quitStarted, true)
        backend?.kill()
        shutdownComplete = true
        app.exit(0)
      }, 10000).unref()
    })().catch(error => { console.error(error); viewShutdown = new AbortController(); quitting = false; publishSaveStatus() })
  })
  process.on('SIGINT', () => app.quit())
  process.on('SIGTERM', () => app.quit())
}
