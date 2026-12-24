import { generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- plain JavaScript with no declaration file; the calls below pin its shape
import { checkHalf, MAC_BUILD_MESSAGE, macRecord, macState, readRecord } from '../../scripts/ci/mac-half.mjs'
// @ts-expect-error -- as above
import { BUILD, CHECKS, cleanEnv } from '../../scripts/mac-local.mjs'
// @ts-expect-error -- as above
import { CONFIRM_MESSAGE, MERGE_MESSAGE, UNLOCK_MESSAGE } from '../../scripts/agents/review-gate.mjs'
import { read } from './repo'

const REPO = 'nuwanprabhath/slate'
const SHA = 'a'.repeat(40)
const release = { sha: SHA, version: '1.2.3', repository: REPO }
const files = { 'Slate.dmg': '1'.repeat(64), 'Slate.zip': '2'.repeat(64), 'latest-mac.yml': '3'.repeat(64) }
const reports = { 'vitest-unit-mac.json': '4'.repeat(64) }
const lead = generateKeyPairSync('ed25519')
const publicKey = lead.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const signed = (message: string, key = lead.privateKey) => sign(null, Buffer.from(message), key).toString('base64')

describe("the record of what the maintainer's Mac built", () => {
  const text = (over: object = {}) => macRecord({ repository: REPO, commit: SHA, version: '1.2.3', files, reports, ...over }) as string
  const open = (t: string, signature = signed(MAC_BUILD_MESSAGE(t) as string)) => readRecord({ text: t, signature, publicKey, repository: REPO, commit: SHA, version: '1.2.3' }) as { files: object; reports: object }

  it('counts only with the lead key over exactly this text', () => {
    expect(open(text())).toMatchObject({ files, reports })
    const other = generateKeyPairSync('ed25519').privateKey
    expect(() => open(text(), signed(MAC_BUILD_MESSAGE(text()) as string, other))).toThrow(/not signed/)
    expect(() => open(text(), signed(MAC_BUILD_MESSAGE(text({ version: '1.2.4' })) as string))).toThrow(/not signed/)
    expect(() => open(text(), '')).toThrow(/not signed/)
    // Nothing else the lead key signs starts as this does.
    expect(() => open(text(), signed(text()))).toThrow(/not signed/)
    const first = (m: string) => m.split('\n')[0]
    const others = [UNLOCK_MESSAGE('b', 't'), CONFIRM_MESSAGE('s', 'h', 'x'), MERGE_MESSAGE('1', '2', 't')] as string[]
    expect(others.map(first)).not.toContain(first(MAC_BUILD_MESSAGE('') as string))
  })

  it('is refused for another commit, version or repository, and when it names a file the macOS half does not make', () => {
    for (const over of [{ commit: 'b'.repeat(40) }, { version: '1.2.4' }, { repository: 'x/slate' }]) expect(() => open(text(over)), JSON.stringify(over)).toThrow(/the record is for/)
    expect(() => open(text({ files: { ...files, 'evil.deb': '5'.repeat(64) } }))).toThrow(/evil\.deb, which it does not build/)
    expect(() => open(text({ files: { 'Slate.dmg': files['Slate.dmg'] } }))).toThrow(/reported no/)
    for (const over of [{ reports: {} }, { reports: { 'run.sh': '6'.repeat(64) } }, { reports: { '../x.json': '6'.repeat(64) } }, { files: { ...files, '../a.dmg': '5'.repeat(64) } }]) expect(() => open(text(over)), JSON.stringify(over)).toThrow(/neither a package nor a test report/)
  })
})

describe('the packages a candidate takes over', () => {
  const manifest = { format: 'slate-mac-half', repository: REPO, commit: SHA, runId: '7', files }
  const check = (over: object = {}) => checkHalf({ files, manifest, repository: REPO, commit: SHA, runId: '7', ...over }) as undefined

  it('are byte for byte the ones that run sealed for this commit', () => {
    expect(check()).toBeUndefined()
    expect(() => check({ files: { ...files, 'Slate.dmg': 'f'.repeat(64) } })).toThrow(/Slate\.dmg is not what was recorded/)
    expect(() => check({ files: { ...files, 'extra.zip': 'f'.repeat(64) } })).toThrow(/extra\.zip/)
    expect(() => check({ files: { 'Slate.dmg': files['Slate.dmg'] } })).toThrow(/Slate\.zip, latest-mac\.yml are/)
    for (const over of [{ runId: '8' }, { commit: 'b'.repeat(40) }, { repository: 'x/slate' }]) expect(() => check(over), JSON.stringify(over)).toThrow(/the macOS manifest has/)
  })
})

describe('where the macOS half is', () => {
  const run = (over: object = {}) => ({ id: 1, path: '.github/workflows/mac.yml', event: 'push', head_sha: SHA, head_branch: 'release/1.2.3', head_repository: { full_name: REPO }, status: 'completed', conclusion: 'success', ...over })
  const local = (over: object = {}) => run({ id: 2, path: '.github/workflows/mac-local.yml', event: 'workflow_dispatch', ...over })
  const look = (github: object[], mine: object[] = [], jobs: object[] = []) =>
    macState(release, (path: string) => (path.includes('/jobs?') ? { jobs } : { workflow_runs: path.includes('mac-local.yml') ? mine : github })) as { state: string; run?: { id: number } }

  it('is passed by either Mac, whatever became of the other', () => {
    expect(look([run()])).toMatchObject({ state: 'passed', run: { id: 1 } })
    expect(look([run({ status: 'queued', conclusion: null })], [local()])).toMatchObject({ state: 'passed', run: { id: 2 } })
    expect(look([run({ conclusion: 'cancelled' })], [local()])).toMatchObject({ state: 'passed', run: { id: 2 } })
  })

  it('takes no run of another commit, branch, repository, workflow or event', () => {
    for (const over of [{ head_sha: 'b'.repeat(40) }, { head_branch: 'main' }, { head_repository: { full_name: 'x/slate' } }, { path: '.github/workflows/ci.yml' }, { event: 'pull_request' }]) {
      expect(look([run({ status: 'queued', conclusion: null }), run(over)]).state, JSON.stringify(over)).toBe('waiting')
      expect(look([], [local(over)]).state, JSON.stringify(over)).toBe('waiting')
    }
  })

  it('tells a check that failed from a Mac that never came', () => {
    const passed = { name: 'Unit tests', conclusion: 'success', steps: [{}] }
    expect(look([run({ conclusion: 'failure' })], [], [passed, { name: 'native', conclusion: 'cancelled', steps: [] }]).state).toBe('dropped')
    expect(look([run({ conclusion: 'failure' })], [], [{ name: 'native', conclusion: 'failure', steps: [{}] }]).state).toBe('failed')
    expect(look([]).state).toBe('waiting')
  })
})

describe('what the maintainer’s Mac runs', () => {
  type Step = [string, string[], Record<string, string>?]
  const steps = [...(BUILD as Step[]), ...(CHECKS as Step[])]
  const mine = steps.map(([, argv]) => argv.join(' ').replaceAll('{copy}/', '').replace(' -- --fips-from {fips}', ''))

  it('is every command GitHub’s Macs run, so neither checks less', () => {
    const native = read('.github/workflows/native.yml')
    const mac = read('.github/workflows/mac.yml')
    const text = `${native.slice(native.indexOf('\n    steps:'))}\n${mac.slice(mac.indexOf('\n  tests:'), mac.indexOf('\n  native:'))}`
    const commands = [...text.matchAll(/(?:^|[\s"])((?:npm (?:ci|test)|(?:npm run|npx|node|bash|git diff) )[^\n|&>]*)/g)]
      .map((m) => m[1]!.replace(/ -- \$\{\{.*| \$\{\{.*/, '').replaceAll('"', '').replaceAll('$GITHUB_WORKSPACE/', '').replaceAll('$TARGET', 'darwin-arm64').replace('packages/desktop/release/$app', 'packages/desktop/release/mac-arm64/Slate.app').trim())
    const elsewhere = [
      'npm run dist:linux',
      'node scripts/add-deb-to-latest.mjs packages/desktop/release',
      'node scripts/ci/native-cache-key.mjs',
      'node scripts/release-artifacts.mjs hash packages/desktop/release $suffixes',
      'npm run -w @slate/native build:openssl -- --update-pin',
    ]
    expect(commands.length).toBeGreaterThan(20)
    expect([...new Set(commands)].filter((c) => !mine.includes(c) && !elsewhere.includes(c))).toEqual([])
    expect(mine.some((c) => c.endsWith('Slate packages/desktop/scripts/smoke-native.cjs packages/desktop/release/mac-arm64/Slate.app/Contents/Resources'))).toBe(true)
  })

  it('writes the reports GitHub’s jobs write, under the same names', () => {
    const names = (text: string) => [...new Set([...text.replaceAll('$TARGET', 'darwin-arm64').matchAll(/test-reports\/([\w-]+\.json)/g)].map((m) => m[1]!))].sort()
    expect(names(JSON.stringify(steps))).toEqual(names(read('.github/workflows/native.yml') + read('.github/workflows/mac.yml')))
  })

  it('has neither the tokens nor the settings of the shell that started it', () => {
    const env = cleanEnv({ HOME: '/h', PATH: '/bin', GH_TOKEN: 'x', GIT_DIR: '/r/.git', CLAUDECODE: '1', NODE_OPTIONS: '--require x' }) as Record<string, string>
    expect(Object.keys(env).sort()).toEqual(['CI', 'CSC_IDENTITY_AUTO_DISCOVERY', 'HOME', 'LANG', 'PATH', 'SHELL'])
  })
})
