import type { PurgeReport } from '../../../../shared/api'

/** What compacting freed, in the unit a person reads. */
function freedText(bytes: number): string {
  return bytes < 1024 * 1024 ? `${String(Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Settings → Privacy's line after "Purge caches and logs": what went, and that the database was rewritten. */
export function purgeResultText(r: PurgeReport): string {
  const kept = r.securityLogKept ? ` ${r.securityLogKept}` : ''
  return `Purged: ${String(r.blobs)} unused images, ${String(r.tempDirs)} temporary folders, the diagnostic log and the AI activity record. The database was rewritten and is ${freedText(r.bytesFreed)} smaller.${kept}`
}
