import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

// The electron-builder configuration decides the release fuses and signing (audit B-6, C12, D-1).
const desktop = join(__dirname, '..', '..')
const require = createRequire(join(desktop, 'package.json'))
const SIGNING_VARS = ['CSC_LINK', 'CSC_NAME', 'CSC_KEY_PASSWORD', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']

type Config = { electronFuses: Record<string, boolean>; mac: Record<string, unknown> }

/** Loads a config afresh under `env`, as electron-builder would in a process with that environment. */
function load(file: string, env: Record<string, string> = {}): Config {
  const saved = Object.fromEntries(SIGNING_VARS.map((k) => [k, process.env[k]]))
  for (const k of SIGNING_VARS) delete process.env[k]
  Object.assign(process.env, env)
  try {
    for (const f of ['electron-builder.cjs', 'electron-builder.e2e.cjs']) delete require.cache[require.resolve(join(desktop, f))]
    return require(join(desktop, file)) as Config
  } finally {
    for (const k of SIGNING_VARS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

afterEach(() => {
  for (const f of ['electron-builder.cjs', 'electron-builder.e2e.cjs']) delete require.cache[require.resolve(join(desktop, f))]
})

describe('release configuration (C12)', () => {
  it('T-B-07: release fuses refuse --inspect and give file:// no extra privileges', () => {
    const fuses = load('electron-builder.cjs').electronFuses
    expect(fuses).toMatchObject({
      enableNodeCliInspectArguments: false,
      grantFileProtocolExtraPrivileges: false,
      enableCookieEncryption: true,
      enableNodeOptionsEnvironmentVariable: false,
      enableEmbeddedAsarIntegrityValidation: true,
      onlyLoadAppFromAsar: true,
      resetAdHocDarwinSignature: true,
    })
    // POA&M: stays on while slate-mcp runs the app binary as Node (no SEA yet; see docs/compliance/poam.md).
    expect(fuses.runAsNode).toBe(true)
  })

  it('the e2e-packaged build differs from a release only in allowing --inspect', () => {
    const release = load('electron-builder.cjs')
    const e2e = load('electron-builder.e2e.cjs')
    expect(e2e.electronFuses).toEqual({ ...release.electronFuses, enableNodeCliInspectArguments: true })
    expect({ ...e2e, electronFuses: null }).toEqual({ ...release, electronFuses: null })
  })

  it('D-1: without signing secrets the mac build is ad-hoc signed and not notarised', () => {
    const { mac } = load('electron-builder.cjs')
    expect(mac).toMatchObject({ identity: null, hardenedRuntime: false, notarize: false })
  })

  it('D-1: with a certificate and Apple credentials it signs with the hardened runtime and notarises', () => {
    const { mac } = load('electron-builder.cjs', { CSC_LINK: 'base64-p12', CSC_KEY_PASSWORD: 'x', APPLE_API_KEY: '/k.p8', APPLE_API_KEY_ID: 'K', APPLE_API_ISSUER: 'I' })
    expect(mac.identity).toBeUndefined()
    expect(mac).toMatchObject({ hardenedRuntime: true, notarize: true, entitlements: 'build/entitlements.mac.plist', entitlementsInherit: 'build/entitlements.mac.plist' })
    // A certificate alone signs but cannot notarise.
    expect(load('electron-builder.cjs', { CSC_LINK: 'base64-p12' }).mac).toMatchObject({ hardenedRuntime: true, notarize: false })
  })

  it('the entitlements never allow a debugger to attach', () => {
    const plist = join(desktop, 'build', 'entitlements.mac.plist')
    expect(existsSync(plist)).toBe(true)
    const text = readFileSync(plist, 'utf8')
    expect(text).not.toMatch(/get-task-allow/)
    // Review F4: exactly this set; each extra entitlement weakens the hardened runtime.
    const keys = [...text.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1])
    expect(keys).toEqual(['com.apple.security.cs.allow-jit'])
  })

  it('T-B-07 guard: check-fuses.mjs fails on a binary whose fuses are not the release ones', () => {
    // The stock Electron this suite runs on has every fuse at its default.
    const exe = process.execPath
    const app = process.platform === 'darwin' ? exe.slice(0, exe.indexOf('.app') + 4) : exe
    const out = spawnSync(process.execPath, [join(desktop, '..', '..', 'scripts', 'check-fuses.mjs'), app, join(desktop, 'electron-builder.cjs')], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
    })
    expect(out.status).toBe(1)
    expect(out.stderr).toMatch(/GrantFileProtocolExtraPrivileges is true, the config says false/)
    expect(out.stderr).toMatch(/EnableNodeCliInspectArguments is true, the config says false/)
  })

  it('the SBOM hook adds native components with versions and hashes, and refuses one without a hash', () => {
    const dir = mkdtempSync(join(tmpdir(), 'slate-sbom-'))
    try {
      const sbom = join(dir, 'slate-sbom.cdx.json')
      writeFileSync(sbom, JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: 'loro-crdt', version: '1.16.4', 'bom-ref': 'x' }] }))
      const native = join(dir, 'native.json')
      writeFileSync(native, JSON.stringify([{ name: 'openssl', version: '3.5.4', hashes: [{ alg: 'SHA-256', content: 'ab' }] }]))
      const script = join(desktop, '..', '..', 'scripts', 'sbom-add-native.mjs')
      const run = (input: string) => spawnSync(process.execPath, [script, sbom, input], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' })
      expect(run(native).status).toBe(0)
      const names = (JSON.parse(readFileSync(sbom, 'utf8')) as { components: Array<{ name: string }> }).components.map((c) => c.name)
      expect(names).toEqual(['loro-crdt', 'openssl'])
      writeFileSync(native, JSON.stringify([{ name: 'sqlcipher', version: '4.6.1' }]))
      expect(run(native).status).not.toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('review F3: no job that reads the update signing key runs npm or npx', () => {
    const yml = readFileSync(join(desktop, '..', '..', '.github', 'workflows', 'release.yml'), 'utf8')
    const jobs = yml.slice(yml.indexOf('\njobs:\n')).split(/\n(?=  [A-Za-z][\w-]*:\n)/).slice(1)
    const signing = jobs.filter((j) => j.includes('secrets.SLATE_UPDATE_SIGNING_KEY'))
    expect(signing).toHaveLength(1)
    // A package script or a transitive dependency in the same job could rewrite dist/ or the signer.
    const code = signing[0]!
      .split('\n')
      .filter((l) => !/^\s*#/.test(l) && !/^\s*cache:/.test(l))
      .join('\n')
    expect(code).not.toMatch(/\b(npx|npm)\b/)
  })
  it('the signing key is read only by jobs in the release environment, which only v* tags can deploy to', () => {
    const yml = readFileSync(join(desktop, '..', '..', '.github', 'workflows', 'release.yml'), 'utf8')
    const jobs = yml.slice(yml.indexOf('\njobs:\n')).split(/\n(?=  [A-Za-z][\w-]*:\n)/).slice(1)
    const signing = jobs.filter((j) => j.includes('secrets.SLATE_UPDATE_SIGNING_KEY'))
    expect(signing.length).toBeGreaterThan(0)
    // As a repository secret the key would reach any job of any workflow; as an environment secret only these.
    for (const job of signing) expect(job).toMatch(/\n    environment: release\n/)
  })
  it('review R1: the signing job downloads each artefact by name from the run the gate found, and only packages into dist/', () => {
    const yml = readFileSync(join(desktop, '..', '..', '.github', 'workflows', 'release.yml'), 'utf8')
    const job = yml.slice(yml.indexOf('\njobs:\n')).split(/\n(?=  [A-Za-z][\w-]*:\n)/).find((j) => j.includes('secrets.SLATE_UPDATE_SIGNING_KEY'))!
    const downloads = job.split(/\n(?=      - )/).filter((step) => step.includes('actions/download-artifact@'))
    const value = (step: string, key: string) => new RegExp(`\\n\\s+${key}:\\s*(.+)`).exec(step)?.[1]
    // By exact name: a pattern would also unpack what another job of that run chose to call release-something.
    expect(downloads.map((d) => [value(d, 'name'), value(d, 'path')])).toEqual([
      ['release-linux-x64', 'dist'],
      ['release-darwin-arm64', 'dist'],
      ['sbom', 'sbom-artifact'],
      ['traceability-evidence', 'evidence-artifact'],
      ['release-manifest', 'manifest-artifact'],
    ])
    for (const step of downloads) {
      expect(value(step, 'run-id'), step).toBe('${{ needs.gate.outputs.run-id }}')
      expect(value(step, 'pattern'), step).toBeUndefined()
    }
  })
})

const workflows = join(desktop, '..', '..', '.github', 'workflows')

/** The jobs of a workflow, by name, each as its own slice of the text (the shape the tests below read). */
function jobsOf(file: string): Map<string, string> {
  const yml = readFileSync(join(workflows, file), 'utf8')
  const body = yml.slice(yml.indexOf('\njobs:\n'))
  const slices = body.split(/\n(?=  [A-Za-z][\w-]*:\n)/).slice(1)
  return new Map(slices.map((s) => [/^ {2}([A-Za-z][\w-]*):/.exec(s)![1]!, s]))
}

/** What a job declares in `needs:` (a bare name or a `[a, b]` list). */
function needsOf(job: string): string[] {
  const line = /\n {4}needs:\s*(.+)/.exec(job)?.[1]?.trim()
  if (!line) return []
  return line.startsWith('[') ? line.slice(1, -1).split(',').map((n) => n.trim()).filter(Boolean) : [line]
}

/** The steps of a job, each as its own slice. */
const stepsOf = (job: string): string[] => job.slice(job.indexOf('\n    steps:\n')).split(/\n(?=      - )/).slice(1)

describe('release gate (review F4)', () => {
  it('ci.yml delegates to the reusable verify workflow, which every check lives in', () => {
    const ci = jobsOf('ci.yml')
    expect([...ci.keys()]).toEqual(['candidate', 'verify'])
    expect(ci.get('verify')).toMatch(/\n {4}uses: \.\/\.github\/workflows\/verify\.yml\n/)
    const verify = readFileSync(join(workflows, 'verify.yml'), 'utf8')
    // Called, never triggered on its own: a push or pull_request trigger here would double every CI run.
    expect(verify).toMatch(/\non:\n {2}workflow_call:/)
    expect(verify).not.toMatch(/\n {2}(push|pull_request):/)
    // Containment, not equality, because the gate is meant to grow.
    const gate = [...jobsOf('verify.yml').keys()]
    for (const job of ['lint', 'test-linux', 'native-linux', 'mac', 'evidence']) expect(gate, job).toContain(job)
    for (const job of ['tests', 'native']) expect([...jobsOf('mac.yml').keys()], job).toContain(job)
  })

  it('CI is skipped only for a push to main whose commit already passed as a release candidate', () => {
    const ci = jobsOf('ci.yml')
    expect(ci.get('candidate')).toContain("if: github.event_name == 'push' && github.ref == 'refs/heads/main'")
    expect(ci.get('candidate')).toContain('node scripts/release-artifacts.mjs find "$GITHUB_SHA"')
    expect(ci.get('verify')).toContain("if: ${{ !cancelled() && needs.candidate.outputs.passed != 'true' }}")
  })

  it('the reusable workflow runs lint, guards, traceability, unit, main-process, e2e and the memory evidence', () => {
    const verify = readFileSync(join(workflows, 'verify.yml'), 'utf8')
    for (const step of [
      'npm run lint',
      'npm run guards',
      'node scripts/traceability.mjs --check',
      'node scripts/agents/check-guard-commits.mjs',
      'npm run typecheck',
      'npm test',
      'npm run test:main',
      'npm run e2e',
      'playwright.linux.config.ts',
    ])
      expect(verify, step).toContain(step)
  })

  it('the e2e parts add up to the whole suite: every Playwright project, every shard, a report of its own each', () => {
    const job = jobsOf('verify.yml').get('test-linux')!
    const config = readFileSync(join(desktop, 'playwright.config.ts'), 'utf8')
    const projects = [...config.matchAll(/\{ name: '([\w-]+)'/g)].map((m) => m[1]!).sort()
    expect([...new Set([...job.matchAll(/--project=([\w-]+)/g)].map((m) => m[1]!))].sort()).toEqual(projects)
    const shards = [...job.matchAll(/shard: (\d+)\/(\d+)/g)]
    expect(shards.length).toBeGreaterThan(0)
    expect(shards.map((m) => Number(m[1]))).toEqual(shards.map((_, i) => i + 1))
    for (const m of shards) expect(Number(m[2])).toBe(shards.length)
    // Through the root script the inner npm would swallow --project and --shard, and each part would run everything.
    for (const m of job.matchAll(/npm run e2e(.*)/g)) expect(m[1]).toMatch(/^ -w @slate\/desktop -- --project=/)
    const reports = [...job.matchAll(/SLATE_TEST_REPORT: (.+)/g)].map((m) => m[1]!)
    expect(new Set(reports).size).toBe(reports.length)
  })

  it('the packages are built from the pinned sources, held to the committed FIPS pin, and never from a cache', () => {
    const job = jobsOf('native.yml').get('native')!
    expect(job).not.toMatch(/actions\/cache(\/restore)?@/)
    expect(job).toContain("cache: ${{ !inputs.package && 'npm' || '' }}")
    expect(job).toContain("build:openssl ${{ !inputs.package && '-- --update-pin' || '' }}")
    expect(stepsOf(job).find((s) => s.includes('Provider matches the committed pin'))).toMatch(/if: inputs\.package\n\s+run: git diff --exit-code packages\/native\/fips-digest\.json/)
    // T-B-07 and review R1, on the packaged app, before its files are hashed.
    const order = ['Provider matches the committed pin', 'Native KATs through the FIPS provider', 'Package (macOS)', 'Package (Linux)', 'check-fuses.mjs', 'smoke-native.cjs', 'release-artifacts.mjs hash', 'name: release-${{ inputs.target }}', 'fuzz:smoke']
    const at = order.map((s) => job.indexOf(s))
    expect(at).not.toContain(-1)
    expect(at).toEqual([...at].sort((x, y) => x - y))
  })

  it("only the nightly on main writes the native cache, and the test jobs restore the same paths", () => {
    const paths = (step: string) => step.slice(step.indexOf('path: |')).split('\n').slice(1).map((l) => l.trim()).filter((l) => l.startsWith('packages/'))
    const save = stepsOf(jobsOf('native.yml').get('native')!).filter((s) => s.includes('actions/cache/save@'))
    expect(save).toHaveLength(1)
    expect(save[0]).toContain("if: inputs.save-cache && github.ref == 'refs/heads/main'")
    for (const [file, job] of [['verify.yml', 'test-linux'], ['mac.yml', 'tests']] as const) {
      const restore = stepsOf(jobsOf(file).get(job)!).filter((s) => s.includes('actions/cache'))
      expect(restore, job).toHaveLength(1)
      expect(restore[0]).toContain('actions/cache/restore@')
      expect(paths(restore[0]!)).toEqual(paths(save[0]!))
    }
    for (const file of ['verify.yml', 'mac.yml']) expect(readFileSync(join(workflows, file), 'utf8')).not.toContain('save-cache')
  })

  it('a merge runs the essentials; a release, main and a change to what only the whole gate checks run everything', () => {
    const jobs = jobsOf('verify.yml')
    const always = [...jobs.keys()].filter((j) => !/\n {4}if:/.test(jobs.get(j)!))
    expect(always).toEqual(['lint', 'scope', 'test-linux'])
    for (const job of ['native-linux', 'mac', 'evidence']) {
      expect(needsOf(jobs.get(job)!), job).toContain('scope')
      expect(jobs.get(job), job).toContain("\n    if: inputs.package || needs.scope.outputs.whole != 'false'\n")
    }
    expect(jobs.get('scope')).toContain('PACKAGING: ${{ inputs.package }}')
    expect(jobs.get('scope')).toMatch(/run: node scripts\/ci\/gate-scope\.mjs >> "\$GITHUB_OUTPUT"\n/)
    // Of the Ubuntu tests only perf (with os-shared and the memory evidence) can be left out.
    const linux = jobs.get('test-linux')!
    expect(linux).toContain(`exclude: \${{ fromJSON((inputs.package || needs.scope.outputs.whole != 'false') && '[]' || '[{"part":"perf"}]') }}`)
    const parts = /\n {8}part: \[(.+)\]/.exec(linux)![1]!.split(', ')
    expect(parts.filter((p) => !linux.includes(`{ part: ${p},`))).toEqual(['perf'])
  })

  it('a candidate is sealed only after every other job passed, from job outputs, with no npm', () => {
    const jobs = jobsOf('verify.yml')
    const seal = jobs.get('seal')!
    expect(needsOf(seal).sort()).toEqual([...jobs.keys()].filter((j) => j !== 'seal').sort())
    expect(seal).not.toMatch(/\n {4}if:.*(always|cancelled|failure)\(/)
    for (const part of ['native-linux', 'mac', 'sbom', 'evidence']) expect(seal).toContain(`needs.${part}.outputs.files`)
    expect(seal).not.toMatch(/\b(npx|npm (ci|run|install|test))\b/)
  })

  it('a candidate waits for a macOS half another run did; everything else runs it, and the half is sealed last', () => {
    const verify = jobsOf('verify.yml').get('mac')!
    expect(verify).toContain('uses: ./.github/workflows/mac.yml')
    expect(verify).toContain('wait: ${{ inputs.package }}')
    const mac = jobsOf('mac.yml')
    expect([...mac.keys()]).toEqual(['tests', 'native', 'seal', 'wait'])
    // `wait` alone runs for a candidate's call, and is skipped by every other.
    for (const job of ['tests', 'native']) expect(mac.get(job), job).toContain('\n    if: ${{ !inputs.wait }}\n')
    expect(mac.get('wait')).toContain('\n    if: ${{ inputs.wait }}\n')
    expect(needsOf(mac.get('seal')!)).toEqual(['tests', 'native'])
    expect(mac.get('seal')).not.toMatch(/\n {4}if:.*(always|cancelled|failure)\(/)
    for (const job of ['seal', 'wait']) expect(mac.get(job), job).not.toMatch(/\b(npx|npm (ci|run|install|test))\b/)
    // Checked before the candidate reports the hashes its seal records.
    const wait = mac.get('wait')!
    expect(wait.indexOf('mac-half.mjs check mac-packages half/mac-half.json "$GITHUB_SHA" "$RUN_ID" >> "$GITHUB_OUTPUT"')).toBeGreaterThan(wait.lastIndexOf('actions/download-artifact@'))
  })

  it("what the maintainer's Mac built is taken in only for a candidate, by a job that installs nothing and checks the signature", () => {
    const yml = readFileSync(join(workflows, 'mac-local.yml'), 'utf8')
    expect(yml).toMatch(/\non:\n {2}workflow_dispatch:/)
    const jobs = jobsOf('mac-local.yml')
    expect([...jobs.keys()]).toEqual(['accept'])
    const accept = jobs.get('accept')!
    expect(accept).toContain("\n    if: startsWith(github.ref, 'refs/heads/release/')\n")
    expect(accept).not.toMatch(/\b(npx|npm|secrets\.)\b/)
    // The inputs reach the script through its environment, never as text in a command.
    expect(accept).toContain('RECORD: ${{ inputs.record }}')
    for (const run of accept.matchAll(/run: (.+)/g)) expect(run[1]).not.toContain('${{')
    expect(accept.indexOf('mac-half.mjs accept')).toBeLessThan(accept.indexOf('actions/upload-artifact@'))
  })

  it('a tag publishes only what the CI run on its own commit built, checked before anything is signed', () => {
    const release = jobsOf('release.yml')
    expect([...release.keys()]).toEqual(['gate', 'publish'])
    expect(needsOf(release.get('publish')!)).toEqual(['gate'])
    expect(release.get('gate')).toContain('node scripts/release-artifacts.mjs find "$GITHUB_SHA" "${GITHUB_REF_NAME#v}"')
    const publish = release.get('publish')!
    const check = publish.indexOf('node scripts/release-artifacts.mjs check dist manifest-artifact/release-manifest.json "$GITHUB_SHA" "${GITHUB_REF_NAME#v}" "$RUN_ID"')
    expect(check).toBeGreaterThan(publish.lastIndexOf('actions/download-artifact@'))
    expect(check).toBeLessThan(publish.indexOf('gpg --batch'))
    expect(check).toBeLessThan(publish.indexOf('node scripts/sign-update.mjs dist'))
  })

  it('the first job refuses a tag that is not an ancestor of origin/main', () => {
    const gate = jobsOf('release.yml').get('gate')!
    expect(needsOf(gate)).toEqual([])
    // A tag on a side branch (or a rewritten commit) never reached main's protected, CI-gated history.
    expect(gate).toContain('git merge-base --is-ancestor')
    expect(gate).toContain('origin/main')
    expect(gate).toContain('does not match package.json')
  })

  it("every job's needs name a job of the same workflow, and the graph has no cycle", () => {
    for (const file of ['ci.yml', 'verify.yml', 'mac.yml', 'mac-local.yml', 'release.yml']) {
      const jobs = jobsOf(file)
      expect(jobs.size, file).toBeGreaterThan(0)
      const walk = (name: string, path: string[]): void => {
        for (const need of needsOf(jobs.get(name)!)) {
          expect([...jobs.keys()], `${file}: ${name} needs ${need}`).toContain(need)
          expect(path, `${file}: cycle at ${need}`).not.toContain(need)
          walk(need, [...path, need])
        }
      }
      for (const name of jobs.keys()) walk(name, [name])
    }
  })

  it('every action is pinned to a commit', () => {
    for (const file of readdirSync(workflows)) {
      const uses = [...readFileSync(join(workflows, file), 'utf8').matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]!)
      expect(uses.filter((u) => !u.startsWith('./') && !/@[0-9a-f]{40}$/.test(u)), file).toEqual([])
    }
  })
})
