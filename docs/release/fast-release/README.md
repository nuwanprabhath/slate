# The one-pass release

In use from v0.10.0. A commit is checked and built once, on `release/<version>`, before its tag exists. `CLAUDE.md`
(Releasing) has the steps; this file says how it works, what it replaced and why it is safe.
(`docs/release` matches `.gitignore`'s `release/`: a new file here needs `git add -f`.)

## What changed

Up to v0.9.3 a commit was checked twice (on main, then on its tag), and only then built. The order now:

1. `node scripts/release.mjs` checks the preconditions and pushes HEAD to `release/<version>`.
2. `ci.yml` runs every check there and builds the packages at the same time. The last job, `seal`, starts only when
   all others passed, and records the SHA-256 of each release file.
3. The script pushes main and the tag in one atomic push, on the version you typed at the start. The pre-push hook runs.
4. `release.yml` finds that run, checks every file against the sealed hashes, signs and publishes. It builds nothing.

A failed candidate leaves main, the tag and the version unused. A failure after tagging used to burn the version,
because the tag ruleset forbids moving or deleting a `v*` tag.

| File | Change |
| --- | --- |
| `ci.yml` | Also runs on `release/**` (with packages) and `ci/**` (checks only, no pull request needed). A push to main whose commit passed as a candidate is not checked again. |
| `verify.yml` | Ubuntu tests split into four jobs. Test jobs restore a cached native build. Adds `sbom` and `seal`, and timeouts. |
| `native.yml` (new) | One native target: build from the pinned tarballs, check it, and for a candidate package that same build. |
| `mac.yml`, `mac-local.yml` (after v0.10.0) | The macOS half as a run of its own, and the way in for one the maintainer's Mac did. See below. |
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
| Unit tests and smoke, macOS | 4.5 to 8 min | the old job (464 to 839 s) without its 198 to 372 s native build |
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
| Another job of the run adds or replaces an artefact (npm packages run in the test and SBOM jobs) | Each building job reports hashes as job outputs, which only that job can set. A job may name only the kinds of file it builds, so the SBOM or evidence job cannot add a package. `seal` runs last, without npm. `publish` downloads by exact name and refuses a changed, missing or extra file before signing. Before, any `release-*` artefact of the run was signed. |
| Artefacts change between CI and the tag | `publish` checks every file against the manifest. The manifest itself rests on GitHub taking no upload for a finished run, which is not tested here; a deleted or expired one stops the release (14 days). |
| A tag on another commit | Unchanged: ancestor of main, version match, `release` environment for `v*` tags only. |

Not covered, as before: a malicious npm package inside a packaging job can change what that job builds.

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
on `release/**` instead of `v*`. Before setting them, give the macOS packaging job an `environment:` limited to `release/**`, put them there, and make packaging fail when
they are expected but empty: without the `environment:` they arrive empty and the app stays ad-hoc signed. The Linux
package key moves to the `publish` job.

## macOS machines

GitHub can keep a job waiting hours for a Mac, and drops it after 15 minutes. So the macOS half of a candidate (`mac.yml`:
unit, main-process and smoke tests, the native module, the packages) is a run of its own, and two parties do it at once:

1. GitHub's Macs, two per release. `release.mjs` asks again, up to eight times, for one that never came.
2. The maintainer's Mac. `scripts/mac-local.mjs` runs the same commands (`tools/guards/macHalf.test.ts` compares them) on
   a fresh copy of the commit in `~/Library/Caches/slate-mac-build`.

The candidate's own run waits in `The first Mac to pass`, takes that half's packages and reports, and goes on to the
evidence and the seal. A check that fails on either Mac before then stops the release. `--ci-only` leaves the macOS half to GitHub.

**Close agent sessions while this Mac builds a release.** They run as the same user, so one could change the copy.

Everything is asked at the start, so nobody has to stay at the Mac: the version, and the Keychain dialog. Refuse a dialog
that comes at any other time. In a process that ends at once, the lead key signs a new key for this commit and version alone. When this
Mac is first, that key signs the SHA-256 of every file, taken before any test ran, and is gone. The files travel in a draft release, which is never
published. `mac-local.yml` takes them in only if the signature and every hash match; it installs nothing.

Once `tools/guards/unlock-key.pub` holds the lead's ML-DSA-87 key too, the Keychain shows two dialogs at the start, one for each key,
and the approval, the keys made for the release and the signature over the files all come in pairs. Both of each must verify.

| Threat | Control |
| --- | --- |
| Someone, or an agent, with a token that can write puts packages in the draft or starts `mac-local.yml` | `mac-local.yml` takes nothing in without the Keychain dialog. As before, a write token that can move main and push a tag is not stopped by GitHub: the pre-push hook is local. |
| The files change between the build and the signing | Hashed before the tests; the record goes to `release.mjs` over a pipe; checked again when taken in, by the candidate, and before signing. |
| A signature is used for another commit or version, or one made for a merge or an unlock is used here | The approval names the commit and version, and starts with a line of its own. |
| Git settings of the maintainer's repository (replaced objects, filters) put other files in the copy | The copy is a new repository, fetched from GitHub with no other settings. |
| Other code reads the lead key, or the one it approved | `scripts/agents/sign-mac-build.mjs` reads the lead key in a process that ends at once; the one that waits holds only the approved key, and signs one record. Both load only `scripts/agents/` and refuse Node's debugger. The scripts around them are guard files. |
| This Mac compiles another FIPS provider | It does not compile one: it copies CI's, and the build refuses any that does not match the pin. |

Not covered: any program running as the maintainer, malware or an agent, can change what this Mac builds (D-15 in `docs/compliance/decisions.md`). It also compiles with
the Xcode tools installed there, newer than GitHub's; `mac-minimum-system.sh` checks that every program still runs on the
oldest macOS the app names.

The Mac needs Node 22, Rust (`brew install rustup`), `openssl@3` and 10 GB free. Without them it says so and GitHub does
the work alone.

## Work still done on the Mac

| Where | Up to 0.9.3 | Now, or proposed |
| --- | --- | --- |
| pre-push | typecheck, unit tests | Done: left to CI. The hook refuses main until CI passed on it. The confirmation, CI and cadence checks stay; they need local state. |
| `merge-wp` | typecheck, lint, guards, unit, main and spec e2e on the merge result | Done. `scripts/test-merge.mjs` pushes the unsigned merge commit to `ci/merge-*` and follows its run; `merge-wp` signs only a merge with a green one. The branch is public before the merge. `--local` is the fallback. |
| Stop hook | typecheck, lint, guards, the unit tests a change needs | Keep. It is the agents' feedback, and agents never push. |
| Checklist | `e2e:packaged` | Not done. A Linux job could run it; nobody has tried it there. |

A merge, a pull request and a push to `ci/<name>` wait only for the essentials: lint, guards, typecheck, and the unit,
main-process and e2e tests on Ubuntu. The whole gate adds macOS, the native module built from source, performance, memory
and the traced evidence. It runs on every release candidate, on main after each merge, and for a change to what only it
checks (`scripts/ci/gate-scope.mjs`: the native module, the vault and database, the npm lock file, the workflows). So a fault only
macOS shows turns main red after the merge, and stops the release. A run on main that only lacked
machines is asked again by itself (`.github/workflows/requeue.yml`).

## Changing it

Nothing on a `ci/**` or `release/**` branch can publish: that needs a `v*` tag. Try a change to the workflows there first:

```sh
git push origin HEAD:ci/<name>           # the checks alone
git push origin HEAD:release/trial       # the checks, the packages and the seal

export GITHUB_REPOSITORY=nuwanprabhath/slate; sha=$(git rev-parse HEAD); version=$(node -p "require('./package.json').version")
node scripts/release-artifacts.mjs find "$sha" trial          # prints run-id=<id>
for a in release-linux-x64 release-darwin-arm64 sbom traceability-evidence; do gh run download <id> -n $a -D <dir>/trial; done
gh run download <id> -n release-manifest -D <dir>/manifest
node scripts/release-artifacts.mjs check <dir>/trial <dir>/manifest/release-manifest.json "$sha" "$version" <id>
git push origin :release/trial :ci/<name>
```

That covers all of `release.yml` except downloading across runs and signing. After a change to the native sources, run
the Nightly workflow once on main to fill the test jobs' cache.

**Rolling back.** `git revert` the adoption commit, with a `Guardrail-Change:` trailer. The old flow needs nothing else:
push main, wait for CI, push the tag. If `release.yml` fails on the first real tag, that version is spent: revert, bump it
and release the old way.

## Seen on the way, not changed

- one2html is built with an unpinned Rust nightly, and it ships. The cache key leaves the nightly out, so test jobs can
  run an older one2html than the package holds; pinning the date closes both.
