import { describe, expect, it } from 'vitest'
// @ts-expect-error -- plain JavaScript with no declaration file; the calls below pin its shape
import { whyNot } from '../../scripts/ci/requeue-main.mjs'
import { read } from './repo'

const run = { path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: 'a', status: 'completed', conclusion: 'failure', run_attempt: 1 }
const passed = { name: 'Lint', conclusion: 'success', steps: [{}] }
const dropped = { name: 'macOS', conclusion: 'cancelled', steps: [] }
const failed = { name: 'E2E', conclusion: 'failure', steps: [{}] }
const ask = (over: object = {}, jobs: object[] = [passed, dropped], mainSha = 'a') => whyNot({ run: { ...run, ...over }, jobs, mainSha }) as string | null

describe('asking again for machines on main', () => {
  it('asks only when every job that did not pass was never given a machine', () => {
    expect(ask()).toBeNull()
    expect(ask({}, [passed, dropped, failed])).toMatch(/E2E/)
    expect(ask({}, [passed, failed])).toMatch(/E2E/)
    expect(ask({ conclusion: 'success' }, [passed])).toBe('it passed')
    expect(ask({ conclusion: 'cancelled' })).not.toBeNull()
  })

  it('leaves other branches, events and workflows, a running run, and a commit main has left', () => {
    for (const over of [{ head_branch: 'ci/x' }, { event: 'pull_request' }, { path: '.github/workflows/release.yml' }, { status: 'in_progress' }]) expect(ask(over), JSON.stringify(over)).not.toBeNull()
    expect(ask({}, undefined, 'b')).toBe('main has moved on')
  })

  it('gives up after the first try and eight more', () => {
    expect(ask({ run_attempt: 8 })).toBeNull()
    expect(ask({ run_attempt: 9 })).toMatch(/no machine after 9 tries/)
  })

  it('the workflow may write only to Actions, and puts nothing from the finished run into a command', () => {
    const yml = read('.github/workflows/requeue.yml')
    expect(yml.match(/\w+: write/g)).toEqual(['actions: write'])
    expect([...yml.matchAll(/run: (.+)/g)].map((m) => m[1])).toEqual(['node scripts/ci/requeue-main.mjs'])
    expect(yml).not.toMatch(/\n\s+ref:|secrets\./)
  })
})
