import { reclaimAnalysisScratch } from './analysisScratch';
import { readConfiguration } from '../desktop/configuration';
import { processingKinds, type ProcessingKind, type ReprocessProgress } from '../shared/library';
import { ApplicationMonitor } from './applicationStatus';
import { assertCacheReady, cacheFiles, pruneManagedCache } from './cacheFiles';
import { inspectLibrary } from './library';
import { ProxyQueue } from './proxies';
import { rsyncFile } from './rsync';
import { IngestQueue } from './ingestion';
import { LibraryCatalogue } from './catalogue';
import { LibrarySync } from './sync';
import { exportContents, type ExportContents } from '../shared/sync';
import { dirname, join } from 'node:path';
import Fastify from 'fastify'
import type { AppConfiguration, BackendHealth } from '../shared/desktop'
import type { IngestStatus, WorkQueue, StopScope } from '../shared/ingestion';
import type { ShotChange, WorkspaceRestore } from '../shared/shots'
import { WorkspaceManager } from './workspace'
import { pruneThumbnailCache } from './thumbnails'
import { sendProxyPreview, sendVideo } from './media'
import { findWorkerTool } from './transcript'
import type { ViewingProfile } from '../shared/viewing'
import { validateOptionRemovals, validateOrganizationAction } from '../shared/organization'
import type { OrganizationAction, TagVocabulary } from '../shared/organization'
import type { LinkChanges } from './organization'
import type { DigestPrimary } from './agentDigest'
import { DEFAULT_STORAGE_WAIT_SECONDS } from './storageRecovery'

export function createServer(token: string, onShotsChanged?: (change: ShotChange) => void, thumbnailCacheDirectory?: string, fingerprintDirectory?: string, organizationFile?: string, configurationFile?: string, onIngestChanged?: (status: IngestStatus) => void, onLibraryChanged?: (change: ShotChange) => void, onDiagnostic?: (operation: string, message: string, shot?: string, shotId?: string) => void, onReprocessProgress?: (progress: ReprocessProgress) => void) {
  const server = Fastify({ logger: true })
  let deferLibrary = process.env.SHOT_MANAGER_DEFER_LIBRARY === '1'
  const configuration = async (): Promise<AppConfiguration> => {
    const saved = configurationFile ? await readConfiguration(configurationFile) : { version: 1 as const, libraryPath: null }
    if (deferLibrary) saved.libraryPath = null
    return process.env.SHOT_MANAGER_CACHE_PARENT && process.env.SHOT_MANAGER_CACHE_MOUNT
      ? { ...saved, scratchPath: process.env.SHOT_MANAGER_CACHE_PARENT, scratchMount: process.env.SHOT_MANAGER_CACHE_MOUNT }
      : saved
  }
  const cacheRoot = process.env.SHOT_MANAGER_CACHE_ROOT
  const assertWritable = cacheRoot && process.env.SHOT_MANAGER_CACHE_PARENT && process.env.SHOT_MANAGER_CACHE_MOUNT
    ? () => assertCacheReady(process.env.SHOT_MANAGER_CACHE_PARENT!, cacheRoot, process.env.SHOT_MANAGER_CACHE_MOUNT!) : undefined
  const workspace = new WorkspaceManager(thumbnailCacheDirectory, fingerprintDirectory, organizationFile, assertWritable)
  const proxies = new ProxyQueue(workspace.scanner, configuration)
  function reportSetupWarning(operation: string, message: string) {
    server.log.warn({ operation }, message)
    onDiagnostic?.(operation, message)
  }
  proxies.onRequirementsWarning = message => reportSetupWarning('Worker setup', message)
  const application = new ApplicationMonitor(configuration, () => {
    const available = new Map(workspace.scanner.snapshot().shots.map(shot => [shot.id, shot.available]))
    return workspace.scanner.directoryAvailability().map(directory => ({
      id: directory.path, path: directory.path, name: `${directory.clipIds.length} shots`,
      available: directory.available && directory.clipIds.every(id => available.get(id)),
    }))
  }, () => proxies.status().error)
  const inspectConfigured = async (path: string, roots: string[] = []) => {
    const configured = await configuration()
    if (!configured.libraryMount) throw new Error('Choose the Library location again in Configuration to confirm its volume.')
    const location = await inspectLibrary(path, roots)
    if (configured.libraryPath !== path || configured.libraryMount !== location.mount) throw new Error('The configured Library volume is not mounted at its expected location. Choose the Library again if it has changed.')
    return location
  }
  const storageWait = async () => DEFAULT_STORAGE_WAIT_SECONDS
  const storageRetry = (info: { attempt: number; elapsedMs: number; error: string; code?: string }) => {
    server.log.warn({ ...info, operation: 'storage-check' }, 'Retrying temporary storage check')
  }
  const ingestion = new IngestQueue(workspace.scanner, async () => (await configuration()).libraryPath, inspectConfigured, rsyncFile, proxies, storageWait, storageRetry)
  const catalogue = new LibraryCatalogue(workspace.scanner, async () => (await configuration()).libraryPath, async () => {
    const path = (await configuration()).libraryPath
    if (!path) throw new Error('Library Not Configured')
    return inspectConfigured(path)
  }, ingestion, organizationFile ? join(dirname(organizationFile), 'catalogue.json') : undefined,
  organizationFile ? cacheFiles(dirname(organizationFile)).library.thumbnails : undefined, assertWritable,
  storageWait, storageRetry, proxies, async () => !!(await configuration()).workerMode)
  catalogue.onDiagnostic = onDiagnostic
  let libraryRevision = 0
  const sync = new LibrarySync(catalogue, workspace.scanner, ingestion, async () => {
    const path = (await configuration()).libraryPath
    if (!path) throw new Error('Library Not Configured')
    return inspectConfigured(path)
  }, rsyncFile, undefined, storageWait, storageRetry)
  catalogue.onChange = () => onLibraryChanged?.({ revision: ++libraryRevision, vocabularyRevision: libraryRevision })
  workspace.scanner.organization.onChange = () => { catalogue.changed(); void workspace.scanner.reloadOrganizations().catch(error => server.log.warn(error)) }
  let catalogueQueueState = '', catalogueTransferProgress = ''
  ingestion.onChange = status => {
    onIngestChanged?.(status)
    // Membership changes reload drafts; Library transfer progress only needs a
    // new local snapshot. Import/proxy progress must not reload the catalogue.
    const next = JSON.stringify([status.active, status.stopping, status.current?.id, status.exportCurrent?.id, status.total, status.completed, status.waiting, status.tasks?.transfersRemaining, status.tasks?.syncsRemaining, status.metadataActive, status.metadataPending, status.metadataRevision])
    const libraryCommit = status.current && workspace.scanner.workKind(status.current.id) === 'commit' ? status.current : undefined
    const progress = JSON.stringify([libraryCommit?.id, libraryCommit?.percent, status.exportCurrent?.id, status.exportCurrent?.percent])
    if (next !== catalogueQueueState) {
      catalogueQueueState = next; catalogue.changed()
      void workspace.scanner.reloadOrganizations().catch(error => server.log.warn(error))
    } else if (progress !== catalogueTransferProgress) catalogue.changed()
    catalogueTransferProgress = progress
  }
  ingestion.onPublished = async (metadata, location, names) => {
    await catalogue.published(metadata, location, names)
    workspace.scanner.retireCommitted(metadata.id)
  }
  const ids = { type: 'array', minItems: 1, maxItems: 1000, uniqueItems: true, items: { type: 'string', pattern: '^[a-f0-9]{64}$' } }
  const clipIdsBody = { body: { type: 'object', required: ['shotIds'], additionalProperties: false, properties: { shotIds: ids } } }
  const assetParams = { params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^[a-f0-9]{64}$' } } } }
  // Only main calls this authenticated registration route after a native picker.
  server.post<{ Body: { path: string } }>('/api/sync/destinations', { schema: { body: { type: 'object', required: ['path'], additionalProperties: false, properties: { path: { type: 'string', minLength: 1, maxLength: 4096 } } } } }, request => sync.choose(request.body.path))
  server.post<{ Body: { shotIds: string[]; destinationToken: string; contents?: ExportContents } }>('/api/sync/review', { schema: { body: { type: 'object', required: ['shotIds', 'destinationToken'], additionalProperties: false, properties: { shotIds: ids, destinationToken: { type: 'string', maxLength: 64 }, contents: { type: 'string', enum: [...exportContents] } } } } }, request => sync.preview(request.body.shotIds, request.body.destinationToken, request.body.contents))
  const primaryName = { anyOf: [{ type: 'string', minLength: 1, maxLength: 512 }, { type: 'null' }] }
  server.post<{ Body: { shotIds: string[]; token: string; primary?: DigestPrimary } }>('/api/sync/start', { schema: { body: { type: 'object', required: ['shotIds', 'token'], additionalProperties: false, properties: { shotIds: ids, token: { type: 'string', maxLength: 64 },
    primary: { type: 'object', required: ['identity', 'series', 'project'], additionalProperties: false, properties: { identity: primaryName, series: primaryName, project: primaryName } } } } } }, request => sync.submit(request.body.token, request.body.shotIds, request.body.primary))
  server.post('/api/library/resume-polling', async () => { deferLibrary = false; application.invalidate(); return { resumed: true } })
  server.get('/api/library', () => catalogue.snapshot())
  server.post<{ Body: { shotIds: string[] } }>('/api/library/processing/retry-selected', { schema: clipIdsBody },
    request => catalogue.refresh(false, new Set(request.body.shotIds)))
  server.post('/api/library/processing/retry', () => catalogue.refresh(false, 'all'))
  server.post<{ Params: { id: string } }>('/api/library/:id/processing/retry', { schema: assetParams },
    request => catalogue.refresh(false, request.params.id))
  server.post('/api/library/refresh', () => catalogue.refresh())
  let previewFFmpeg: string | undefined
  let poll: ReturnType<typeof setInterval> | undefined
  const refresh = async () => { if ((await configuration()).libraryPath) await catalogue.refresh(true) }
  server.addHook('onReady', async () => {
    previewFFmpeg = await findWorkerTool('ffmpeg')
    await workspace.scanner.viewingLuts
    await reclaimAnalysisScratch().catch(error => onDiagnostic?.('Analysis cleanup', String(error)))
    const enabled = !!(await configuration().catch(() => null))?.workerMode
    const scan = () => void refresh().catch(error => server.log.warn(error))
    // A cold model check can outlast Fastify's startup deadline. Claims stay disabled until it finishes.
    void proxies.setWorkerEnabled(enabled).then(() => { if (poll) scan() }).catch(error => server.log.warn(error))
    poll = setInterval(scan, 10_000); poll.unref()
  })
  server.addHook('preClose', async () => { clearInterval(poll); poll = undefined; catalogue.stopRefreshing() })
  server.get('/api/library/vocabulary', () => catalogue.vocabulary())
  server.post<{ Body: { shotIds: string[] } }>('/api/library/review', { schema: clipIdsBody }, request => catalogue.preview(request.body.shotIds))
  server.post<{ Body: { token: string; shotIds: string[] } }>('/api/library/commit', {
    schema: { body: { type: 'object', required: ['token', 'shotIds'], additionalProperties: false, properties: { shotIds: ids, token: { type: 'string', maxLength: 64 } } } }
  }, request => catalogue.submit(request.body.token, request.body.shotIds))
  server.post<{ Body: { shotIds: string[] } }>('/api/library/revert', { schema: clipIdsBody }, request => catalogue.revert(request.body.shotIds))
  server.post<{ Body: { shotIds: string[] } }>('/api/library/delete/review', { schema: clipIdsBody }, request => catalogue.previewDelete(request.body.shotIds))
  server.post<{ Body: { token: string; shotIds: string[] } }>('/api/library/delete', {
    schema: { body: { type: 'object', required: ['token', 'shotIds'], additionalProperties: false, properties: { shotIds: ids, token: { type: 'string', minLength: 1, maxLength: 64 } } } }
  }, async request => {
    // The job continues after this reply. Its outcome is reported in Diagnostics.
    const job = await catalogue.startDelete(request.body.token, request.body.shotIds)
    void job.done
    return { shots: job.shots }
  })
  server.post<{ Body: { shotIds: string[] } }>('/api/library/reprocess/review', { schema: clipIdsBody }, request => catalogue.previewReprocess(request.body.shotIds))
  server.post<{ Body: { token: string; shotIds: string[]; kinds?: ProcessingKind[] } }>('/api/library/reprocess', {
    schema: { body: { type: 'object', required: ['token', 'shotIds'], additionalProperties: false, properties: {
      token: { type: 'string', maxLength: 64 }, shotIds: ids,
      kinds: { type: 'array', minItems: 1, maxItems: processingKinds.length, uniqueItems: true, items: { enum: processingKinds } }
    } } },
  }, async request => {
    // The job continues after this reply, like Library Delete. Its outcome is reported in Diagnostics.
    try {
      const job = await catalogue.startReprocess(request.body.token, request.body.shotIds, request.body.kinds, onReprocessProgress)
      void job.done.catch(() => undefined)
      return { shots: job.shots }
    }
    // Every rejection before the job starts changed nothing.
    catch (error) {
      const { status, outcome } = error as { status?: number; outcome?: string }
      throw Object.assign(error as Error, { statusCode: status ?? (outcome === 'unknown' ? 500 : 409) })
    }
  })
  server.get('/api/library/orphans/review', () => catalogue.previewOrphanedData())
  server.post<{ Body: { token: string; fileIds: number[] } }>('/api/library/orphans', {
    schema: { body: { type: 'object', required: ['token', 'fileIds'], additionalProperties: false, properties: {
      token: { type: 'string', minLength: 1, maxLength: 64 },
      fileIds: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'integer', minimum: 0 } }
    } } }
  }, async request => {
    // The job continues after this reply, like Library Delete. Its outcome is reported in Diagnostics.
    const job = await catalogue.startOrphanCleanup(request.body.token, request.body.fileIds)
    void job.done.catch(() => undefined)
    return { files: job.files }
  })
  server.patch<{ Body: { shotIds: string[]; action: OrganizationAction } }>('/api/library/organization', {
    schema: { body: { type: 'object', required: ['shotIds', 'action'], additionalProperties: false, properties: { shotIds: ids,
      action: { type: 'object', required: ['field', 'operation', 'value'], additionalProperties: false, properties: {
        field: { type: 'string', enum: ['identity', 'series', 'project', 'scene', 'sequence', 'shot', 'take', 'camera', 'rank', 'role', 'primaryAudio', 'tags', 'notes', 'all'] }, operation: { type: 'string', enum: ['add', 'remove', 'set', 'clear'] }, value: { type: 'string', maxLength: 10000 }
      } } } } }
  }, request => catalogue.update(request.body.shotIds, validateOrganizationAction(request.body.action)))
  server.get<{ Params: { id: string } }>('/api/library/:id/thumbnail', { schema: assetParams }, async request => ({ dataUrl: await catalogue.thumbnail(request.params.id) }))
  server.put<{ Params: { id: string }; Body: { dataUrl: string } }>('/api/library/:id/thumbnail', {
    bodyLimit: 3000100,
    schema: { ...assetParams, body: { type: 'object', required: ['dataUrl'], additionalProperties: false, properties: {
      dataUrl: { type: 'string', maxLength: 3000000, pattern: '^data:image/jpeg;base64,' }
    } } }
  }, async (request, reply) => { await catalogue.setThumbnail(request.params.id, request.body.dataUrl); return reply.code(204).send() })
  server.delete('/api/thumbnail-drafts', async (_, reply) => {
    workspace.scanner.assertNoIngestion()
    await workspace.scanner.organization.clearThumbnailDrafts()
    return reply.code(204).send()
  })
  server.get<{ Params: { id: string } }>('/api/library/:id/details', { schema: assetParams }, request => catalogue.details(request.params.id))
  server.get<{ Params: { profile: ViewingProfile } }>('/api/preview/lut/:profile', {
    schema: { params: { type: 'object', properties: { profile: { enum: ['sony-slog3-cine', 'apple-log'] } } } }
  }, async request => ({ lut: (await workspace.scanner.viewingLuts).get(request.params.profile)?.table ?? null }))
  server.get<{ Params: { id: string } }>('/api/library/:id/media/original', { schema: assetParams }, async (request, reply) => {
    const asset = await catalogue.openVideo(request.params.id)
    return sendVideo(request, reply, asset.file, asset.path)
  })
  server.get<{ Params: { id: string } }>('/api/library/:id/preview-proxy', { schema: assetParams }, async request => {
    if (!previewFFmpeg) return false
    try { const file = await catalogue.openPreviewProxy(request.params.id); await file.close(); return true }
    catch { return false }
  })
  server.get<{ Params: { id: string }; Querystring: { start?: number } }>('/api/library/:id/media/proxy', {
    schema: { ...assetParams, querystring: { type: 'object', additionalProperties: false,
      properties: { start: { type: 'number', minimum: 0, maximum: 1e9 } } } }
  }, async (request, reply) => {
    if (!previewFFmpeg) return reply.code(404).send()
    const file = await catalogue.openPreviewProxy(request.params.id)
    return sendProxyPreview(request, reply, file, request.query.start ?? 0, previewFFmpeg)
  })
  server.post<{ Body: { shotIds: string[] } }>('/api/workspace/eject', {
    schema: { body: { type: 'object', required: ['shotIds'], additionalProperties: false,
      properties: { shotIds: ids } } }
  }, async request => {
    try { return await ingestion.eject(request.body.shotIds) }
    catch (error) { throw Object.assign(error as Error, { statusCode: (error as { status?: number }).status ?? 409 }) }
  })
  server.post<{ Body: { shotIds: string[]; kind?: StopScope; libraryCommitIds?: string[] } }>('/api/workspace/cancel', {
    schema: { body: { type: 'object', required: ['shotIds'], additionalProperties: false,
      properties: { shotIds: ids, libraryCommitIds: ids, kind: { type: 'string', enum: ['commit', 'sync', 'library'] } } } }
  }, async request => {
    const { shotIds, kind = 'commit' } = request.body
    const commits = new Set(request.body.libraryCommitIds)
    if (kind === 'library' && (!commits.size || [...commits].some(id => !shotIds.includes(id)))) throw Object.assign(new Error('Invalid Library Commit selection.'), { statusCode: 400 })
    const workspace = await ingestion.cancel(shotIds, kind, commits)
    return kind === 'commit' ? workspace : catalogue.snapshot()
  })
  // Only Electron main calls this after Cache clearing, using paths from the previous backend snapshot.
  const restorePath = { type: 'string', pattern: '^/', maxLength: 32768 }
  const restoreFiles = { type: 'array', maxItems: 10000, items: restorePath }
  server.get('/api/workspace/restore-plan', () => workspace.scanner.restorePlan())
  server.post<{ Body: WorkspaceRestore }>('/api/workspace/restore', {
    bodyLimit: 8 * 1024 * 1024,
    schema: { body: { type: 'object', required: ['files', 'scans', 'excludedIds'], additionalProperties: false,
      properties: { files: restoreFiles, excludedIds: { ...ids, minItems: 0, maxItems: 10000 }, scans: { type: 'array', maxItems: 1000,
        items: { type: 'object', required: ['path'], additionalProperties: false, properties: { path: restorePath, files: restoreFiles } } } } } }
  }, request => { workspace.scanner.restoreWorkspace(request.body); return workspace.scanner.snapshot() })
  server.post<{ Body: { shotIds: string[] } }>('/api/organization/revert', {
    schema: { body: { type: 'object', required: ['shotIds'], additionalProperties: false, properties: { shotIds: ids } } }
  }, async request => {
    try { return await ingestion.revert(request.body.shotIds) }
    catch (error) { throw Object.assign(error as Error, { statusCode: 409 }) }
  })
  server.get('/api/ingestion', async () => ({ ...await ingestion.status(), libraryDeleting: catalogue.deleting }))
  server.post('/api/ingestion/library/refresh', () => { application.invalidate(); return ingestion.refreshLibrary() })
  server.post<{ Body: { shotIds: string[]; includeSynced?: boolean } }>('/api/ingestion/review', {
    schema: { body: { type: 'object', required: ['shotIds'], additionalProperties: false, properties: { shotIds: ids, includeSynced: { type: 'boolean' } } } }
  }, async request => {
    try { return await ingestion.preview(request.body.shotIds, request.body.includeSynced) }
    catch (error) { throw Object.assign(error as Error, { statusCode: 409 }) }
  })
  server.post<{ Body: { token: string; shotIds: string[] } }>('/api/ingestion', {
    schema: { body: { type: 'object', required: ['token', 'shotIds'], additionalProperties: false,
      properties: { shotIds: ids, token: { type: 'string', maxLength: 64 } } } }
  }, async request => {
    try { return await ingestion.submit(request.body.token, request.body.shotIds) }
    catch (error) { throw Object.assign(error as Error, { statusCode: 409 }) }
  })
  server.post('/api/work/stop', () => ingestion.stop())
  server.post<{ Body: { queue: WorkQueue; pause: boolean } }>('/api/work/queue', {
    schema: { body: { type: 'object', required: ['queue', 'pause'], additionalProperties: false,
      properties: { queue: { type: 'string', enum: ['proxy', 'commit', 'sync'] }, pause: { type: 'boolean' } } } }
  }, request => ingestion.controlQueue(request.body.queue, request.body.pause))
  server.post('/api/work/refresh', () => ingestion.refreshWork())
  server.delete<{ Params: { id: string } }>('/api/ingestion/errors/:id', {
    schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string', maxLength: 64 } } } }
  }, (request, reply) => { ingestion.dismissError(request.params.id); return reply.code(204).send() })
  server.post('/api/work/resume', () => ingestion.resume())
  server.post('/api/work/configure', async () => {
    const saved = await configuration()
    await proxies.setWorkerEnabled(!!saved.workerMode)
    if (proxies.canProcess()) {
      await ingestion.controlQueue('proxy', false)
      await refresh()
    }
    return ingestion.status()
  })
  workspace.scanner.onChange = change => { onShotsChanged?.(change); proxies.schedule(); ingestion.backgroundChanged() }
  server.addHook('onReady', async () => { workspace.startMonitoring(); void ingestion.status().catch(error => server.log.warn(error)) })

  if (thumbnailCacheDirectory && !cacheRoot) {
    server.addHook('onClose', async () => {
      await ingestion.close()
      try {
        await assertWritable?.()
        const result = await pruneThumbnailCache(thumbnailCacheDirectory)
        if (result.removed) server.log.info({ removed: result.removed }, 'Expired thumbnail cache files removed')
        if (result.failed) server.log.warn({ failed: result.failed }, 'Some expired thumbnail cache files could not be removed')
      } catch (error) {
        server.log.warn({ err: error }, 'Thumbnail cache cleanup failed')
      }
    })
  }

  server.addHook('onRequest', async (request, reply) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      await reply.code(401).send({ error: 'Unauthorized' })
    }
  })

  server.get('/api/health', async (): Promise<BackendHealth> => ({
    status: 'ok',
    service: 'shot-manager-backend',
    mode: 'development-only'
  }))

  server.get('/api/application-status', () => application.status())
  server.get('/api/organization/vocabulary', () => workspace.scanner.vocabulary())
  const optionProperties = Object.fromEntries(['identity', 'series', 'project', 'tags'].map(field => [field, {
    type: 'array', maxItems: 1000, items: { type: 'string', maxLength: 128 }
  }]))
  server.post<{ Body: TagVocabulary }>('/api/organization/vocabulary/preview', {
    schema: { body: { type: 'object', required: ['identity', 'project', 'tags'], additionalProperties: false, properties: optionProperties } }
  }, request => {
    let removals: TagVocabulary
    try { removals = validateOptionRemovals(request.body) }
    catch (error) { throw Object.assign(error as Error, { statusCode: 400 }) }
    return workspace.previewOptions(removals)
  })
  server.patch<{ Body: TagVocabulary & { reviewToken: string } }>('/api/organization/vocabulary', {
    schema: { body: { type: 'object', required: ['identity', 'project', 'tags', 'reviewToken'], additionalProperties: false,
      properties: { ...optionProperties, reviewToken: { type: 'string', pattern: '^[a-f0-9]{64}$' } } } }
  }, request => {
    const { reviewToken, ...values } = request.body
    let removals: TagVocabulary
    try { removals = validateOptionRemovals(values) }
    catch (error) { throw Object.assign(error as Error, { statusCode: 400 }) }
    return workspace.saveOptions(removals, reviewToken)
  })
  const optionName = { type: 'string', minLength: 1, maxLength: 512 }
  const nullableName = { anyOf: [optionName, { type: 'null' }] }
  server.patch<{ Body: LinkChanges }>('/api/organization/links', {
    schema: { body: { type: 'object', additionalProperties: false, properties: {
      identities: { type: 'object', maxProperties: 1000, additionalProperties: { type: 'string', maxLength: 8 } },
      series: { type: 'object', maxProperties: 1000, additionalProperties: nullableName },
      projects: { type: 'object', maxProperties: 1000, additionalProperties: { type: 'object', required: ['identity', 'series'], additionalProperties: false,
        properties: { identity: nullableName, series: nullableName } } },
    } } }
  }, async request => {
    try { return await workspace.scanner.organization.setLinks(request.body) }
    catch (error) { throw Object.assign(error as Error, { statusCode: (error as { statusCode?: number }).statusCode ?? 400 }) }
  })
  server.patch<{ Body: { shotIds: string[]; action: OrganizationAction } }>('/api/organization', {
    schema: { body: { type: 'object', required: ['shotIds', 'action'], additionalProperties: false, properties: {
      shotIds: { type: 'array', minItems: 1, maxItems: 1000, items: { type: 'string', pattern: '^[a-f0-9]{64}$' } },
      action: { type: 'object', required: ['field', 'operation', 'value'], additionalProperties: false, properties: {
        field: { type: 'string', enum: ['identity', 'series', 'project', 'scene', 'sequence', 'shot', 'take', 'camera', 'rank', 'role', 'primaryAudio', 'tags', 'notes', 'all'] },
        operation: { type: 'string', enum: ['add', 'remove', 'set', 'clear'] }, value: { type: 'string', maxLength: 10000 }
      } }
    } } }
  }, (request) => {
    let action: OrganizationAction
    try { action = validateOrganizationAction(request.body.action) }
    catch (error) { throw Object.assign(error as Error, { statusCode: 400 }) }
    return workspace.scanner.updateOrganization(request.body.shotIds, action)
  })
  server.get('/api/cache', () => workspace.scanner.cacheSummary())
  server.delete('/api/cache', () => workspace.scanner.clearCache())
  server.get('/api/local-data', () => workspace.localDataSummary())
  server.delete('/api/local-data', {
    schema: { body: { type: 'object', required: ['confirm'], additionalProperties: false,
      properties: { confirm: { type: 'boolean', const: true } } } }
  }, async () => {
    workspace.scanner.assertNoIngestion()
    const paused = proxies.status().paused
    await proxies.stop()
    try { return await workspace.clearLocalData() }
    finally { if (!paused) proxies.resume() }
  })
  server.get('/api/shots', () => workspace.scanner.snapshot())
  server.get<{ Params: { id: string } }>('/api/shots/:id/details', (request) => workspace.scanner.details(request.params.id))
  server.get<{ Params: { id: string } }>('/api/shots/:id/media/original', {
    schema: { params: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', pattern: '^[a-f0-9]{64}$' }
    } } }
  }, async (request, reply) => {
    const asset = await workspace.scanner.openVideo(request.params.id)
    return sendVideo(request, reply, asset.file, asset.path)
  })
  server.get<{ Params: { id: string } }>('/api/shots/:id/thumbnail', async (request) => ({
    dataUrl: await workspace.scanner.thumbnail(request.params.id)
  }))
  server.put<{ Params: { id: string }; Body: { dataUrl: string } }>('/api/shots/:id/thumbnail', {
    bodyLimit: 3000100,
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^[a-f0-9]{64}$' } } },
      body: { type: 'object', required: ['dataUrl'], additionalProperties: false, properties: {
        dataUrl: { type: 'string', maxLength: 3000000, pattern: '^data:image/jpeg;base64,' }
      } }
    }
  }, async (request, reply) => {
    await workspace.scanner.setThumbnail(request.params.id, request.body.dataUrl)
    return reply.code(204).send()
  })
  server.addHook('onClose', async () => {
    const activeClipIds = new Set(workspace.scanner.snapshot().shots.map(shot => shot.id))
    // Each shutdown step is timed so a slow quit names the step that held it.
    const timed = async (step: string, run: () => Promise<unknown>) => {
      const started = Date.now()
      try { await run() } finally {
        const ms = Date.now() - started
        server.log.info({ step, ms }, 'Shutdown step finished')
        // The desktop app keeps these so a slow quit can be reported in Session diagnostics on the next launch.
        process.parentPort?.postMessage({ type: 'shutdown-step', step, ms })
      }
    }
    await timed('ingestion', () => ingestion.close()); await timed('proxies', () => proxies.close())
    await timed('catalogue', () => catalogue.close()); await timed('workspace', () => workspace.close())
    if (cacheRoot) await timed('cache retention', async () => {
      try {
        await assertWritable?.()
        const result = await pruneManagedCache(cacheRoot, 90, Date.now(), activeClipIds)
        if (result.removed) server.log.info({ removed: result.removed }, 'Expired Cache files removed')
        if (result.failed) server.log.warn({ failed: result.failed }, 'Some expired Cache files could not be removed')
      } catch (error) { server.log.warn({ err: error }, 'Cache retention cleanup failed') }
    })
  })
  server.post<{ Body: { path: string } }>('/api/workspace/discover', {
    schema: { body: { type: 'object', required: ['path'], additionalProperties: false, properties: { path: { type: 'string', pattern: '^/', minLength: 1, maxLength: 32768 } } } }
  }, (request) => workspace.add(request.body.path))

  return server
}
