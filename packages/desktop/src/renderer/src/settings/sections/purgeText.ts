import type { PurgeReport } from '../../../../shared/api'

const count = (n: number, one: string, many: string): string => `${String(n)} ${n === 1 ? one : many}`

/** What compacting freed, in the unit a person reads; under 1 KB says nothing about size rather than "0 KB smaller". */
function rewrittenText(bytes: number): string {
  if (bytes < 1024) return 'The database was rewritten as a fresh copy.'
  const size = bytes < 1024 * 1024 ? `${String(Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `The database was rewritten and is ${size} smaller.`
}

/** Settings → Privacy's line after "Purge caches and logs": what went, and that the database was rewritten. */
export function purgeResultText(r: PurgeReport): string {
  const kept = r.securityLogKept ? ` ${r.securityLogKept}` : ''
  return `Purged: ${count(r.blobs, 'unused image', 'unused images')}, ${count(r.tempDirs, 'temporary folder', 'temporary folders')}, the diagnostic log and the AI activity record. ${rewrittenText(r.bytesFreed)}${kept}`
}
