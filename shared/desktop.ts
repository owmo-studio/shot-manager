import type { IngestReview, IngestStatus, StopScope, WorkQueue } from './ingestion'
import type { DiscoveryRequest, ShotChange, ShotCollection, ShotDetails } from './shots'
import type { ViewingLut, ViewingProfile } from './viewing'
import type { ExportPrimary, OptionRemovalPlan, OptionRemovals, OrganizationAction, TagVocabulary } from './organization'
import type { IPCResult } from './errors'
import type { LibraryCollection, LibraryDeleteReview, LibraryDeleteStarted, OrphanDataReview, OrphanDataResult } from './library'
import type { ExportContents, SyncReview } from './sync'
import type { ProcessingKind, ReprocessProgress } from './library'

export interface BackendHealth {
  status: 'ok'
  service: 'shot-manager-backend'
  mode: 'development-only'
}

export interface ApplicationStatus {
  level: 'ready' | 'warning' | 'error'
  message: string
  detail?: string
}

export type BackendStatus =
  | { state: 'connected'; health: BackendHealth; application?: ApplicationStatus }
  | { state: 'starting' | 'unavailable'; message: string }

export interface AppConfiguration {
  version: 1
  libraryPath: string | null
  workerMode?: boolean
  startHidden?: boolean
  // Hidden preferences: the preview player's Proxy (default off) and LUT (default on) toggles,
  // remembered across launches. Not shown in Configuration.
  previewProxy?: boolean
  previewLut?: boolean
  libraryMount?: string
  scratchPath?: string | null
  scratchMount?: string
}

export type PreviewPreference = 'proxy' | 'lut'

// Opaque capability for a directory selected by the native picker; not yet saved.
export interface LocationChoice { token: string; path: string }
export interface LocationChanges { workerMode?: boolean; library?: string | null }
export interface CacheSelection { metadata: boolean; thumbnails: boolean; fingerprints: boolean; proxies: boolean; catalogue?: boolean }

export interface CacheSummary {
  bytes: number
  files: number
}

export interface CacheInventory {
  catalogue?: CacheSummary
  metadata: CacheSummary
  thumbnails: CacheSummary
  fingerprints: CacheSummary
  proxies: CacheSummary
  total: CacheSummary
}

export interface LocalDataSummary extends CacheSummary {
  options: number
  brands: number
  productions: number
  tags: number
  records: number
  fingerprints: number
  clips: number
}

// `shot` is the display name; `shotId` lets the entry reveal its shot in the main window.
export interface DiagnosticEntry { operation: string; message: string; shot?: string; shotId?: string; time: number; count: number }

// A clip whose Take looks wrong, or a null message once it doesn't.
export interface TakeNote { shotId: string; shot: string; message: string | null }

export interface DesktopAPI {
  openWorkerRequirements: () => Promise<void>
  clearDiagnostics: () => Promise<void>
  // Keeps at most one Take entry per clip in Session diagnostics.
  noteTakeIssues: (notes: TakeNote[]) => Promise<void>
  // With a shot ID, the viewer scrolls to and highlights that shot's latest entry.
  openDiagnostics: (shotId?: string) => Promise<void>
  getDiagnostics: () => Promise<DiagnosticEntry[]>
  onDiagnosticsChanged: (listener: () => void) => () => void
  onDiagnosticsFocus: (listener: (shotId: string) => void) => () => void
  // From the diagnostics viewer: select and scroll to the shot in the main window.
  revealShot: (shotId: string) => Promise<void>
  onRevealShot: (listener: (shotId: string) => void) => () => void
  chooseSyncDestination: () => Promise<LocationChoice | null>
  reviewLibrarySync: (shotIds: string[], destinationToken: string, contents?: ExportContents) => Promise<SyncReview>
  startLibrarySync: (token: string, shotIds: string[], primary?: ExportPrimary) => Promise<IngestStatus>
  getLibrary: () => Promise<LibraryCollection>
  resumeLibraryPolling: () => Promise<void>
  retryProcessing: (ids?: string | string[]) => Promise<LibraryCollection>
  refreshCatalogue: () => Promise<LibraryCollection>
  onLibraryChanged: (listener: (change: ShotChange) => void) => () => void
  getLibraryVocabulary: () => Promise<TagVocabulary>
  updateLibraryOrganization: DesktopAPI['updateOrganization']
  revertLibraryOrganization: DesktopAPI['revertOrganization']
  reviewLibraryCommit: DesktopAPI['reviewIngest']
  startLibraryCommit: DesktopAPI['startIngest']
  reviewLibraryDelete: (shotIds: string[]) => Promise<LibraryDeleteReview>
  deleteLibraryClips: (token: string, shotIds: string[]) => Promise<LibraryDeleteStarted>
  setReprocessEnabled: (enabled: boolean) => Promise<void>
  onReprocessRequested: (listener: () => void) => () => void
  reviewReprocess: (ids: string[]) => Promise<{ token: string; clips: { id: string; filename: string }[]; skipped?: { filename: string; reason: string }[] }>
  startReprocess: (token: string, ids: string[], kinds: ProcessingKind[]) => Promise<{ shots: number }>
  onReprocessProgress: (listener: (progress: ReprocessProgress) => void) => () => void
  onOrphanCleanupRequested: (listener: () => void) => () => void
  reviewOrphanedData: () => Promise<OrphanDataReview>
  deleteOrphanedData: (token: string, fileIds: number[]) => Promise<{ files: number }>
  getLibraryThumbnail: DesktopAPI['getShotThumbnail']
  setLibraryThumbnail: DesktopAPI['setShotThumbnail']
  getLibraryDetails: DesktopAPI['getShotDetails']
  getIngestStatus: () => Promise<IngestStatus>
  refreshLibrary: () => Promise<IngestStatus>
  controlQueue: (queue: WorkQueue, pause: boolean) => Promise<IngestStatus>
  onIngestChanged: (listener: (status: IngestStatus) => void) => () => void
  reviewIngest: (shotIds: string[], includeSynced?: boolean) => Promise<IngestReview>
  startIngest: (token: string, shotIds: string[]) => Promise<IngestStatus>
  stopAllWork: () => Promise<IngestStatus>
  resumeWork: () => Promise<IngestStatus>
  dismissIngestError: (eventId: string) => Promise<void>
  getSaveStatus: () => Promise<SaveStatus>
  onSaveStatusChanged: (listener: (status: SaveStatus) => void) => () => void
  retryOrganizationSaves: () => Promise<void>
  previewConfigurationOptions: (removals: OptionRemovals) => Promise<OptionRemovalPlan>
  saveConfigurationOptions: (removals: OptionRemovals, reviewToken: string) => Promise<{ vocabulary: TagVocabulary; collection: ShotCollection }>
  flushOrganizationText: () => Promise<void>
  getLocalDataSummary: () => Promise<LocalDataSummary>
  clearLocalData: (selection: CacheSelection) => Promise<{ collection: ShotCollection; configuration: AppConfiguration; workspaceReset: boolean }>
  browseCache: () => Promise<void>
  getCacheInventory: () => Promise<CacheInventory>
  getTagVocabulary: () => Promise<TagVocabulary>
  updateOrganization: (shotIds: string[], action: OrganizationAction) => Promise<{ collection: ShotCollection; vocabulary: TagVocabulary }>
  revertOrganization: (shotIds: string[]) => Promise<{ collection: ShotCollection; vocabulary: TagVocabulary }>
  getConfiguration: () => Promise<AppConfiguration>
  chooseLibrary: () => Promise<LocationChoice | null>
  saveConfigurationLocations: (changes: LocationChanges) => Promise<{ configuration: AppConfiguration; warning?: string; workerSetup?: import('./ingestion').WorkerSetupInstructions; workspaceReset?: boolean }>
  getCacheSummary: () => Promise<CacheSummary>
  clearCache: () => Promise<CacheSummary>
  getBackendStatus: () => Promise<BackendStatus>
  chooseClips: () => Promise<DiscoveryRequest | null>
  addDroppedClips: (file: File) => Promise<DiscoveryRequest>
  getShots: () => Promise<ShotCollection>
  cancelClips: (shotIds: string[], kind?: StopScope, libraryCommitIds?: string[]) => Promise<ShotCollection>
  ejectClips: (shotIds: string[]) => Promise<ShotCollection>
  onShotsChanged: (listener: (change: ShotChange) => void) => () => void
  getShotThumbnail: (id: string) => Promise<string | null>
  setShotThumbnail: (id: string, dataUrl: string) => Promise<void>
  hasPreviewProxy: (id: string) => Promise<boolean>
  setPreviewPreference: (name: PreviewPreference, enabled: boolean) => Promise<void>
  getShotDetails: (id: string) => Promise<ShotDetails>
  getViewingLut: (profile: ViewingProfile) => Promise<ViewingLut | null>
}

export interface SaveStatus { pending: number; failed: number; error?: string; closing?: boolean; shutdownPhase?: 'saving' | 'backend' }

// Error data crosses contextBridge as plain values; renderer constructs its own Error.
export type DesktopBridge = { [K in keyof DesktopAPI]: DesktopAPI[K] extends (...args: infer A) => Promise<infer R>
  ? (...args: A) => Promise<IPCResult<R>> : DesktopAPI[K] }
