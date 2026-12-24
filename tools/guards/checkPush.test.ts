import { execFileSync, spawnSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error -- plain JavaScript with no declaration file; the calls below pin its shape
import { CONFIRMATIONS_FILE, guardDiffWith, MERGE_MESSAGE, mergeTrailer } from '../../scripts/agents/review-gate.mjs'
// @ts-expect-error -- plain JavaScript with no declaration file
import { confirmGuardChanges } from '../../scripts/agents/merge-wp.mjs'

/** check-push, run as the hook runs it, on a repository of its own with a key of its own. */
const lead = generateKeyPairSync('ed25519')
const PUB = lead.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const signed = (message: string) => sign(null, Buffer.from(message, 'utf8'), lead.privateKey).toString('base64')
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.invalid', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.invalid',
}

let dir = ''
let remote = ''
const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const commit = (file: string, text = 'x\n', message = 'feat: x') => {
  mkdirSync(dirname(join(dir, file)), { recursive: true })
  writeFileSync(join(dir, file), text)
  git('add', file)
  git('commit', '-q', '-m', message)
  return git('rev-parse', 'HEAD')
}
/** A branch with one commit, merged into main; signed as merge-wp signs it, or plain. */
const merge = (file: string, { sign: withSignature }: { sign: boolean }) => {
  const base = git('rev-parse', 'main')
  git('switch', '-q', '-c', `work-${file.replace(/\W/g, '-')}`)
  const head = commit(file)
  git('switch', '-q', 'main')
  git('merge', '-q', '--no-ff', '--no-commit', head)
  const trailer = withSignature ? ['--trailer', mergeTrailer(signed(MERGE_MESSAGE(base, head, git('write-tree')))) as string] : []
  git('commit', '-q', '-m', 'Merge work', ...trailer)
  return git('rev-parse', 'HEAD')
}
const confirm = async (from: string, to: string) => {
  const diff = guardDiffWith((...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env })) as (from: string, to: string) => string
  const r = (await confirmGuardChanges({ subject: `${from}..${to}`, head: to, diff: diff(from, to), sign: (m: string) => Promise.resolve(signed(m)), publicKey: PUB })) as { ok: boolean; line: string }
  expect(r.ok).toBe(true)
  appendFileSync(join(dir, '.git', CONFIRMATIONS_FILE as string), `${r.line}\n`)
}
const push = (local = git('rev-parse', 'main'), from = remote) => {
  const r = spawnSync(process.execPath, [join(dir, 'scripts/agents/check-push.mjs')], { cwd: dir, encoding: 'utf8', env, input: `refs/heads/main ${local} refs/heads/main ${from}\n` })
  return { ok: r.status === 0, why: r.stderr }
}

describe('check-push against a real repository', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slate-check-push-'))
    git('init', '-q', '-b', 'main')
    cpSync(join(process.cwd(), 'scripts/agents'), join(dir, 'scripts/agents'), { recursive: true })
    mkdirSync(join(dir, 'tools/guards'), { recursive: true })
    writeFileSync(join(dir, 'tools/guards/unlock-key.pub'), PUB)
    cpSync(join(process.cwd(), 'tools/eslint-rules/paths.mjs'), join(dir, 'tools/eslint-rules/paths.mjs')) // review-gate imports it
    git('add', '.')
    git('commit', '-q', '-m', 'chore: start')
    remote = git('rev-parse', 'HEAD')
  }, 60_000)
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('lets out a merge merge-wp signed, and refuses a plain merge or a direct commit until its range is confirmed', async () => {
    merge('a.txt', { sign: true })
    expect(push()).toEqual({ ok: true, why: '' })
    const plain = merge('b.txt', { sign: false })
    expect(push().why).toContain(`neither merged nor signed, and no confirmation covers (${plain.slice(0, 12)})`)
    await confirm(remote, plain)
    expect(push().ok).toBe(true)
    commit('c.txt')
    expect(push().ok).toBe(false)
  }, 60_000)

  it('refuses a guard-file change nobody confirmed, even in a signed merge', async () => {
    const head = merge('.githooks/pre-push', { sign: true })
    expect(push().why).toContain('guard-file changes')
    await confirm(remote, head)
    expect(push().ok).toBe(true)
  }, 60_000)

  it('is not fooled by a replace ref or a grafts file that hides the commit', () => {
    const good = merge('a.txt', { sign: true })
    const bad = commit('b.txt')
    git('replace', bad, good)
    expect(push(bad).why).toContain(bad.slice(0, 12))
    git('replace', '-d', bad)
    const top = merge('c.txt', { sign: true })
    mkdirSync(join(dir, '.git/info'), { recursive: true })
    writeFileSync(join(dir, '.git/info/grafts'), `${top} ${good} ${git('rev-parse', `${top}^2`)}\n`)
    expect(push(top).why).toContain(bad.slice(0, 12))
  }, 60_000)

  it('refuses when the remote main is not here, and a new remote main', () => {
    merge('a.txt', { sign: true })
    expect(push(undefined, 'a'.repeat(40)).why).toContain('git fetch first')
    expect(push(undefined, '0'.repeat(40)).why).toContain('pushing a new main')
  }, 60_000)
})
