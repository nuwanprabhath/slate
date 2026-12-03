import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ElectronApplication, Page } from '@playwright/test'
import { createBoxAt, expect, launchApp, MOD, test } from './fixtures'
import { connectMcp, textOf } from './mcpClient'

const PASSWORD = 'e2e compact password'

async function unlock(page: Page): Promise<void> {
  await expect(page.getByTestId('lock-screen')).toBeVisible()
  await page.getByTestId('lock-secret').fill(PASSWORD)
  await page.getByTestId('lock-unlock').click()
}

/** An unlock or a lock opens a new window and destroys the old one (§15 N6): the one window left, once it is alone. */
async function onlyWindow(app: ElectronApplication): Promise<Page> {
  await expect.poll(() => app.windows().filter((w) => !w.isClosed()).length, { timeout: 15_000 }).toBe(1)
  return app.windows().find((w) => !w.isClosed())!
}

test('Purge caches and logs rewrites an encrypted database under its key: the notes, AI access and the lock keep working (GDPR-04)', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'slate-e2e-compact-'))
  const { app, page } = await launchApp(userData, { SLATE_TEST_ENCRYPT_PASSWORD: PASSWORD })
  const mcp = await connectMcp(userData)
  try {
    await unlock(page)
    await expect.poll(() => page.isClosed(), { timeout: 15_000 }).toBe(true)
    const current = await onlyWindow(app)
    await expect(current.getByTestId('canvas')).toBeVisible({ timeout: 15_000 })
    await createBoxAt(current, 120, 80)
    await current.keyboard.type('sealed words')
    await current.keyboard.press('Escape')
    await expect.poll(async () => (await mcp.client.callTool({ name: 'list_tree', arguments: {} })).isError ?? false, { timeout: 15_000 }).toBe(false)

    await current.keyboard.press(`${MOD}+,`)
    await current.getByTestId('settings-nav-privacy').click()
    await current.getByTestId('privacy-purge').click()
    await current.getByTestId('privacy-purge-confirm-yes').click()
    await expect(current.getByTestId('privacy-data-note')).toContainText(/The database was rewritten (and is .+ smaller|as a fresh copy)\./, { timeout: 30_000 })
    expect(readdirSync(userData).filter((n) => n.includes('.compact.'))).toEqual([])

    // The AI socket was closed for the rewrite and is serving the reopened notes again.
    await expect.poll(async () => (await mcp.client.callTool({ name: 'list_tree', arguments: {} })).isError ?? false, { timeout: 15_000 }).toBe(false)
    expect(textOf(await mcp.client.callTool({ name: 'list_tree', arguments: {} }))).not.toContain('locked')

    // Lock and unlock: the rewritten file opens under the same key, with the note in it.
    await current.evaluate(() => window.slate.vault.lock())
    await expect.poll(() => current.isClosed(), { timeout: 15_000 }).toBe(true)
    const lock = await onlyWindow(app)
    await unlock(lock)
    await expect.poll(() => lock.isClosed(), { timeout: 15_000 }).toBe(true)
    const reopened = await onlyWindow(app)
    await expect(reopened.getByTestId('box-editor')).toHaveText('sealed words', { timeout: 15_000 })
  } finally {
    await mcp.close()
    await app.close()
  }
})
