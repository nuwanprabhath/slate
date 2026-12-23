# A faster release: drafts to adopt

Status: drafted 2026-12-23 on `ci/fast-release`, not adopted, never run on GitHub. The folders beside this file mirror
the repository; they are guard files (or tests that must land with them), so they wait for the maintainer's unlock.
(`docs/release` matches `.gitignore`'s `release/`: a new file here needs `git add -f`.) The scripts are in place: `scripts/release.mjs`, `scripts/release-artifacts.mjs`, `scripts/ci/native-cache-key.mjs`,
tested by `packages/desktop/test/releaseFlow.test.ts`. `release.mjs` refuses to run until the drafts are adopted.

## What changes

Today a commit is checked twice (on main, then on its tag), and only then built. The new order:

1. `node scripts/release.mjs` checks the preconditions and pushes HEAD to `release/<version>`.
2. `ci.yml` runs every check there and builds the packages at the same time. The last job, `seal`, starts only when
   all others passed, and records the SHA-256 of each release file.
3. The script asks you to type the version, then pushes main and the tag in one atomic push. The pre-push hook runs.
4. `release.yml` finds that run, checks every file against the sealed hashes, signs and publishes. It builds nothing.

A failed candidate leaves main, the tag and the version unused. Today a failure after tagging burns the version,
because the tag ruleset forbids moving or deleting a `v*` tag.

| File | Change |
| --- | --- |
| `ci.yml` | Also runs on `release/**` (with packages) and `ci/**` (checks only, no pull request needed). A push to main whose commit passed as a candidate is not checked again. |
| `verify.yml` | Ubuntu tests split into four jobs. Test jobs restore a cached native build. Adds `sbom` and `seal`, and timeouts. |
| `native.yml` (new) | One native target: build from the pinned tarballs, check it, and for a candidate package that same build. |
| `release.yml` | `gate` and `publish` only. |
| `nightly.yml` | Adds the native module on all three targets; on main it keeps two of the builds for the test jobs. |
| `.githooks/pre-push` | No local typecheck and unit tests for `release/**`, `ci/**`, or a commit CI passed. Refuses a tag with no candidate run. |
| `release-ci-gate.mjs` | Comments and messages only. |
| Three test files | Pin the new shape (`releaseConfig`, `hooks`, `packaging`). |

## Time

Measured: job and step times from GitHub for five CI or tag runs and six releases (v0.8.0 to v0.9.3). Estimated: sums of
those measured steps in the new order.

| | v0.9.3, measured | New, estimated | With no cached native build, estimated |
| --- | --- | --- | --- |
| Checks on main | 20.7 min | | |
| Checks and packages on the candidate | | 9 min (7.5 to 11) | 13 min (10 to 15) |
| Tag: checks again, build, publish | 30.7 min | | |
| Tag: gate, sign, publish | | 1 to 1.5 min | 1 to 1.5 min |
| **Total on GitHub** | **51 min** | **about 10.5 min (8.5 to 12.5)** | **about 14 min (11 to 16.5)** |
| macOS machines asked for | 7 (2 Intel) | 2 | 2 |

Waiting for a macOS machine comes on top, before and after: usually 2 to 10 s, but 5, 5, 10 and 15 min in the sample.
The pre-push hook also ran typecheck and `npm test` on the Mac at each push: 4 min 15 s when measured, on a busy machine.

| Job on a candidate | Estimate | From |
| --- | --- | --- |
| Native module and package, macOS (the longest) | 7.5 to 10.5 min | native job 224 to 407 s, one2html 52 to 85, packaging 75 to 91, setup and upload |
| Native module and package, Linux | 6.5 to 9 min | native job 297 to 401 s, one2html 32 to 41, packaging 61 to 98 |
| Unit tests and smoke, macOS | 4.5 to 8 min | today's job (464 to 839 s) without its 198 to 372 s native build |
| E2E 2 of 2 | 6.5 to 7 min | 326 s of tests (per-test times of run 48903479145, over two workers), setup |
| E2E perf, os-shared, memory | 5 min | 164 + 34 + 16 s, setup |
| E2E 1 of 2; unit and main tests | 4.5 min; 3.5 min | 206 s; 51 + 76 s; setup |

More e2e shards would not help: the macOS package job is longer. Playwright splits by test count, so three shards still
leave one of 294 s.

**Not parallel:** the `perf` project (wall-clock budgets, alone on its machine), `os-shared` (one worker), and the
memory evidence (it sets the machine's core pattern).

## Work that goes, and what covers it

| Removed | Covered by |
| --- | --- |
| The tag's second `verify` (21 min) | The candidate run on the same commit. `release.yml` refuses any other. |
| The full run on main after a release | The same run. Any other push to main is checked in full. |
| Typecheck in the Ubuntu test job | The lint job: same command, runner image and Node. |
| Native builds in the Ubuntu and macOS test jobs (4 to 6 min each) | The `native` jobs, which build the same sources afresh in the same run. |
| `release.yml`'s own native and app builds | The `native` jobs. The binary the KATs, sanitizers and database tests ran on is now the one shipped; before, it was built again. |
| darwin-x64 on every push (10 to 15.5 min, Intel) | The nightly. See below. |

**darwin-x64.** No release ships it; the README tells Intel users to build from source. All 70 traced test ids still pass
without its reports (`--verify-run` on run 48903479145). What is lost: an x64-only break shows up to a day later, and
nothing ties x64 to the released commit. A failed scheduled nightly is owed a triage before the next tag.

## Security

**Reusing packages from another run.** What could go wrong, and what stops it:

| Threat | Control |
| --- | --- |
| A fork or pull request supplies the packages | The run must be `ci.yml`, event `push`, branch `release/<version>`, this repository, exactly the tagged commit, finished and green. Its workflow file is therefore the tagged commit's own. |
| A run that skipped checks | `seal` needs every job. Runs on main and `ci/**` have no manifest, so they never qualify. |
| Another job of the run adds or replaces an artefact (npm packages run in the test and SBOM jobs) | Each building job reports hashes as job outputs, which only that job can set. `seal` runs last, without npm. `publish` downloads by exact name and refuses a changed, missing or extra file before signing. This is stricter than today, where any `release-*` artefact of the run is signed. |
| Artefacts change between CI and the tag | They are immutable once the run ends; a deleted or expired one stops the release (14 days). |
| A tag on another commit | Unchanged: ancestor of main, version match, `release` environment for `v*` tags only. |

Not covered, as today: a malicious npm package inside a packaging job can change what that job builds.

Unchanged: tarball pins, the FIPS digest pin (packages build without `--update-pin`, then `git diff`), KATs, export check,
fuses, the packaged FIPS smoke, the evidence commit check, the SBOM in a job of its own, all three signatures, and no
npm or npx beside the signing keys. The ratchet and the `Guardrail-Change` check get stronger: on `release/**` they
compare with the old main, while on a push to main `origin/main` is the pushed commit itself.

**Caches.** A cache is readable by its own branch and, if written on main, by all; any code in a main run can write one.
So shipped packages use none: native code from the pinned tarballs, npm from the registry. Test jobs may restore the
native build. A poisoned one could hide a failure in those tests, but not reach users, and the fresh binary still passes
its own KATs, database tests and packaged smoke. Only the nightly on main saves it. The key covers the lock file, build
scripts, sources, FIPS pin, node-gyp version, runner OS and compiler. A new key means a cold run until the next nightly.

**D-1 secrets.** The macOS certificate must be present where the app is built, so those (still empty) secrets are now read
on `release/**` instead of `v*`. Before setting them, put them in an environment limited to `release/**`. The Linux
package key moves to the `publish` job.

## macOS machines

Two per release: one packages, one tests. `release.mjs` asks again, up to eight times, for a job GitHub gave no machine,
and never re-runs a job that failed. Apiary's `mac-share` (two runs, whichever Mac comes first does the work) is not
copied: it helps only when the second Mac is much later than the first, and costs three more workflows and a token that
can cancel runs. Reconsider it if two of the next five releases wait more than 15 minutes for the second Mac.

## Work still done on the Mac

| Where | Today | Proposal |
| --- | --- | --- |
| pre-push | typecheck, unit tests | Drafted: left to CI. The confirmation, CI and cadence checks stay; they need local state. |
| `merge-wp` | typecheck, lint, guards, unit, main and spec e2e on the merge result | Not drafted. It could push the unsigned merge commit to `ci/<branch>`, wait for a green run, then sign the same tree. It publishes the branch before the merge, so it is your call. |
| Stop hook | typecheck, lint, guards, the unit tests a change needs | Keep. It is the agents' feedback, and agents never push. |
| Checklist | `e2e:packaged` | Not drafted. A Linux job could run it; nobody has tried it there. |

To run the whole gate on a work branch: `git push origin HEAD:ci/<name>`.

## Adopting it

The branch touches security paths, so it needs the security review first. Then, in Terminal, not an agent session:

```sh
cd /Users/nuwan/projects/pet-projects/slate
node scripts/agents/unlock.mjs ci/fast-release "$PWD/.claude/worktrees/release-flow"

cd .claude/worktrees/release-flow
git merge main   # if one of the drafted files changed there, carry that change into the draft first
cp -R docs/release/fast-release/.github docs/release/fast-release/.githooks docs/release/fast-release/tools docs/release/fast-release/packages .
git rm -rq docs/release/fast-release/.github docs/release/fast-release/.githooks docs/release/fast-release/tools docs/release/fast-release/packages
npm run guards && npm run test:main -- src/main/releaseConfig.test.ts
git add -A
git commit -m "ci: check and build a release once, on release/<version>" \
  --trailer "Guardrail-Change: release.yml publishes the packages a green candidate run built"
```

In the same commit, update `CLAUDE.md` (Releasing, step 3: run `node scripts/release.mjs`) and
`docs/compliance/release-checklist.md` ("The tag runs the full gate" and "The traced tests ran": the candidate does).

**Trial.** Nothing here can publish: that needs a `v*` tag.

```sh
git push origin HEAD:ci/fast-release     # the checks alone
git push origin HEAD:release/trial       # the checks, the packages and the seal

export GITHUB_REPOSITORY=nuwanprabhath/slate; sha=$(git rev-parse HEAD); version=$(node -p "require('./package.json').version")
node scripts/release-artifacts.mjs find "$sha" trial          # prints run-id=<id>
for a in release-linux-x64 release-darwin-arm64 sbom traceability-evidence; do gh run download <id> -n $a -D /tmp/trial; done
gh run download <id> -n release-manifest -D /tmp/trial-manifest
node scripts/release-artifacts.mjs check /tmp/trial /tmp/trial-manifest/release-manifest.json "$sha" "$version" <id>
git push origin :release/trial :ci/fast-release
```

That covers all of `release.yml` except downloading across runs and signing, which first run on a real tag. Then merge
with `merge-wp.sh`, confirm the guard changes and push main. Run the Nightly workflow once on main to fill the cache.
Release with `node scripts/release.mjs --dry-run`, then without the flag.

**Rolling back.** `git revert` the adoption commit, with a `Guardrail-Change:` trailer. The old flow needs nothing else:
push main, wait for CI, push the tag. If `release.yml` fails on the first real tag, that version is spent: revert, bump it
and release the old way.

## Seen on the way, not changed

- `e2e/fixtures.ts` starts Xvfb without `-noreset`. Apiary traced its "Missing X server" flake to the reset that causes.
- one2html is built with an unpinned Rust nightly, and it ships.
