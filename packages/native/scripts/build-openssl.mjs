#!/usr/bin/env node
// Builds the two OpenSSL pieces @slate/native needs, per target (audit §4.9):
//  1. libcrypto 3.5.x, static, hidden visibility -> .build/openssl/<target>/{include,lib/libcrypto.a}, and the
//     `openssl` command linked against it -> .build/openssl/<target>/bin/openssl. Only tests and tools run that
//     command (the update signer's tests sign SLH-DSA with it; crossCheck.sh can verify with it); nothing ships it.
//  2. the OpenSSL FIPS Provider from the validated 3.1.2 source (CMVP #4985), built exactly as its
//     Security Policy says (`./Configure enable-fips && make && make install_fips`)
//     -> fips/<target>/{fips.dylib|fips.so, fipsmodule.cnf}, and its SHA-256 into fips-digest.json.
// Each tarball must hash to the pin in deps.lock.json; anything else is refused before extraction.
//
// PQ-A1, D-13: libcrypto must keep ML-DSA, ML-KEM and SLH-DSA (update signatures, the inventory); the build fails
// otherwise.
//
// Usage: node scripts/build-openssl.mjs [--target darwin-arm64|darwin-x64|linux-x64] [--only openssl|fips] [--jobs N]
//        node scripts/build-openssl.mjs --fips-from <dir>   (copy the provider and its config from <dir>, which must match
//          the committed pin: another toolchain compiles other bytes, so scripts/mac-local.mjs ships CI's own)
//        node scripts/build-openssl.mjs --check-pq [--libcrypto <path>]   (only the PQ check, on an existing build)
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  BUILD_DIR,
  buildEnv,
  checkPin,
  configureTarget,
  fipsModuleFile,
  fipsOutDir,
  hostTarget,
  opensslPrefix,
  PACKAGE_DIR,
  patchOpensslArgon2,
  sha256File,
} from './lib.mjs'
import { extractTarball, fetchPinned } from './fetch.mjs'

const { values: args } = parseArgs({
  options: {
    target: { type: 'string', default: hostTarget() },
    only: { type: 'string' },
    jobs: { type: 'string', default: String(cpus().length) },
    offline: { type: 'boolean', default: false },
    'update-pin': { type: 'boolean', default: false },
    'fips-from': { type: 'string' },
    'check-pq': { type: 'boolean', default: false },
    libcrypto: { type: 'string' },
  },
})
const target = args.target
const cfgTarget = configureTarget(target)
const lock = JSON.parse(readFileSync(join(PACKAGE_DIR, 'deps.lock.json'), 'utf8'))

function run(cmd, argv, cwd) {
  console.log(`$ (${basename(cwd)}) ${cmd} ${argv.join(' ')}`)
  execFileSync(cmd, argv, { cwd, stdio: ['ignore', 'inherit', 'inherit'], env: buildEnv(process.env, target) })
}

const fetchVerified = (dep) => fetchPinned(dep, { offline: args.offline })
const extract = (tarball, into) => extractTarball(tarball, into, run)

/** Cross-compiling darwin-x64 on arm64 needs -arch; Configure's darwin64-x86_64-cc sets it. */
const jobs = `-j${args.jobs}`
const UNREACHABLE_PREFIX = '/nonexistent/slate-openssl'

const UNREACHABLE_PREFIX_ARGS = [`--prefix=${UNREACHABLE_PREFIX}`, `--openssldir=${UNREACHABLE_PREFIX}/ssl`, '--libdir=lib']
const LIBCRYPTO_CONFIGURE = ['no-shared', 'no-tests', 'no-legacy', 'no-docs', 'enable-ec_nistp_64_gcc_128', '-fPIC', '-fvisibility=hidden']
const PQ_DISABLES = ['no-ml-dsa', 'no-ml-kem', 'no-slh-dsa']
const PQ_SYMBOLS = ['ossl_ml_dsa_verify', 'ossl_ml_kem_encap_seed', 'ossl_slh_dsa_verify']

function refusePqDisables(configureArgs) {
  const bad = configureArgs.filter((a) => PQ_DISABLES.includes(a))
  if (bad.length) throw new Error(`build-openssl: libcrypto must keep its post-quantum algorithms; remove ${bad.join(', ')} from Configure`)
}

/** Fails unless the archive defines both PQ entry points (Mach-O names carry a leading underscore). */
function checkPqSymbols(archive) {
  const nm = execFileSync('nm', [archive], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  const defined = new Set([...nm.matchAll(/^[0-9a-fA-F]+ T _?(\w+)$/gm)].map((m) => m[1]))
  const missing = PQ_SYMBOLS.filter((sym) => !defined.has(sym))
  if (missing.length) throw new Error(`build-openssl: ${archive} lacks ${missing.join(', ')} (ML-DSA / ML-KEM / SLH-DSA compiled out)`)
  console.log(`build-openssl: ${basename(archive)} defines ${PQ_SYMBOLS.join(', ')}`)
}

async function buildLibcrypto() {
  const src = join(BUILD_DIR, target, `openssl-${lock.openssl.version}`)
  const prefix = opensslPrefix(target)
  extract(await fetchVerified(lock.openssl), src)
  // Audit C4: Argon2id at real cost must not need the 1 MiB secure heap (lib.mjs, patchOpensslArgon2).
  const argon2 = join(src, 'providers', 'implementations', 'kdfs', 'argon2.c')
  writeFileSync(argon2, patchOpensslArgon2(readFileSync(argon2, 'utf8')))
  // Review N4: the paths compiled into libcrypto (OPENSSLDIR, MODULESDIR, ENGINESDIR) point at a
  // directory that cannot exist, never at the build machine. scc_preinit/scc_init never consult them
  // anyway (NO_LOAD_CONFIG, explicit provider search path). make install_dev uses DESTDIR to land here.
  const configure = ['./Configure', cfgTarget, ...LIBCRYPTO_CONFIGURE, ...UNREACHABLE_PREFIX_ARGS]
  refusePqDisables(configure)
  run('perl', configure, src)
  run('make', [jobs, 'build_libs'], src)
  run('make', [jobs, join('apps', 'openssl')], src)
  const destdir = join(BUILD_DIR, target, 'destdir')
  rmSync(destdir, { recursive: true, force: true })
  rmSync(prefix, { recursive: true, force: true })
  run('make', ['install_dev', `DESTDIR=${destdir}`], src)
  // A fresh checkout has no .build/openssl yet; rename() does not create parents.
  mkdirSync(dirname(prefix), { recursive: true })
  renameSync(join(destdir, UNREACHABLE_PREFIX), prefix)
  rmSync(destdir, { recursive: true, force: true })
  mkdirSync(join(prefix, 'bin'), { recursive: true })
  copyFileSync(join(src, 'apps', 'openssl'), join(prefix, 'bin', 'openssl'))
  chmodSync(join(prefix, 'bin', 'openssl'), 0o755)
  rmSync(src, { recursive: true, force: true })
  checkPqSymbols(join(prefix, 'lib', 'libcrypto.a'))
}

function copyFipsProvider(from) {
  const files = [fipsModuleFile(target), 'fipsmodule.cnf']
  const [provider, config] = files.map((f) => sha256File(join(from, f)))
  checkPin(target, { provider, config }, readPins(join(PACKAGE_DIR, 'fips-digest.json')), false)
  const out = fipsOutDir(target)
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  for (const f of files) copyFileSync(join(from, f), join(out, f))
  console.log(`${files.join(' and ')} from ${from} match fips-digest.json`)
}

async function buildFipsProvider() {
  const src = join(BUILD_DIR, target, `openssl-fips-${lock.fipsProvider.version}`)
  const prefix = join(BUILD_DIR, target, 'fips-install')
  extract(await fetchVerified(lock.fipsProvider), src)
  // The Security Policy's procedure, with a private prefix so nothing touches the system.
  run('perl', ['./Configure', 'enable-fips', cfgTarget, `--prefix=${prefix}`, `--openssldir=${join(prefix, 'ssl')}`, '--libdir=lib'], src)
  run('make', [jobs], src)
  rmSync(prefix, { recursive: true, force: true })
  run('make', ['install_fips'], src)
  const moduleName = fipsModuleFile(target)
  const moduleFile = join(prefix, 'lib', 'ossl-modules', moduleName)
  const out = fipsOutDir(target)
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  copyFileSync(moduleFile, join(out, moduleName))
  // L-3 (open): the config is generated here, at build time, and shipped. -self_test_onload leaves
  // out the install indicators, so the module runs its self-tests at every load on every machine.
  run('perl', [join(src, 'util', 'wrap.pl'), join(src, 'apps', 'openssl'), 'fipsinstall', '-module', join(out, moduleName), '-out', join(out, 'fipsmodule.cnf'), '-self_test_onload'], src)
  // Review M4: the pin is an input. A mismatch stops the build unless --update-pin was given on purpose.
  const digestFile = join(PACKAGE_DIR, 'fips-digest.json')
  const actual = { provider: sha256File(join(out, moduleName)), config: sha256File(join(out, 'fipsmodule.cnf')) }
  const pins = checkPin(target, actual, readPins(digestFile), args['update-pin'])
  writeFileSync(digestFile, JSON.stringify(pins, null, 2) + '\n')
  console.log(`${moduleName} and fipsmodule.cnf match fips-digest.json: ${JSON.stringify(actual)}`)
  rmSync(src, { recursive: true, force: true })
  rmSync(prefix, { recursive: true, force: true })
}

if (args['check-pq']) {
  refusePqDisables(LIBCRYPTO_CONFIGURE)
  checkPqSymbols(args.libcrypto ?? join(opensslPrefix(target), 'lib', 'libcrypto.a'))
} else {
  if (args.only !== 'fips') await buildLibcrypto()
  if (args['fips-from'] !== undefined) copyFipsProvider(args['fips-from'])
  else if (args.only !== 'openssl') await buildFipsProvider()
}

/** fips-digest.json, or no pins yet. Read once, not checked first: the file cannot change in between. */
function readPins(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') return {}
    throw e
  }
}
