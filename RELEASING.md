# Releasing

Steps marked **(maintainer)** publish something or need an account; do them yourself.

## Before

1. `main` is green in CI (Windows, macOS, Linux × Node 20 and 24).
2. Versions match in `packages/core/package.json` and `packages/cli/package.json`, and `CHANGELOG.md` has a
   section for this version.
3. Pack and try the packages from a clean folder, with a throwaway home so your real agent folders are not touched:

   ```bash
   pnpm -r build
   (cd packages/core && pnpm pack --pack-destination ../../.release)
   (cd packages/cli && pnpm pack --pack-destination ../../.release)
   ```

   Install both tarballs into an empty folder (`npm install <core>.tgz <cli>.tgz`), set `HOME`/`USERPROFILE` and
   `SKILLSYM_HOME` to a temporary folder, and run the README quickstart. `skillsym --version` must print the new
   version. `pnpm pack` turns the `workspace:*` dependency into the exact version, and `prepack` copies `LICENSE`
   (and the README for the CLI) into each package.

## Publish (automated)

The [Release workflow](.github/workflows/release.yml) publishes on a version tag. It checks that the tag matches
both package versions and has a `CHANGELOG.md` section, runs typecheck and tests, packs both packages, then
publishes `@skillsym/core` and `skillsym` with provenance. A version already on npm is skipped, so a rerun is safe.

It has two jobs: `build` (checks, tests, packs; no environment) and `publish`, which runs only for a `v*` tag, in
the `npm-publish` environment, and publishes the tarballs `build` made.

1. **(maintainer)** The first time only:
   - GitHub → Settings → Environments → `npm-publish`: add yourself as required reviewer (leave "Prevent
     self-review" off), and limit deployment branches and tags to the tag rule `v*`.
   - npmjs.com, for **each** of `@skillsym/core` and `skillsym`: Settings → Trusted publishing → GitHub Actions,
     with owner `HypeNeutron`, repository `skillsym`, workflow `release.yml`, environment `npm-publish`.
     No npm token goes into GitHub.
2. Bump both `package.json` versions, rename `## Unreleased` in `CHANGELOG.md` to `## <version> — <date>`, commit
   to `main` and wait for CI to pass.
3. **(maintainer)** `git tag v<version> && git push origin v<version>`. In the Release run, once `build` passes,
   click **Review deployments → Approve** to let `publish` run.
4. Check from a clean folder: `npx skillsym@<version> --version` on Windows, macOS and Linux.

To try the workflow without publishing, run it from the Actions tab (Run workflow) on any branch: only `build`
runs; it tests and uploads the two `.tgz` files as an artifact. Publishing only ever happens from a tag.

## Publish (by hand, fallback)

4. **(maintainer)** The first time only:
   - make the GitHub repository public (the README links to its issues);
   - create the npm organization `skillsym` (free for public packages), which owns the `@skillsym/core` name;
   - `npm login`.
5. **(maintainer)** Publish core first, then the CLI, which depends on it:

   ```bash
   cd packages/core && pnpm publish --access public
   cd ../cli && pnpm publish --access public
   ```

6. **(maintainer)** Tag and push: `git tag -a v<version> -m "skillsym <version>" && git push origin v<version>`.
7. Check from a clean machine or folder: `npx skillsym@<version> --version` on Windows, macOS and Linux.
8. Replace `unreleased` with the date in `CHANGELOG.md`.
