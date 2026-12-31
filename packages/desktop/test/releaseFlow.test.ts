import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { cacheKey, INPUTS } from '../../../scripts/ci/native-cache-key.mjs'
import type { Manifest, WorkflowRun } from '../../../scripts/release-artifacts.mjs'
import { findRun, hashFiles, isReleasable, manifest, problems } from '../../../scripts/release-artifacts.mjs'
import type { Facts, Here, Job, MacState, Run } from '../../../scripts/release.mjs'
import { confirmed, follow, followMac, macNext, MAX_REQUEUES, missingAssets, newestHeading, refusals, runVerdict } from '../../../scripts/release.mjs'

const REPO = 'nuwanprabhath/slate'
const SHA = 'a'.repeat(40)
const release = { sha: SHA, version: '0.9.4', repository: REPO }
const ciRun = (over: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id: 7,
  path: '.github/workflows/ci.yml',
  event: 'push',
  head_sha: SHA,
  head_branch: 'release/0.9.4',
  head_repository: { full_name: REPO },
  status: 'completed',
  conclusion: 'success',
  ...over,
})

describe('the CI run a release stands on', () => {
  it('is a green push run of ci.yml, on this commit, on release/<version>, in this repository', () => {
    expect(isReleasable(ciRun(), release)).toBe(true)
    const refused: Partial<WorkflowRun>[] = [
      { path: '.github/workflows/nightly.yml' },
      { event: 'pull_request' },
      { event: 'workflow_dispatch' },
      { head_sha: 'b'.repeat(40) },
      { head_branch: 'main' },
      { head_branch: 'release/0.9.5' },
      { head_repository: { full_name: 'someone/slate' } },
      { head_repository: null },
      { status: 'in_progress', conclusion: null },
      { conclusion: 'failure' },
    ]
    for (const over of refused) expect(isReleasable(ciRun(over), release), JSON.stringify(over)).toBe(false)
  })

  it('must still hold its manifest: a run that built nothing, or whose packages expired, is passed over', () => {
    const get = (artifacts: Record<number, { name: string; expired: boolean }[]>) => (path: string) => {
      const id = /runs\/(\d+)\/artifacts/.exec(path)?.[1]
      return id === undefined ? { workflow_runs: [ciRun({ id: 9 }), ciRun({ id: 8 }), ciRun({ id: 7 })] } : { artifacts: artifacts[Number(id)] ?? [] }
    }
    expect(findRun(release, get({ 8: [{ name: 'release-manifest', expired: true }], 7: [{ name: 'release-manifest', expired: false }] }))).toBe(7)
    expect(findRun(release, get({}))).toBeNull()
  })
})

const parts = {
  'linux-x64': { 'Slate.deb': '1'.repeat(64), 'Slate.AppImage': '2'.repeat(64), 'latest-linux.yml': '3'.repeat(64) },
  'darwin-arm64': { 'Slate.dmg': '4'.repeat(64), 'Slate.zip': '5'.repeat(64), 'latest-mac.yml': '6'.repeat(64) },
  sbom: { 'slate-sbom.cdx.json': '7'.repeat(64) },
  evidence: { 'traceability-evidence.json': '8'.repeat(64) },
}
const sealed = (): Manifest => manifest({ repository: REPO, commit: SHA, runId: '7', parts: structuredClone(parts) })
const check = (over: Partial<Parameters<typeof problems>[0]> = {}) =>
  problems({
    files: new Map(Object.values(parts).flatMap((p) => Object.entries(p))),
    feeds: new Map([['latest-linux.yml', 'version: 0.9.4\n'], ['latest-mac.yml', 'version: 0.9.4\n']]),
    manifest: sealed(),
    repository: REPO,
    commit: SHA,
    version: '0.9.4',
    runId: '7',
    ...over,
  })

describe('the files the release job signs', () => {
  it('are exactly what the jobs of that run reported', () => {
    expect(check()).toEqual([])
  })

  it('a changed, missing or extra file is refused', () => {
    const files = new Map(Object.values(parts).flatMap((p) => Object.entries(p)))
    files.set('Slate.dmg', 'f'.repeat(64)).set('evil.sh', '9'.repeat(64)).delete('Slate.deb')
    expect(check({ files })).toEqual(['Slate.deb is missing', 'Slate.dmg is not the file its job built', 'evil.sh is not in the manifest'])
  })

  it('a manifest of another commit, run or repository, or feeds of another version, are refused', () => {
    expect(check({ commit: 'b'.repeat(40), runId: '8', repository: 'x/y' })).toHaveLength(3)
    expect(check({ version: '0.9.5' })).toEqual(['latest-linux.yml is for version 0.9.4, not 0.9.5', 'latest-mac.yml is for version 0.9.4, not 0.9.5'])
  })

  it('a job cannot add a file it does not build, even with a matching hash', () => {
    for (const part of ['sbom', 'evidence', 'linux-x64', 'darwin-arm64'] as const) {
      const name = part === 'linux-x64' ? 'evil.dmg' : 'evil.deb'
      const with1 = structuredClone(parts) as Record<string, Record<string, string>>
      with1[part]![name] = 'e'.repeat(64)
      expect(() => manifest({ repository: REPO, commit: SHA, runId: '7', parts: with1 })).toThrow(`the ${part} job reported ${name}`)
      const files = new Map(Object.values(with1).flatMap((p) => Object.entries(p)))
      expect(check({ files, manifest: { ...sealed(), parts: with1 } })).toEqual([`${part}: ${name} is not a file that job builds`])
    }
  })

  it('no manifest is written while a job reported no package, and a name in two parts is refused', () => {
    expect(() => manifest({ repository: REPO, commit: SHA, runId: '7', parts: { ...parts, 'darwin-arm64': {} } })).toThrow(/darwin-arm64 job reported no/)
    const m = sealed()
    m.parts.sbom!['Slate.dmg'] = '4'.repeat(64)
    expect(check({ manifest: m })).toEqual(['sbom: Slate.dmg is not a file that job builds', 'Slate.dmg is in two parts of the manifest'])
  })

  it('hashes the files with the named suffixes, and refuses a suffix nothing matches', () => {
    const dir = mkdtempSync(join(tmpdir(), 'slate-release-'))
    try {
      writeFileSync(join(dir, 'a.dmg'), 'x')
      writeFileSync(join(dir, 'builder-debug.yml'), 'y')
      expect(hashFiles(dir, ['.dmg'])).toEqual({ 'a.dmg': createHash('sha256').update('x').digest('hex') })
      expect(() => hashFiles(dir, ['.dmg', '.zip'])).toThrow(/ends in \.zip/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('what stops a release before anything is pushed', () => {
  const ready: Facts = { sha: SHA, branch: 'main', dirty: false, rootVersion: '0.9.4', desktopVersion: '0.9.4', heading: { version: '0.9.4', dated: true }, tagged: null, fastForward: true, candidates: true, deferSet: false, cadence: null, guards: null }

  it('nothing, once every precondition holds, or when this commit is already tagged', () => {
    expect(refusals(ready)).toEqual([])
    expect(refusals({ ...ready, tagged: SHA })).toEqual([])
  })

  it('each precondition on its own', () => {
    const broken: [Partial<Facts>, RegExp][] = [
      [{ branch: 'fix/x' }, /not main/],
      [{ dirty: true }, /not clean/],
      [{ desktopVersion: '0.9.3' }, /desktop\/package\.json is 0\.9\.3/],
      [{ heading: null }, /changelog section is missing/],
      [{ heading: { version: '0.9.4', dated: false } }, /has no date/],
      [{ tagged: 'b'.repeat(40) }, /already on GitHub/],
      [{ fastForward: false }, /not an ancestor/],
      [{ candidates: false }, /does not run on release/],
      [{ deferSet: true }, /never defers/],
      [{ cadence: 'correct is owed' }, /quality cadence: correct is owed/],
      [{ guards: 'not confirmed' }, /guard changes: not confirmed/],
    ]
    for (const [over, why] of broken) {
      const found = refusals({ ...ready, ...over })
      expect(found, JSON.stringify(over)).toHaveLength(1)
      expect(found[0]).toMatch(why)
    }
  })

  it('reads the newest version section, not Unreleased', () => {
    expect(newestHeading('# Changelog\n\n## [Unreleased]\n\n## [0.9.4] - 2026-12-24\n\n## [0.9.3] - 2026-12-09\n')).toEqual({ version: '0.9.4', dated: true })
    expect(newestHeading('## [Unreleased]\n')).toBeNull()
  })
})

const job = (name: string, conclusion: string | null, steps = 5): Job => ({ name, status: conclusion === null ? 'queued' : 'completed', conclusion, steps: Array.from({ length: steps }) })
const ended = (conclusion: string | null): Run => ({ id: 1, status: conclusion === null ? 'in_progress' : 'completed', conclusion, html_url: 'https://github.com/run/1' })

describe('waiting for CI', () => {
  it('asks again only when all that stopped the run is jobs that never got a machine', () => {
    const noMac = job('mac', 'cancelled', 0)
    expect(runVerdict(ended('failure'), [job('lint', 'success'), noMac, job('seal', 'skipped', 0)]).state).toBe('requeue')
    expect(runVerdict(ended('failure'), [job('lint', 'failure'), noMac]).state).toBe('failed')
    expect(runVerdict(ended('cancelled'), [noMac]).state).toBe('failed')
    expect(runVerdict(ended('failure'), []).state).toBe('failed')
  })

  /** Plays `script`: what each look at the run finds. */
  const play = async (script: (Run | null)[], jobs: Job[]) => {
    let looks = 0
    let requeued = 0
    const lines: string[] = []
    const why = await follow({
      what: 'CI',
      find: () => script[Math.min(looks++, script.length - 1)] ?? null,
      jobsOf: () => jobs,
      requeue: () => void requeued++,
      wait: () => Promise.resolve(),
      log: (l) => void lines.push(l),
    })
    return { why, requeued, lines }
  }

  it('waits for the run to appear and finish', async () => {
    expect(await play([null, ended(null), ended(null), ended('success')], [job('mac', null)])).toEqual({ why: null, requeued: 0, lines: ['CI: 0 of 1 jobs done; waiting for a machine: mac'] })
    expect((await play([null], [])).why).toBe('GitHub started no CI')
  })

  it('says what it waits for at every look, not only when something changed', async () => {
    const script = [null, ended(null), ended(null), ended('success')]
    const said: string[] = []
    await follow({ what: 'CI', find: () => script.shift() ?? null, jobsOf: () => [job('mac', null)], requeue: () => {}, wait: () => Promise.resolve(), log: () => {}, status: (l) => void said.push(l) })
    expect(said).toEqual(['CI: waiting for GitHub to start it', 'CI: running', 'CI: running'])
  })

  it('outlasts any number of unanswered questions, and still ends when GitHub says there is no run', async () => {
    const away = Array.from({ length: 50 }, () => undefined)
    const script = [...away, ended(null), ...away, ended('success')]
    const said: string[] = []
    const ask = (find: () => Run | null | undefined) => follow({ what: 'CI', find, jobsOf: () => [], requeue: () => {}, wait: () => Promise.resolve(), log: (line) => void said.push(line) })
    expect(await ask(() => script.shift())).toBeNull()
    // Said once each time GitHub goes quiet, not at every poll.
    expect(said.filter((line) => line.includes('does not answer'))).toHaveLength(2)
    expect(await ask(() => null)).toBe('GitHub started no CI')
  })

  it('looks again when GitHub does not say which jobs there are', async () => {
    const answers = [null, null, [job('mac', 'cancelled', 0)]]
    const runs = [ended('failure'), ended('failure'), ended('failure'), ended('success')]
    let requeued = 0
    const why = await follow({ what: 'CI', find: () => runs.shift() ?? ended('success'), jobsOf: () => (answers.length > 0 ? answers.shift()! : []), requeue: () => void requeued++, wait: () => Promise.resolve(), log: () => {} })
    expect({ why, requeued }).toEqual({ why: null, requeued: 1 })
  })

  it('stops at a real failure without a re-run, and names the job', async () => {
    const r = await play([ended('failure')], [job('e2e', 'failure')])
    expect(r.requeued).toBe(0)
    expect(r.why).toContain('e2e')
  })

  it('gives up asking for a machine after its limit', async () => {
    const r = await play([ended('failure')], [job('mac', 'cancelled', 0)])
    expect(r.requeued).toBe(MAX_REQUEUES)
    expect(r.why).toMatch(/no machine for mac/)
  })
})

describe('the macOS half, on GitHub and on this Mac', () => {
  it('ends with the first Mac to pass, and stops at a check that failed on either', () => {
    expect(macNext('passed', 'working', 0)).toBe('done')
    expect(macNext('waiting', 'passed', 0)).toBe('sign')
    expect(macNext('dropped', 'passed', 0)).toBe('sign')
    for (const here of ['working', 'passed', null] as const) expect(macNext('failed', here, 0), String(here)).toBe('stop')
    for (const github of ['waiting', 'dropped', 'passed'] as const) expect(macNext(github, 'failed', 0), github).toBe('stop')
  })

  it('asks for a Mac that never came until its limit, and then only waits for work still going on here', () => {
    expect(macNext('dropped', 'working', 0)).toBe('ask again')
    expect(macNext('dropped', null, MAX_REQUEUES)).toBe('give up')
    expect(macNext('dropped', 'working', MAX_REQUEUES)).toBe('wait')
  })

  const play = async (github: MacState[], mine: Here[], signs: string | null = null) => {
    const did: string[] = []
    const here = { state: mine[0]! }
    const why = await followMac({
      look: () => ({ state: github.length > 1 ? github.shift()! : github[0]!, run: ended('failure'), jobs: ['native'] }),
      here,
      requeue: () => void did.push('asked'),
      sign: () => Promise.resolve((did.push('signed'), signs)),
      stopHere: () => void did.push('stopped'),
      wait: () => Promise.resolve(void (mine.length > 1 && (here.state = (mine.shift(), mine[0]!)))),
      log: () => {},
    })
    return { why, did }
  }

  it('signs what this Mac built once, and stops this Mac when GitHub was first', async () => {
    expect(await play(['waiting'], ['working', 'passed'])).toEqual({ why: null, did: ['signed'] })
    expect(await play(['waiting', 'passed'], ['working'])).toEqual({ why: null, did: ['stopped'] })
  })

  it('goes on with GitHub when the maintainer does not sign', async () => {
    expect(await play(['waiting', 'waiting', 'passed'], ['passed'], 'not allowed')).toEqual({ why: null, did: ['signed', 'stopped'] })
  })

  it('asks once for each Mac that never came', async () => {
    expect(await play(['dropped', 'dropped', 'waiting', 'passed'], [null])).toEqual({ why: null, did: ['asked', 'stopped'] })
    expect((await play(['failed'], [null])).why).toContain('native')
  })
})

describe('the published release', () => {
  it('needs every package and three signatures of each file', () => {
    const plain = ['a.dmg', 'a.zip', 'a.AppImage', 'a.deb', 'latest-mac.yml', 'latest-linux.yml', 'slate-sbom.cdx.json', 'traceability-evidence.json']
    const all = plain.flatMap((n) => [n, `${n}.sig`, `${n}.pq.sig`, `${n}.pq3.sig`])
    expect(missingAssets(all)).toEqual([])
    expect(missingAssets(all.filter((n) => n !== 'a.deb.pq3.sig'))).toEqual(['a.deb.pq3.sig'])
    expect(missingAssets(all.filter((n) => !n.startsWith('a.dmg')))).toEqual([String(/\.dmg$/)])
  })
})

describe('the cache key of the native build', () => {
  it('changes with the target, the runner image, the compiler and any input file, and needs a hosted runner', () => {
    const root = mkdtempSync(join(tmpdir(), 'slate-cache-key-'))
    try {
      for (const input of INPUTS) {
        const file = join(root, input, /\.\w+$/.test(input) ? '' : 'nested/file.c')
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, input)
      }
      writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/node-gyp': { version: '12.4.0' } } }))
      const base = { root, target: 'linux-x64', image: 'ubuntu24', toolchain: 'gcc 13' }
      const keys = [base, { ...base, target: 'darwin-arm64' }, { ...base, image: 'ubuntu26' }, { ...base, toolchain: 'gcc 14' }].map((o) => cacheKey(o))
      expect(cacheKey(base)).toBe(keys[0])
      writeFileSync(join(root, 'packages/native/src/nested/file.c'), 'changed')
      expect(new Set([...keys, cacheKey(base)]).size).toBe(5)
      expect(() => cacheKey({ ...base, image: undefined })).toThrow(/ImageOS/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('typing the version', () => {
  const type = async (...answers: string[]) => {
    let asked = 0
    const yes = await confirmed('0.9.4', () => Promise.resolve(answers[asked++]!))
    return { yes, asked }
  }

  it('an empty line is asked again; only the exact version publishes', async () => {
    expect(await type('', '  ', '0.9.4')).toEqual({ yes: true, asked: 3 })
    expect(await type(' 0.9.4 ')).toEqual({ yes: true, asked: 1 })
    expect(await type('0.9.3')).toEqual({ yes: false, asked: 1 })
    expect(await type('y', '0.9.4')).toEqual({ yes: false, asked: 1 })
  })
})

describe('keeping the Mac awake', () => {
  it('does not keep the release script from ending: what keeps the Mac awake waits for the script itself', () => {
    const script = pathToFileURL(join(import.meta.dirname, '../../../scripts/release.mjs')).href
    // Stands in for caffeinate, which ends once the script has: it does here too, or after 20 s.
    const helper = `const ended = setInterval(() => { try { process.kill(Number(process.argv[1]), 0) } catch { process.exit() } }, 100); setTimeout(() => process.exit(), 20000)`
    const code = `const { keepAwake } = await import(${JSON.stringify(script)}); keepAwake(process.execPath, ['-e', ${JSON.stringify(helper)}, String(process.pid)])`
    const { status, signal } = spawnSync(process.execPath, ['--input-type=module', '-e', code], { timeout: 10_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
    expect({ status, signal }).toEqual({ status: 0, signal: null })
  }, 15_000)
})
