import type { Page } from '@playwright/test'
import { expect, MOD, test } from '../fixtures'
import type { PrivacyStatus } from '../../src/shared/api'
import { reviewUi } from './review'
import { stubInvoke, stubInvokeError } from './states'

async function openPrivacy(p: Page): Promise<void> {
  if (!(await p.getByTestId('settings-dialog').isVisible())) await p.keyboard.press(`${MOD}+,`)
  await p.getByTestId('settings-nav-privacy').click()
  await expect(p.getByTestId('privacy-section')).toBeVisible()
}

const close = (p: Page) => p.keyboard.press('Escape')
const scroll = '[data-testid="settings-body"]'

test('UI: Privacy with two grants, one kept from before strict mode', async ({ app, page }) => {
  test.setTimeout(300_000)
  await expect(page.getByTestId('canvas')).toBeVisible()
  await page.evaluate(() => window.slate.privacy.grant('githubSignIn'))
  const s = await page.evaluate(() => window.slate.privacy.status())
  const withLegacy: PrivacyStatus = { ...s, consents: { ...s.consents, updates: { grantedAt: 1, textVersion: 1, source: 'legacy' } }, legacy: ['updates'] }
  await stubInvoke(app, 'privacy:status', withLegacy)
  await reviewUi(app, page, 'privacy grants', { scroll, close, open: async (p) => {
    await openPrivacy(p)
    await expect(p.getByTestId('privacy-consent-updates')).toContainText('Kept from before strict mode')
  } })
})

test('UI: Privacy strict mode off confirmation', async ({ app, page }) => {
  test.setTimeout(300_000)
  await expect(page.getByTestId('canvas')).toBeVisible()
  await reviewUi(app, page, 'privacy strict off', { scroll, close, open: async (p) => {
    await openPrivacy(p)
    await p.getByTestId('privacy-strict').uncheck()
    await expect(p.getByTestId('privacy-strict-off-list')).toBeVisible()
  } })
})

test('UI: Privacy security log shown, and Clear disabled under fips-140-3', async ({ app, page }) => {
  test.setTimeout(300_000)
  await expect(page.getByTestId('canvas')).toBeVisible()
  const s = await page.evaluate(() => window.slate.privacy.status())
  await stubInvoke(app, 'privacy:status', { ...s, profile: 'fips-140-3' })
  const line = '2026-11-26T10:30:00.000Z info security unlock {"method":"password","outcome":"ok"}'
  await stubInvoke(app, 'privacy:security-log-read', Array.from({ length: 40 }, () => line).join('\n'))
  await reviewUi(app, page, 'privacy security log fips', { scroll, close, open: async (p) => {
    await openPrivacy(p)
    await expect(p.getByTestId('privacy-log-clear')).toBeDisabled()
    await expect(p.getByTestId('privacy-log-fips')).toBeVisible()
    await p.getByTestId('privacy-log-view').click()
    await expect(p.getByTestId('privacy-log-text')).toBeVisible()
  } })
})

test('UI: Privacy erase all, typed confirmation with sync on (unencrypted git remote)', async ({ app, page }) => {
  test.setTimeout(300_000)
  await expect(page.getByTestId('canvas')).toBeVisible()
  await page.evaluate(() => window.slate.settings.set({ syncProvider: 'git', git: { remoteUrl: 'git@github.com:someone-with-a-long-name/my-slate-notes-repository.git', branch: 'main', auth: 'system' } }))
  await reviewUi(app, page, 'privacy erase all sync on', { scroll, close, open: async (p) => {
    await openPrivacy(p)
    await expect(p.getByTestId('privacy-replace-remote')).toBeDisabled()
    await expect(p.getByTestId('privacy-replace-remote-help')).toContainText('coming in the next release')
    await p.getByTestId('privacy-erase-all').click()
    await expect(p.getByTestId('privacy-all-remote')).toBeVisible()
    await p.getByTestId('privacy-all-typed').fill('ERA')
  } })
})

test('UI: Privacy purge confirmation and an export result', async ({ app, page }) => {
  test.setTimeout(300_000)
  await expect(page.getByTestId('canvas')).toBeVisible()
  await stubInvoke(app, 'privacy:export', { folder: '/Users/someone-with-a-long-name/Documents/Slate export 2026-11-26T10-30-00Z', pages: 128, images: 42, bytes: 1234567 })
  await reviewUi(app, page, 'privacy export and purge', { scroll, close, open: async (p) => {
    await openPrivacy(p)
    await p.getByTestId('privacy-export').click()
    await expect(p.getByTestId('privacy-data-note')).toContainText('Exported 128 pages')
    await p.getByTestId('privacy-purge').click()
    await expect(p.getByTestId('privacy-purge-confirm')).toBeVisible()
  } })
})

test('UI: Privacy purge result, the database rewritten and what it freed', async ({ app, page }) => {
  test.setTimeout(300_000)
  await expect(page.getByTestId('canvas')).toBeVisible()
  await stubInvoke(app, 'privacy:purge', { scope: 'all', blobs: 12, tempDirs: 2, bytesFreed: 48_234_496, logsCleared: true, auditCleared: true, securityLogKept: 'A fips-140-3 vault keeps the security log (audit AU-2), so it was not cleared.' })
  await reviewUi(app, page, 'privacy purge done', { scroll, close, open: async (p) => {
    await openPrivacy(p)
    await p.getByTestId('privacy-purge').click()
    await p.getByTestId('privacy-purge-confirm-yes').click()
    await expect(p.getByTestId('privacy-data-note')).toContainText('The database was rewritten and is 46.0 MB smaller.')
    await expect(p.getByTestId('privacy-purge')).toBeEnabled()
  } })
})

test('UI: Privacy purge busy, the database being rewritten', async ({ app, page }) => {
  test.setTimeout(300_000)
  await expect(page.getByTestId('canvas')).toBeVisible()
  // Main never answers, so the busy state holds while it is looked at.
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('privacy:purge')
    ipcMain.handle('privacy:purge', () => new Promise(() => undefined))
  })
  await reviewUi(app, page, 'privacy purge busy', { scroll, close, open: async (p) => {
    await openPrivacy(p)
    await p.getByTestId('privacy-purge').click()
    await p.getByTestId('privacy-purge-confirm-yes').click()
    await expect(p.getByTestId('privacy-data-note')).toHaveText('Purging and rewriting the database…')
    await expect(p.getByTestId('privacy-purge')).toBeDisabled()
    await expect(p.getByTestId('privacy-export')).toBeDisabled()
  } })
})

/** Main's own refusals (compactNotes.ts, migrateToEncrypted.ts), word for word: nothing was purged or rewritten. */
const PURGE_REFUSALS: Array<[string, string]> = [
  ['encryption in progress', 'Wait for the encryption in progress to finish, then purge again.'],
  ['low disk', 'Compacting the notes needs 1843 MB free on the disk, and 212 MB is free. Free some space and try again.'],
  ['notes open elsewhere', "Another program has your notes open (for example an AI agent's slate-mcp). Close it and try again."],
]

test('UI: Privacy purge refused: encryption in progress, low disk, another program holds the notes', async ({ app, page }) => {
  test.setTimeout(600_000)
  await expect(page.getByTestId('canvas')).toBeVisible()
  for (const [name, message] of PURGE_REFUSALS) {
    await stubInvokeError(app, 'privacy:purge', message)
    await reviewUi(app, page, `privacy purge refused ${name}`, { scroll, close, open: async (p) => {
      await openPrivacy(p)
      await p.getByTestId('privacy-purge').click()
      await p.getByTestId('privacy-purge-confirm-yes').click()
      await expect(p.getByTestId('privacy-data-note')).toHaveText(`Could not purge: ${message}`)
      await expect(p.getByTestId('privacy-purge')).toBeEnabled()
    } })
  }
})

test('UI: Privacy erase edit history, offered for a page never synced, then done', async ({ app, page }) => {
  test.setTimeout(300_000)
  await expect(page.getByTestId('canvas')).toBeVisible()
  await page.evaluate(() => window.slate.settings.set({ syncProvider: null }))
  // Something stored to erase: a page never edited has no history yet.
  await page.evaluate(() =>
    (window as unknown as { slateTest: { addBox(x: number, y: number, blocks: unknown[]): string } }).slateTest.addBox(40, 40, [{ type: 'paragraph', content: [{ type: 'text', text: 'Words to keep' }] }]),
  )
  await reviewUi(app, page, 'privacy erase history done', { scroll, close, open: async (p) => {
    await openPrivacy(p)
    await expect(p.getByTestId('privacy-erase')).toContainText('Only for a page that has never been synced')
    await p.getByTestId('privacy-erase-history').click()
    await expect(p.getByTestId('privacy-history-confirm')).toBeVisible()
    await p.getByTestId('privacy-history-confirm-yes').click()
    await expect(p.getByTestId('privacy-erase-note')).toContainText('edit history is erased')
    // The result sits under the action it answers, not under Erase all Slate data.
    await expect(p.locator('.privacy-erase-row', { has: p.getByTestId('privacy-erase-history') }).getByTestId('privacy-erase-note')).toBeVisible()
  } })
})

test('UI: Privacy erase edit history is disabled up front, with the reason, for a page that was synced', async ({ app, page }) => {
  test.setTimeout(300_000)
  await expect(page.getByTestId('canvas')).toBeVisible()
  await page.evaluate(() => window.slate.settings.set({ syncProvider: null }))
  await stubInvoke(app, 'privacy:history-erase-blocker', 'This page has been synced, so another device may have it. Its edit history can only be erased while it exists on this computer alone.')
  await reviewUi(app, page, 'privacy erase history synced', { scroll, close, open: async (p) => {
    await openPrivacy(p)
    await expect(p.getByTestId('privacy-erase-history')).toBeDisabled()
    await expect(p.locator('.privacy-erase-row', { has: p.getByTestId('privacy-erase-history') })).toContainText('another device may have it')
  } })
})

test('UI: Privacy erase all answered Cancel at main\'s own question says nothing was erased', async ({ app, page }) => {
  test.setTimeout(300_000)
  await expect(page.getByTestId('canvas')).toBeVisible()
  await stubInvoke(app, 'privacy:erase-all', false)
  await reviewUi(app, page, 'privacy erase all cancelled', { scroll, close, open: async (p) => {
    await openPrivacy(p)
    await p.getByTestId('privacy-erase-all').click()
    await p.getByTestId('privacy-all-typed').fill('ERASE')
    await p.getByTestId('privacy-all-confirm-yes').click()
    await expect(p.getByTestId('privacy-all-note')).toHaveText('Nothing was erased.')
    await expect(p.getByTestId('privacy-erase-all')).toBeEnabled()
  } })
})
