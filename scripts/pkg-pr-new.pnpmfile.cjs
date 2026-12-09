// pnpm hook used when vitest comes from pkg.pr.new, enabled through
// `pnpmfile:` by scripts/set-vitest-version.mjs.
//
// pkg.pr.new rewrites the dependencies between vitest packages to URLs but
// keeps their peer dependencies as plain versions (vitest peers on
// `@vitest/browser-playwright: 5.2.0-beta.1`). pnpm then sometimes satisfies
// such a peer with a second copy of the package from npm instead of the
// overridden copy the app has, depending on resolution order. Relaxing these
// peer ranges to `*` leaves the app's own copy as the only candidate.
const isVitestPackage = name => name === 'vitest' || name.startsWith('@vitest/')

module.exports = {
  hooks: {
    readPackage(pkg) {
      if (!isVitestPackage(pkg.name) || !pkg.peerDependencies)
        return pkg
      for (const name of Object.keys(pkg.peerDependencies)) {
        if (isVitestPackage(name))
          pkg.peerDependencies[name] = '*'
      }
      return pkg
    },
  },
}
