import { execFileSync, spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- plain JavaScript with no declaration file; the calls below pin its shape
import { checkHalf, macRecord, macState, readRecord } from '../../scripts/ci/mac-half.mjs'
// @ts-expect-error -- as above
import { BUILD, CHECKS, cleanEnv, freshCopy } from '../../scripts/mac-local.mjs'
// @ts-expect-error -- as above
import { CONFIRM_MESSAGE, MAC_BUILD_MESSAGE, MAC_BUILDER_MESSAGE, MERGE_MESSAGE, UNLOCK_MESSAGE } from '../../scripts/agents/review-gate.mjs'
// @ts-expect-error -- as above
import { approveBuilder } from '../../scripts/agents/sign-mac-build.mjs'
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
  const now = { repository: REPO, commit: SHA, version: '1.2.3' }
  const approve = async (t: string, key = lead.privateKey, of = now) => ((await approveBuilder(of, (m: string) => Promise.resolve(signed(m, key)))) as (r: string) => string)(t)
  const open = (t: string, approval: string) => readRecord({ text: t, approval, publicKey, ...now }) as { files: object; reports: object }

  it('counts only with a key the lead key approved for this release, over exactly this text', async () => {
    const good = await approve(text())
    expect(open(text(), good)).toMatchObject({ files, reports })
    expect(() => open(text({ reports: { 'other.json': '5'.repeat(64) } }), good)).toThrow(/not signed with the approved key/)
    const stranger = generateKeyPairSync('ed25519').privateKey
    const theirs = await approve(text(), stranger)
    expect(() => open(text(), theirs)).toThrow(/lead key approved no build/)
    // A key approved for another release, and another key under a good approval.
    const older = { ...now, version: '1.2.2' }
    const old = await approve(text({ version: '1.2.2' }), lead.privateKey, older)
    expect(() => open(text(), old)).toThrow(/approved no build of this release/)
    expect(() => open(text(), JSON.stringify({ ...JSON.parse(good), builder: JSON.parse(theirs).builder }))).toThrow(/approved no build/)
    expect(() => open(text(), JSON.stringify({ ...JSON.parse(good), signature: JSON.parse(theirs).signature }))).toThrow(/not signed with the approved key/)
    for (const nothing of ['', '{}', 'null']) expect(() => open(text(), nothing), nothing).toThrow()
  })

  it('no other text the lead key signs starts as an approval does', () => {
    const first = (m: string) => m.split('\n')[0]
    const all = [UNLOCK_MESSAGE('b', 't'), CONFIRM_MESSAGE('s', 'h', 'x'), MERGE_MESSAGE('1', '2', 't'), MAC_BUILD_MESSAGE(''), MAC_BUILDER_MESSAGE({ ...now, builder: 'x' })] as string[]
    expect(new Set(all.map(first)).size).toBe(all.length)
  })

  it('is signed only for the release that was approved, by a process that loads only guarded code', async () => {
    await expect(approve(text({ commit: 'b'.repeat(40) }))).rejects.toThrow(/not of the release that was approved/)
    const imports = [...read('scripts/agents/sign-mac-build.mjs').matchAll(/from '([^']+)'/g)].map((m) => m[1]!)
    expect(imports.filter((i) => !i.startsWith('node:'))).toEqual(['./review-gate.mjs', './unlock.mjs'])
    for (const f of ['scripts/release.mjs', 'scripts/mac-local.mjs', 'scripts/ci/mac-half.mjs']) expect(read(f), f).not.toMatch(/unlock\.mjs|signWithLeadKey/)
  })

  it('leaves the lead key to a process that ends at once, and neither lets a debugger in', async () => {
    const script = read('scripts/agents/sign-mac-build.mjs')
    // Only the --lead branch asks for it; the process that waits for the build is the other one.
    const [lead, waiting] = script.slice(script.indexOf("=== '--lead'")).split('} else {')
    expect(lead).toContain('signWithLeadKey(message)')
    expect(waiting).toContain('signLeadApart')
    expect(waiting).not.toContain('signWithLeadKey')
    // From their first moment, before any script has loaded.
    expect(script).toContain("['--disable-sigusr1', self, '--lead']")
    expect(read('scripts/release.mjs')).toMatch(/\['--disable-sigusr1', fileURLToPath\(new URL\('\.\/agents\/sign-mac-build\.mjs'/)
    const signalled = (first: string) =>
      new Promise<string>((resolve) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', `import { refuseDebugger } from ${JSON.stringify(pathToFileURL(join(__dirname, '../../scripts/agents/unlock.mjs')).href)}; ${first}; console.log('up'); setTimeout(() => {}, 1500)`], { env: { PATH: process.env.PATH } })
        let said = ''
        child.stderr.on('data', (d) => void (said += String(d)))
        child.stdout.once('data', () => child.kill('SIGUSR1'))
        child.on('close', () => resolve(said))
      })
    const [open1, refused] = await Promise.all([signalled(''), signalled('refuseDebugger()')])
    expect(open1).toMatch(/Debugger listening|address already in use/)
    expect(refused).toBe('')
  })

  it('is refused when it names a file the macOS half does not make', async () => {
    const refused = async (over: object, why: RegExp) => {
      const t = text(over)
      const approval = await approve(t)
      expect(() => open(t, approval), t).toThrow(why)
    }
    await refused({ files: { ...files, 'evil.deb': '5'.repeat(64) } }, /evil\.deb, which it does not build/)
    await refused({ files: { 'Slate.dmg': files['Slate.dmg'] } }, /reported no/)
    for (const over of [{ reports: {} }, { reports: { 'run.sh': '6'.repeat(64) } }, { reports: { '../x.json': '6'.repeat(64) } }, { files: { ...files, '../a.dmg': '5'.repeat(64) } }]) await refused(over, /neither a package nor a test report/)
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

  it('is failed when a check failed on GitHub, even with a half this Mac passed', () => {
    expect(look([run({ conclusion: 'failure' })], [local()], [{ name: 'native', conclusion: 'failure', steps: [{}] }]).state).toBe('failed')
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

  it('is the commit’s own files, whatever the repository it is started from replaces or filters', () => {
    const dir = mkdtempSync(join(tmpdir(), 'slate-copy-'))
    try {
      const repo = join(dir, 'repo')
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
      const git = (args: string[], input = '') => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, env, input, encoding: 'utf8' }).trim()
      execFileSync('git', ['init', '--quiet', repo], { env })
      for (const name of ['replaced', 'filtered']) writeFileSync(join(repo, name), 'true\n')
      git(['add', '.'])
      git(['commit', '--quiet', '--no-verify', '-m', 'x'])
      const sha = git(['rev-parse', 'HEAD'])
      const evil = git(['hash-object', '-w', '--stdin'], 'evil\n')
      writeFileSync(join(repo, '.git/info/attributes'), 'filtered filter=evil\n')
      git(['config', 'filter.evil.smudge', 'sed s/true/evil/'])
      git(['replace', git(['rev-parse', 'HEAD:replaced']), evil])
      const held = (copy: string) => ['replaced', 'filtered'].map((f) => readFileSync(join(copy, f), 'utf8'))
      git(['worktree', 'add', '--quiet', '--detach', join(dir, 'worktree'), sha])
      expect(held(join(dir, 'worktree'))).toContain('evil\n')
      freshCopy(join(dir, 'copy'), pathToFileURL(repo).href, sha)
      expect(held(join(dir, 'copy'))).toEqual(['true\n', 'true\n'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('has neither the tokens nor the settings of the shell that started it', () => {
    const env = cleanEnv({ HOME: '/h', PATH: '/bin', GH_TOKEN: 'x', GIT_DIR: '/r/.git', CLAUDECODE: '1', NODE_OPTIONS: '--require x' }) as Record<string, string>
    expect(Object.keys(env).sort()).toEqual(['CI', 'CSC_IDENTITY_AUTO_DISCOVERY', 'HOME', 'LANG', 'PATH', 'SHELL'])
  })
})

// The first trial release failed here: the packages were put in packages/, which the checkout has.
describe('the workflows’ own commands, run in a checkout', () => {
  const root = join(__dirname, '../..')
  const macFiles = { 'Slate-1.2.3-mac-arm64.dmg': 'd', 'Slate-1.2.3-mac-arm64.zip': 'z', 'Slate-1.2.3-mac-arm64.dmg.blockmap': 'b', 'Slate-1.2.3-mac-arm64.zip.blockmap': 'c', 'latest-mac.yml': 'y' }
  const macReports = { 'vitest-unit-mac.json': '{}' }
  const hashes = (of: Record<string, string>) => Object.fromEntries(Object.entries(of).map(([n, text]) => [n, createHash('sha256').update(text).digest('hex')]))
  /** The folder an upload or download step of `workflow` names, by the artifact it is for. */
  const folder = (workflow: string, artifact: string) => new RegExp(`name: ${artifact}\\n(?: {10}.*\\n)*? {10}path: ([\\w-]+)`).exec(read(`.github/workflows/${workflow}`))![1]!

  /** The top folders of the repository and the scripts, with a key of ours as the lead's and a `gh` that serves the draft. */
  const checkout = () => {
    const dir = mkdtempSync(join(tmpdir(), 'slate-mac-half-'))
    const tracked = execFileSync('git', ['ls-tree', '-d', '--name-only', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim().split('\n')
    for (const d of tracked) mkdirSync(join(dir, d, 'something'), { recursive: true })
    for (const d of ['scripts', 'tools/eslint-rules']) cpSync(join(root, d), join(dir, d), { recursive: true })
    mkdirSync(join(dir, 'tools/guards'), { recursive: true })
    writeFileSync(join(dir, 'tools/guards/unlock-key.pub'), publicKey)
    const all = Object.entries({ ...macFiles, ...macReports })
    mkdirSync(join(dir, '.bin'))
    mkdirSync(join(dir, '.assets'))
    all.forEach(([, text], i) => writeFileSync(join(dir, '.assets', String(i)), text))
    writeFileSync(join(dir, '.assets/list'), JSON.stringify([{ draft: true, tag_name: `mac-build-${SHA}`, assets: all.map(([name], id) => ({ id, name })) }]))
    writeFileSync(join(dir, '.bin/gh'), `#!/bin/sh\nfor last; do :; done\ncase "$last" in */assets/*) cat '${dir}/.assets/'"\${last##*/}";; *) cat '${dir}/.assets/list';; esac\n`)
    chmodSync(join(dir, '.bin/gh'), 0o755)
    const run = (args: string[], env: Record<string, string> = {}) =>
      execFileSync(process.execPath, ['scripts/ci/mac-half.mjs', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: `${join(dir, '.bin')}:${process.env.PATH ?? ''}`, GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '7', ...env } })
    return { dir, run }
  }

  it("takes in the maintainer's build, and hands on exactly those files", async () => {
    const { dir, run } = checkout()
    try {
      const record = macRecord({ repository: REPO, commit: SHA, version: '1.2.3', files: hashes(macFiles), reports: hashes(macReports) }) as string
      const approval = ((await approveBuilder({ repository: REPO, commit: SHA, version: '1.2.3' }, (m: string) => Promise.resolve(signed(m)))) as (r: string) => string)(record)
      expect(run(['accept', SHA, '1.2.3'], { RECORD: record, APPROVAL: approval })).toContain('5 files are what the maintainer signed')
      const uploaded = join(dir, folder('mac-local.yml', 'release-darwin-arm64'))
      // The waiting job, in a checkout of its own: the artifact lands where its download step says.
      const waiting = checkout()
      try {
        const into = folder('mac.yml', 'release-darwin-arm64')
        cpSync(uploaded, join(waiting.dir, into), { recursive: true })
        const line = waiting.run(['check', into, join(dir, 'mac-half.json'), SHA, '7'])
        expect(JSON.parse(line.replace('files=', ''))).toEqual(hashes(macFiles))
        writeFileSync(join(waiting.dir, into, 'latest-mac.yml'), 'other')
        expect(() => waiting.run(['check', into, join(dir, 'mac-half.json'), SHA, '7'])).toThrow(/latest-mac\.yml is not what was recorded/)
      } finally {
        rmSync(waiting.dir, { recursive: true, force: true })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
