import { describe, expect, it } from 'vitest'
import type { PurgeReport } from '../../../../shared/api'
import { purgeResultText } from './purgeText'

const report = (over: Partial<PurgeReport> = {}): PurgeReport => ({ scope: 'all', blobs: 3, tempDirs: 1, bytesFreed: 0, logsCleared: true, auditCleared: true, ...over })

describe('Settings → Privacy: the purge result line (GDPR-04)', () => {
  it('says the database was rewritten, and what it freed in KB or MB', () => {
    expect(purgeResultText(report({ bytesFreed: 600 * 1024 }))).toBe(
      'Purged: 3 unused images, 1 temporary folder, the diagnostic log and the AI activity record. The database was rewritten and is 600 KB smaller.',
    )
    expect(purgeResultText(report({ bytesFreed: 5 * 1024 * 1024 + 300 * 1024 }))).toContain('is 5.3 MB smaller.')
  })

  it('says why the security log was kept under fips-140-3', () => {
    expect(purgeResultText(report({ securityLogKept: 'A fips-140-3 vault keeps the security log.' }))).toMatch(/rewritten as a fresh copy\. A fips-140-3 vault keeps the security log\.$/)
  })

  it('counts in the singular for one, and says nothing about size when the copy freed under 1 KB', () => {
    expect(purgeResultText(report({ blobs: 1, tempDirs: 0, bytesFreed: 300 }))).toBe(
      'Purged: 1 unused image, 0 temporary folders, the diagnostic log and the AI activity record. The database was rewritten as a fresh copy.',
    )
  })
})
