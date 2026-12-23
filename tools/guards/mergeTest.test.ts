import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error -- plain JavaScript with no declaration file; the calls below pin its shape
import { isPassingTest, mergedTree, passingTest, repositoryOf, testCommit, thisRepository } from '../../scripts/agents/merge-test.mjs'
// @ts-expect-error -- plain JavaScript with no declaration file
import { readableDiff } from '../../scripts/agents/check-push.mjs'
import { read } from './repo'

const REPO = 'someone/slate'
const SHA = 'a'.repeat(40)
const green = { path: '.github/workflows/ci.yml', event: 'push', head_sha: SHA, head_branch: 'ci/merge-x', head_repository: { full_name: REPO }, status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/1' }

describe('merge-test: which CI run stands for a merge', () => {
  it('only a finished, green run of ci.yml, pushed to ci/** or release/** of this repository at exactly that commit', () => {
    expect(isPassingTest(green, { sha: SHA, repository: REPO })).toBe(true)
    expect(isPassingTest({ ...green, head_branch: 'release/1.2.3' }, { sha: SHA, repository: REPO })).toBe(true)
    for (const over of [
      { path: '.github/workflows/other.yml' },
      { event: 'pull_request' },
      { event: 'workflow_dispatch' },
      { head_sha: 'b'.repeat(40) },
      { head_branch: 'fix/x' },
      { head_branch: 'main' },
      { head_branch: null },
      { head_repository: { full_name: 'fork/slate' } },
      { head_repository: null },
      { status: 'in_progress', conclusion: null },
      { conclusion: 'failure' },
      { conclusion: 'cancelled' },
    ]) {
      expect(isPassingTest({ ...green, ...over }, { sha: SHA, repository: REPO }), JSON.stringify(over)).toBe(false)
      expect(passingTest({ sha: SHA, repository: REPO }, () => ({ workflow_runs: [{ ...green, ...over }] }))).toBeNull()
    }
    expect(passingTest({ sha: SHA, repository: REPO }, () => ({ workflow_runs: [{ ...green, conclusion: 'failure' }, green] }))).toBe(green.html_url)
  })

  it('reads the repository from either form of a GitHub address, and nothing else', () => {
    for (const url of ['git@github.com:someone/slate.git', 'https://github.com/someone/slate.git\n', 'https://github.com/someone/slate']) expect(repositoryOf(url)).toBe(REPO)
    expect(repositoryOf('git@example.com:someone/slate.git')).toBeNull()
    expect(thisRepository()).toBe(repositoryOf(JSON.parse(read('package.json')).repository.url))
  })
})

describe('merge-test: the commit CI tests', () => {
  let dir = ''
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
  const git = (args: string[], extra: Record<string, string> = {}) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, ...extra } }).trim()
  const commit = (file: string, text: string) => {
    writeFileSync(join(dir, file), text)
    git(['add', file])
    git(['-c', 'user.name=a', '-c', 'user.email=a@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', file])
    return git(['rev-parse', 'HEAD'])
  }
  let base = ''
  let head = ''
  let clash = ''
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'slate-merge-test-'))
    git(['init', '-q', '-b', 'main'])
    commit('a', 'one\n')
    git(['switch', '-q', '-c', 'work'])
    head = commit('b', 'two\n')
    git(['switch', '-q', '-c', 'clash', 'main'])
    clash = commit('a', 'other\n')
    git(['switch', '-q', 'main'])
    base = commit('a', 'three\n')
  }, 60_000)
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('is the same commit whoever asks, with the parents and the tree git merge makes', () => {
    const tree = mergedTree(base, head, git) as string
    const sha = testCommit({ base, head, tree }, git) as string
    const elsewhere = (args: string[], e: Record<string, string>) => git(args, { GIT_AUTHOR_NAME: 'someone else', GIT_COMMITTER_DATE: '1 +0000', ...e })
    expect(testCommit({ base, head, tree }, elsewhere)).toBe(sha)
    expect(git(['show', '-s', '--format=%P %T', sha])).toBe(`${base} ${head} ${tree}`)
    git(['-c', 'user.name=a', '-c', 'user.email=a@example.invalid', 'merge', '-q', '--no-ff', '--no-commit', 'work'])
    expect(git(['write-tree'])).toBe(tree)
    git(['merge', '--abort'])
  }, 60_000)

  it('is another commit for other parents or another tree, so an older run never stands for it', () => {
    const tree = mergedTree(base, head, git) as string
    const other = git(['rev-parse', `${base}^{tree}`])
    const all = [{ base, head, tree }, { base: head, head: base, tree }, { base, head: clash, tree }, { base, head, tree: other }].map((c) => testCommit(c, git) as string)
    expect(new Set(all).size).toBe(4)
  }, 60_000)

  it('is none when the branches conflict', () => {
    expect(mergedTree(base, clash, git)).toBeNull()
  }, 60_000)
})

describe('the push checks fail closed', () => {
  it('started through a symlink, each still checks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'slate-symlink-'))
    try {
      for (const [script, args, input] of [
        ['scripts/agents/merge-test.mjs', [], ''],
        ['tools/guards/release-ci-gate.mjs', [], ''],
        ['scripts/agents/check-push.mjs', [], `refs/heads/main ${'a'.repeat(40)} refs/heads/main ${'0'.repeat(40)}\n`],
      ] as const) {
        const link = join(dir, script.split('/').at(-1)!)
        symlinkSync(join(process.cwd(), script), link)
        expect(spawnSync(process.execPath, [link, ...args], { input }).status, script).not.toBe(0)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('a range git cannot read is a change nobody confirmed, not "no change"', () => {
    const gone = readableDiff(() => ({ status: 128, stdout: '' }))
    expect(gone('A', 'B')).toMatch(/^unreadable/)
    expect(gone('A', 'A')).toBe('')
    expect(readableDiff(() => ({ status: 0, stdout: '' }))('A', 'B')).toBe('')
  })
})

describe('merge-wp: main gets only a merge CI passed on', () => {
  const src = read('scripts/agents/merge-wp.mjs')
  it('asks before merging, compares the tree after, and runs tests here only for --local', () => {
    expect(src.indexOf('if (!url) fail(')).toBeGreaterThan(0)
    expect(src.indexOf('if (!url) fail(')).toBeLessThan(src.indexOf("sh('git', ['merge', '--no-ff'"))
    expect(src).toMatch(/if \(!local && git\('write-tree'\) !== testedTree\) \{\n\s+sh\('git', \['merge', '--abort'\]\)\n\s+fail\(/)
    expect(src).toMatch(/const checks = !local \? \[\] : \[\['typecheck'\], \['lint'\], \['guards'\], \['test'\], \['test:main'\]/)
  })
})
