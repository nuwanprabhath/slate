import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ElectronApplication, Page } from '@playwright/test'
import { expect, MOD, test } from '../fixtures'
import { builtinTheme } from '../../src/shared/theme/builtins'
import { auditUi } from './audit'
import { NARROW, settled, sizeWindow, WIDE } from './review'

/**
 * The Folio family, which reviewUi's four themes do not include. The page is a sheet on a darker frame, so a
 * colour that reads on one can fail on the other; each state is audited in all three at both widths.
 */
const FOLIOS = ['folio', 'folio-dark', 'folio-classic'] as const
const SHOTS = resolve(__dirname, '..', '..', '..', '..', 'ui-review', 'shots')

async function review(app: ElectronApplication, page: Page, name: string, open: () => Promise<void> = async () => {}, close: () => Promise<void> = async () => {}): Promise<void> {
  mkdirSync(SHOTS, { recursive: true })
  const found: string[] = []
  for (const theme of FOLIOS) {
    const id = `builtin:${theme}`
    await page.evaluate((themeId) => window.slate.settings.set({ themeId, followSystem: false }), id)
    const bg = await page.evaluate((hex) => {
      const probe = document.createElement('i')
      probe.style.color = hex
      return document.body.appendChild(probe) && [getComputedStyle(probe).color, probe.remove()][0]
    }, builtinTheme(id)!.spec.palette['toolbar-bg']!)
    await expect.poll(() => page.locator('.toolbar').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(bg)
    for (const width of [NARROW, WIDE]) {
      await sizeWindow(app, page, width, 820)
      await page.mouse.move(1, 819)
      await settled(page)
      await open()
      await settled(page)
      const shot = `${name}--${theme}-${String(width)}.png`
      await page.screenshot({ path: resolve(SHOTS, shot), animations: 'disabled' })
      for (const v of await page.evaluate(auditUi, {})) found.push(`${JSON.stringify(v)} (${shot})`)
      await close()
    }
  }
  expect.soft(found, `UI audit of "${name}"`).toEqual([])
}

test('UI: Folio themes, the library, a box in edit, its menus and the find bar', async ({ app, page }) => {
  test.setTimeout(240_000)
  await page.getByTestId('add-section').click()
  await page.getByTestId('inline-rename').fill('Field work')
  await page.keyboard.press('Enter')
  await page.getByTestId('canvas').click({ position: { x: 120, y: 200 } })
  await page.keyboard.type('Collect the plot sheets, then check the ')
  await page.keyboard.press(`${MOD}+b`)
  await page.keyboard.type('northern transect')
  await review(app, page, 'folio-editing')
  await review(app, page, 'folio-colour-menu', () => page.getByTestId('tb-color-menu').click(), () => page.keyboard.press('Escape'))
  await review(app, page, 'folio-notebook-menu', () => page.getByTestId('notebook-picker').click(), () => page.keyboard.press('Escape'))
  await review(app, page, 'folio-section-menu', () => page.getByTestId('section-item').first().click({ button: 'right' }), () => page.keyboard.press('Escape'))
})

test('UI: Folio themes, every settings section', async ({ app, page }) => {
  test.setTimeout(300_000)
  await page.getByTestId('activity-settings').click()
  const ids = await page.locator('[data-testid^="settings-nav-"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')!))
  expect(ids.length).toBeGreaterThan(5)
  for (const id of ids) {
    await page.getByTestId(id).click()
    await review(app, page, `folio-${id.replace('settings-nav-', 'settings-')}`)
  }
})
