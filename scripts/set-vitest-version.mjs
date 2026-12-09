// Points every vitest package in the workspace at one version, through pnpm
// overrides in pnpm-workspace.yaml.
//
//   node scripts/set-vitest-version.mjs 5.1.0
//   node scripts/set-vitest-version.mjs https://pkg.pr.new/vitest@78fd392
//   pnpm install --no-frozen-lockfile
//   node scripts/set-vitest-version.mjs --verify
//
// An npm version is used as is. A pkg.pr.new URL names the main `vitest`
// package only; its commit (or PR number) is reused for every `@vitest/*`
// package, e.g. https://pkg.pr.new/@vitest/coverage-v8@78fd392. All vitest
// packages have to be on the same version, so mixing is never needed.
//
// Overrides apply to the whole dependency graph, so dependencies that import
// `vitest` themselves (`@testing-library/jest-dom/vitest`) get the same copy.
// `--verify` checks after the install that every vitest package resolved to
// exactly one copy.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const WORKSPACE_FILE = join(ROOT, 'pnpm-workspace.yaml')
const MARKER = '# vitest version overrides, written by scripts/set-vitest-version.mjs'

const NPM_VERSION = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/
// short form https://pkg.pr.new/vitest@<ref>, or the long form
// https://pkg.pr.new/<owner>/<repo>/vitest@<ref>
const PKG_PR_NEW = /^https:\/\/pkg\.pr\.new\/(?:[\w.-]+\/[\w.-]+\/)?vitest@([\w.-]+)$/

// Packages published from the vitest monorepo. The `@vitest/` scope also
// holds forks versioned on their own (`@vitest/istanbul-lib-*`), hence the
// explicit list. The webdriverio and preview providers are left out: they are
// optional peers of vitest that no app uses, and an override for a peer makes
// pnpm install it.
const MONOREPO_PACKAGES = [
  'vitest',
  '@vitest/browser',
  '@vitest/browser-playwright',
  '@vitest/coverage-istanbul',
  '@vitest/coverage-v8',
  '@vitest/expect',
  '@vitest/mocker',
  '@vitest/pretty-format',
  '@vitest/runner',
  '@vitest/snapshot',
  '@vitest/spy',
  '@vitest/ui',
  '@vitest/utils',
  '@vitest/web-worker',
  '@vitest/ws-client',
]

export function resolveSpec(input) {
  const spec = input.trim()
  if (NPM_VERSION.test(spec)) {
    return { kind: 'npm', ref: spec, specFor: () => spec }
  }
  const match = spec.match(PKG_PR_NEW)
  if (match) {
    const ref = match[1]
    return { kind: 'pkg.pr.new', ref, specFor: name => `https://pkg.pr.new/${name}@${ref}` }
  }
  throw new Error(
    `invalid vitest version "${input}": expected an npm version like 5.1.0 `
    + 'or a pkg.pr.new URL like https://pkg.pr.new/vitest@78fd392',
  )
}

// the vitest packages the apps depend on directly
function directPackages() {
  const names = new Set(['vitest'])
  const appsDir = join(ROOT, 'apps')
  for (const app of readdirSync(appsDir)) {
    const file = join(appsDir, app, 'package.json')
    if (!existsSync(file))
      continue
    const pkg = JSON.parse(readFileSync(file, 'utf8'))
    for (const deps of [pkg.dependencies, pkg.devDependencies]) {
      for (const name of Object.keys(deps ?? {})) {
        if (name === 'vitest' || name.startsWith('@vitest/'))
          names.add(name)
      }
    }
  }
  return names
}

// npm: the direct dependencies are enough, vitest pins its internal packages
// to its own exact version.
// pkg.pr.new: internal dependencies are rewritten to URLs of the same commit,
// but peer dependencies keep plain versions (coverage-v8 peers on
// `@vitest/browser: 5.2.0-beta.1`), and pnpm resolves those from npm unless
// they are overridden too. Every monorepo package pkg.pr.new published for
// the commit is overridden; one it did not publish would fail the install.
async function packagesFor(spec) {
  const direct = directPackages()
  if (spec.kind === 'npm')
    return [...direct].sort()
  const candidates = [...new Set([...MONOREPO_PACKAGES, ...direct])]
  const published = await Promise.all(candidates.map(async (name) => {
    const response = await fetch(spec.specFor(name), { method: 'HEAD' })
    if (!response.ok && direct.has(name))
      throw new Error(`${spec.specFor(name)}: ${response.status}, but the apps depend on ${name}`)
    return response.ok ? name : null
  }))
  return published.filter(Boolean).sort()
}

export async function writeOverrides(input) {
  const spec = resolveSpec(input)
  const current = readFileSync(WORKSPACE_FILE, 'utf8')
  const base = current.includes(MARKER) ? current.slice(0, current.indexOf(MARKER)).trimEnd() : current.trimEnd()
  if (/^(?:overrides|minimumReleaseAgeExclude|blockExoticSubdeps|autoInstallPeers|pnpmfile):/m.test(base)) {
    throw new Error('pnpm-workspace.yaml already sets one of the keys this script writes; merge them by hand')
  }
  const packages = await packagesFor(spec)
  const lines = [
    MARKER,
    'overrides:',
    ...packages.map(name => `  '${name}': '${spec.specFor(name)}'`),
    // pnpm holds back releases younger than a day by default; a fresh vitest
    // release is exactly what we want to measure
    'minimumReleaseAgeExclude:',
    '  - vitest',
    `  - '@vitest/*'`,
    ...(spec.kind === 'pkg.pr.new'
      ? [
          // pkg.pr.new tarballs depend on each other by URL, which pnpm
          // rejects below the top level by default
          'blockExoticSubdeps: false',
          // auto-installed peers resolve their plain versions from npm, next
          // to the overridden copies; without it peers link to the apps' own
          'autoInstallPeers: false',
          // relaxes the plain-version peers between vitest packages, which
          // pnpm sometimes satisfies with a second copy from npm
          'pnpmfile: scripts/pkg-pr-new.pnpmfile.cjs',
        ]
      : []),
  ]
  writeFileSync(WORKSPACE_FILE, `${base}\n\n${lines.join('\n')}\n`)
  return { spec, packages }
}

// Every monorepo package must have resolved to one copy, whatever its peer
// variants. Reads the lockfile's `packages:` section, keyed
// `<name>@<version or tarball url>`; the virtual store in node_modules/.pnpm
// keeps stale copies from earlier installs.
export function verifyInstall() {
  const lockfile = readFileSync(join(ROOT, 'pnpm-lock.yaml'), 'utf8')
  const section = lockfile.slice(lockfile.indexOf('\npackages:\n'), lockfile.indexOf('\nsnapshots:\n'))
  const copies = new Map()
  for (const [, key] of section.matchAll(/^ {2}'?([^\s']+?)'?:$/gm)) {
    const at = key.indexOf('@', 1)
    const name = key.slice(0, at)
    if (!MONOREPO_PACKAGES.includes(name))
      continue
    if (!copies.has(name))
      copies.set(name, new Set())
    copies.get(name).add(key.slice(at + 1))
  }
  const duplicated = [...copies].filter(([, ids]) => ids.size > 1)
  return { copies, duplicated }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const input = process.argv[2]
  if (!input) {
    console.error('usage: node scripts/set-vitest-version.mjs <version | https://pkg.pr.new/vitest@ref> | --verify')
    process.exit(1)
  }
  try {
    if (input === '--verify') {
      const { copies, duplicated } = verifyInstall()
      for (const [name, ids] of [...copies].sort())
        console.log(`  ${name}: ${[...ids].join(', ')}`)
      if (duplicated.length > 0) {
        throw new Error(`more than one copy installed: ${duplicated.map(([name]) => name).join(', ')}`)
      }
      const vitest = JSON.parse(readFileSync(join(ROOT, 'apps', readdirSync(join(ROOT, 'apps'))[0], 'node_modules/vitest/package.json'), 'utf8'))
      console.log(`one copy of every vitest package, vitest ${vitest.version}`)
    }
    else {
      const { spec, packages } = await writeOverrides(input)
      console.log(`pnpm-workspace.yaml: ${packages.length} vitest packages -> ${spec.kind} ${spec.ref}`)
      for (const name of packages)
        console.log(`  ${name}: ${spec.specFor(name)}`)
    }
  }
  catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
