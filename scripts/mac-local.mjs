#!/usr/bin/env node
// The macOS half of a release candidate, done on the maintainer's Mac: what mac.yml does, from a fresh copy of the commit.
//
//   node scripts/mac-local.mjs <commit> [--check]      (a commit GitHub has)
//
// scripts/release.mjs starts it beside GitHub's own Macs. It builds the packages, hashes them before any test runs, puts
// them in a draft release while the checks run, and hands the record of what it made to release.mjs, which has the
// approved key sign it (scripts/agents/sign-mac-build.mjs). A failed check deletes the draft.
// `--check` builds and tests only: nothing leaves this Mac.
//
// Exit codes: 0 every check passed, 1 a check failed, 3 this Mac cannot do it (a tool is missing, no way to GitHub).
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statfsSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { draftTag, drafts, macRecord } from './ci/mac-half.mjs'
import { hashFiles } from './release-artifacts.mjs'

export const UNABLE = 3
const APP = 'packages/desktop/release/mac-arm64/Slate.app'
const RELEASE = 'packages/desktop/release'
const REPORTS = 'test-reports'

const npm = (line) => ['npm', ...line.split(' ')]
/**
 * native.yml's steps up to the finished packages: a name, a program with its arguments, and what more its environment
 * holds. `{copy}`, `{fips}` and `{openssl}` are filled in when it runs. `{fips}` holds the provider CI built: the one this
 * Mac would compile has other bytes than the committed pin, and only the pinned ones ship.
 */
export const BUILD = [
  ['Packages, installed afresh', npm('ci')],
  ['OpenSSL, with the approved FIPS provider', npm('run -w @slate/native build:openssl -- --fips-from {fips}')],
  ['SQLCipher', npm('run -w @slate/native build:sqlcipher')],
  ['Native module', npm('run -w @slate/native build:addon')],
  ['The FIPS pin is untouched', ['git', 'diff', '--exit-code', 'packages/native/fips-digest.json']],
  ['Symbol exports', npm('run -w @slate/native check:exports')],
  ['Native KATs', npm(`run -w @slate/native test:kat -- --report {copy}/${REPORTS}/kat-darwin-arm64.json`)],
  ['Native KATs through FIPS', ['node', 'packages/native/scripts/kat.mjs', '--fips', '--report', `{copy}/${REPORTS}/kat-fips-darwin-arm64.json`]],
  ['OneNote converter', npm('run build:one2html')],
  ['Slate packages', npm('run dist:mac:arm64')],
  ['Release fuses', ['node', 'scripts/check-fuses.mjs', APP, 'packages/desktop/electron-builder.cjs']],
  ['FIPS module in the packaged app', [`${APP}/Contents/MacOS/Slate`, 'packages/desktop/scripts/smoke-native.cjs', `${APP}/Contents/Resources`], { ELECTRON_RUN_AS_NODE: '1' }],
  ['Runs on every macOS it says', ['bash', 'scripts/ci/mac-minimum-system.sh', APP]],
]
const report = (name) => ({ SLATE_TEST_REPORT: `{copy}/${REPORTS}/${name}.json` })
/** The rest of native.yml, and mac.yml's tests. */
export const CHECKS = [
  ['Native KATs under sanitizers', npm('run -w @slate/native test:kat:asan')],
  ['Native fuzz smoke', npm('run -w @slate/native fuzz:smoke')],
  ['Cross-implementation vectors', npm('run -w @slate/native test:crosscheck'), { OPENSSL: '{openssl}/bin/openssl' }],
  ['Native module in Electron', npm('run test:main -- src/main/native')],
  ['SQLCipher in the module', ['npx', 'vitest', 'run', '--project', 'native'], report('vitest-native-darwin-arm64')],
  ['Database', npm('run test:main -- src/main/db'), report('vitest-db-darwin-arm64')],
  ['Unit tests', npm('test'), report('vitest-unit-mac')],
  ['Main-process tests', npm('run test:main'), report('vitest-main-mac')],
  ['E2E smoke and the product rules', npm('run e2e -- lock.spec.ts click-to-type.spec.ts quit-clean.spec.ts spec/autobullets.spec.ts spec/clipboard.spec.ts spec/formatting.spec.ts'), report('playwright-smoke-mac')],
]

/**
 * The environment a step runs in: a CI runner's, without what the shell or the program that started the release exports
 * (an agent, a git hook), which tests would read, and without its tokens.
 */
export function cleanEnv(env) {
  const kept = Object.fromEntries(['HOME', 'USER', 'LOGNAME', 'TMPDIR'].filter((k) => env[k] !== undefined).map((k) => [k, env[k]]))
  // Rust, where rustup's own installer or Homebrew put it.
  const path = [env.PATH, join(env.HOME ?? '', '.cargo/bin'), '/opt/homebrew/opt/rustup/bin'].join(delimiter)
  return { ...kept, PATH: path, LANG: 'en_US.UTF-8', SHELL: '/bin/bash', CI: '1', CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
/**
 * Git for the copy, which must hold the commit's own files. A worktree of the maintainer's repository would obey its
 * replaced objects and its filters, and git's own settings can name a filter too: either can put other files there.
 */
const cleanGit = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...cleanEnv(process.env), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0' } }).trim()
export function freshCopy(copy, url, sha) {
  mkdirSync(copy, { recursive: true })
  cleanGit(copy, 'init', '--quiet', '--template=')
  cleanGit(copy, 'fetch', '--quiet', '--no-tags', '--depth=1', url, sha)
  cleanGit(copy, 'checkout', '--quiet', '--detach', sha)
  if (cleanGit(copy, 'rev-parse', 'HEAD') !== sha || cleanGit(copy, 'status', '--porcelain') !== '') throw new Error(`the copy in ${copy} is not ${sha}`)
}
/** Whether another build is using the folder each start clears. */
function busy(pidFile) {
  try {
    process.kill(Number(readFileSync(pidFile, 'utf8')), 0)
    return true
  } catch {
    return false
  }
}
const say = (line) => console.log(`this Mac: ${line}`)
/** @type {import('node:child_process').ChildProcess | null} */
let current = null

/** Runs one step in a process group of its own, so that stopping it stops everything it started. */
function runStep([program, ...args], cwd, env, logFile) {
  const out = openSync(logFile, 'w')
  return new Promise((resolve) => {
    const child = spawn(program, args, { cwd, env, stdio: ['ignore', out, out], detached: true })
    current = child
    child.on('error', () => resolve(1))
    child.on('exit', (code) => {
      current = null
      resolve(code ?? 1)
    })
  })
}

function stopCurrent() {
  if (current?.pid === undefined) return
  try {
    process.kill(-current.pid, 'SIGTERM')
  } catch {
    // It has just ended.
  }
}

/** Deletes every draft an earlier try left: one release is made at a time. */
export function deleteDrafts(repository) {
  for (const draft of drafts(repository)) execFileSync('gh', ['api', '-X', 'DELETE', `repos/${repository}/releases/${String(draft.id)}`], { stdio: 'ignore' })
}

const gh = (...args) => promisify(execFile)('gh', args)
async function uploadPackages(sha, repository, files) {
  deleteDrafts(repository)
  await gh('release', 'create', draftTag(sha), ...files, '--repo', repository, '--draft', '--latest=false', '--target', sha,
    '--title', `Mac build of ${sha.slice(0, 12)} (not a release)`, '--notes', 'Packages on their way to a release. Never publish this; scripts/release.mjs deletes it.')
}

/** What this Mac lacks to do the work, one line each. */
function lacks(fips, env) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return ['the packages are for Apple silicon']
  const has = (...cmd) => spawnSync(cmd[0], cmd.slice(1), { env, stdio: 'ignore' }).status === 0
  const free = statfsSync(homedir())
  return [
    ...(has('rustup', '--version') ? [] : ['Rust is not installed (brew install rustup)']),
    ...(has('brew', '--prefix', '--installed', 'openssl@3') ? [] : ['openssl@3 is not installed (brew install openssl@3)']),
    ...(existsSync(join(fips, 'fips.dylib')) ? [] : [`the approved FIPS provider is not in ${fips}`]),
    ...(process.versions.node.startsWith('22.') ? [] : [`CI builds with Node 22, this is ${process.versions.node}`]),
    ...(free.bavail * free.bsize > 10e9 ? [] : ['less than 10 GB is free']),
  ]
}

async function main(sha, checkOnly) {
  const root = git('rev-parse', '--path-format=absolute', '--git-common-dir').replace(/\/\.git$/, '')
  const fips = join(root, 'packages/native/fips/darwin-arm64')
  const env = cleanEnv(process.env)
  const base = join(homedir(), 'Library/Caches/slate-mac-build')
  const pidFile = join(base, 'pid')
  const missing = [...lacks(fips, env), ...(busy(pidFile) ? ['another build is running here'] : [])]
  if (missing.length > 0) {
    say(`cannot do the macOS half: ${missing.join('; ')}`)
    return UNABLE
  }
  // Outside the repository, so that a package missing from the copy is not found in the checkout around it.
  const copy = join(base, sha.slice(0, 12))
  const logs = join(root, '.agent-reports/mac-local', sha.slice(0, 12))
  const repository = execFileSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { encoding: 'utf8' }).trim()
  // This copy, and any a failed try kept to be looked at.
  const discard = () => rmSync(base, { recursive: true, force: true })
  let uploading = null
  const stop = () => {
    stopCurrent()
    try {
      if (uploading !== null) deleteDrafts(repository)
      discard()
    } catch {
      // The next try, or the release, does it.
    }
    process.exit(130)
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop)
  // A release that was killed cannot say so; its work must not go on without it.
  const parent = process.ppid
  setInterval(() => {
    if (process.ppid !== parent) stop()
  }, 2000).unref()
  spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' })

  discard()
  rmSync(logs, { recursive: true, force: true })
  mkdirSync(logs, { recursive: true })
  mkdirSync(base, { recursive: true })
  writeFileSync(pidFile, String(process.pid))
  freshCopy(copy, `https://github.com/${repository}.git`, sha)
  mkdirSync(join(copy, REPORTS))
  const version = JSON.parse(readFileSync(join(copy, 'package.json'), 'utf8')).version

  const failed = []
  const places = { copy, fips, openssl: execFileSync('brew', ['--prefix', 'openssl@3'], { env, encoding: 'utf8' }).trim() }
  const fill = (text) => text.replaceAll(/\{(copy|fips|openssl)\}/g, (_, place) => places[place])
  const doStep = async ([name, command, extra = {}]) => {
    const started = Date.now()
    const file = join(logs, `${name.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-')}.log`)
    const code = await runStep(command.map(fill), copy, { ...env, ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, fill(v)])) }, file)
    const passed = code === 0
    say(`${name}: ${passed ? 'passed' : `FAILED (${file})`} in ${String(Math.round((Date.now() - started) / 1000))} s`)
    if (!passed) failed.push(name)
    return passed
  }
  let files = {}
  // Without packages there is nothing to test.
  let built = true
  for (const s of BUILD) if (!(built = await doStep(s))) break
  if (built) {
    files = hashFiles(join(copy, RELEASE), ['.dmg', '.zip', '.blockmap', 'latest-mac.yml'])
    if (!checkOnly) uploading = uploadPackages(sha, repository, Object.keys(files).map((n) => join(copy, RELEASE, n))).then(() => null, (error) => error)
    // One run shows everything that is wrong.
    for (const s of CHECKS) await doStep(s)
  }
  const notUploaded = await uploading
  if (failed.length > 0) {
    try {
      if (uploading !== null) deleteDrafts(repository)
    } catch {
      // A failed check stays one without GitHub; the next release deletes the draft.
    }
    say(`failed: ${failed.join(', ')}. The copy is kept in ${copy}`)
    return 1
  }
  // The checks passed; only GitHub could not be reached. Its own Macs may still do the work.
  if (notUploaded !== null) {
    say(`the packages could not be uploaded: ${notUploaded.message.split('\n')[0]}`)
    return UNABLE
  }
  if (!checkOnly) {
    const reports = hashFiles(join(copy, REPORTS), ['.json'])
    await gh('release', 'upload', draftTag(sha), ...Object.keys(reports).map((n) => join(copy, REPORTS, n)), '--repo', repository)
    // Over the pipe to release.mjs, not a file: another program could change a file before it is signed.
    process.send?.({ record: macRecord({ repository, commit: sha, version, files, reports }) })
  }
  say(checkOnly ? 'every check passed; nothing was uploaded' : 'every check passed, and the packages are uploaded')
  discard()
  return 0
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [sha = '', ...flags] = process.argv.slice(2)
  const checkOnly = flags.includes('--check')
  // Without the pipe to release.mjs nobody would sign what this uploads.
  if (!/^[0-9a-f]{40}$/.test(sha) || (!checkOnly && process.send === undefined)) {
    console.error('usage: mac-local.mjs <full commit sha> --check (without --check, only scripts/release.mjs starts it)')
    process.exit(2)
  }
  main(sha, checkOnly).then(
    (code) => {
      process.disconnect?.()
      process.exit(code)
    },
    (error) => {
      stopCurrent()
      say(error instanceof Error ? error.message : String(error))
      // Not a check that failed: GitHub's Macs go on.
      process.exit(UNABLE)
    },
  )
}
