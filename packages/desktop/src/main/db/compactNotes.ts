// Compacting the open notes (GDPR-04): the app's own connections close in closeOpenServices' order, the file is
// rewritten by compactDatabase, and the services reopen on it, whatever happened in between.
import { Locked, type KeyRing } from '../vault/keyring'
import type { VaultBusy } from '../vault/busy'
import { closeOpenServices, type Services } from '../services'
import type { SyncService } from '../sync/syncService'
import { checkCompactionSpace, compactDatabase, type CompactStep } from './migrateToEncrypted'

/** Refused while a vault change (encryption, a rejoin, a key change, erase all) runs: it rewrites the same files. */
export class CompactWhileMigrating extends Error {
  constructor() {
    super('Wait for the encryption in progress to finish, then purge again.')
    this.name = 'CompactWhileMigrating'
  }
}

type SyncControl = Pick<SyncService, 'isPaused' | 'pause' | 'start'>
type OpenNotes = Pick<Services, 'keyRing' | 'muteEvents' | 'stopSync' | 'closeWatch' | 'closeDatabases'> & { sync: SyncControl }

export interface CompactNotesDeps {
  /** The one-vault-change-at-a-time lock (index.ts); compaction holds it, so no migration starts meanwhile. */
  busy: Pick<VaultBusy, 'running' | 'run'>
  /** An unfinished migration waits for the person (vault state `migrating`). */
  migrating: () => boolean
  /**
   * False once a lock has begun (vault state `locking`) or the notes are closed. runLock closes the services it read
   * before awaiting the windows' flush, so services a compaction reopened in that wait would outlive the lock.
   */
  notesOpen: () => boolean
  services: () => OpenNotes
  /** The database the open services use. */
  dbFile: () => string
  /** The windows' pending writes, before anything closes. */
  flush: () => Promise<void>
  stopMcp: () => Promise<void>
  startMcp: () => Promise<void>
  /** Opens the services again on `dbFile`, sync not started (index.ts startServices(…, false)). */
  reopen: (keyRing: KeyRing | null, dbFile: string) => { sync: SyncControl }
  /** For tests. */
  freeBytes?: (dir: string) => number
  afterStep?: (step: CompactStep) => void
}

/**
 * Closes the notes, compacts the database and reopens it. Refused (nothing closed) during a vault change, once a lock
 * began, or with too little disk. A pause someone holds on sync (`pause`) is held again on the reopened service before it starts.
 */
export async function compactNotes(deps: CompactNotesDeps): Promise<{ before: number; after: number }> {
  if (deps.migrating() || deps.busy.running) throw new CompactWhileMigrating()
  if (!deps.notesOpen()) throw new Locked()
  return deps.busy.run(async () => {
    if (deps.migrating()) throw new CompactWhileMigrating()
    if (!deps.notesOpen()) throw new Locked()
    const svc = deps.services()
    const file = deps.dbFile()
    checkCompactionSpace(file, deps.freeBytes)
    const keyRing = svc.keyRing
    // Read now: the ring outlives the services (only a lock closes it), and the handle keys the copy.
    const key = keyRing?.get('lk') ?? null
    const paused = svc.sync.isPaused
    await deps.stopMcp()
    await closeOpenServices(svc, { flush: deps.flush })
    try {
      return compactDatabase({ file, key, ...(deps.freeBytes ? { freeBytes: deps.freeBytes } : {}), ...(deps.afterStep ? { afterStep: deps.afterStep } : {}) })
    } finally {
      const next = deps.reopen(keyRing, file)
      if (paused) await next.sync.pause()
      next.sync.start()
      await deps.startMcp()
    }
  })
}
