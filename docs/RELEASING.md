# Releasing RasterRank

The workflows assume a public [SmushyTaco/RasterRank repository](https://github.com/SmushyTaco/RasterRank) with a main branch. If the owner or name changes, update the repository metadata, TypeDoc links, README and the repository check in `scripts/publish.mjs` together.

## GitHub Pages

In **Settings → Pages → Build and deployment**, select **GitHub Actions** as the source. Allow the main branch to deploy to the `github-pages` environment. Push main or run **TypeDoc on GitHub Pages** on main. Pull requests run validation without deploying. The deployment summary links to the published site. The default project URL is <https://smushytaco.github.io/RasterRank/>.

To check locally, run `npm ci`, `npm --prefix docs ci` and `npm run docs`. Open `site/index.html`. The documentation build validates TSDoc, then runs TypeDoc with warnings treated as errors. See [GitHub's Pages workflow guide](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages).

## Package layout

The root manifest is private to prevent an incomplete release from the working tree. The release job publishes six native packages, then the public `@rasterrank/core` package with exact-version optional dependencies.

| System | x64 | Arm64 |
| --- | --- | --- |
| Linux with glibc | `@rasterrank/linux-x64` | `@rasterrank/linux-arm64` |
| macOS | `@rasterrank/darwin-x64` | `@rasterrank/darwin-arm64` |
| Windows | `@rasterrank/win32-x64` | `@rasterrank/win32-arm64` |

Each target builds from the vcpkg revision pinned in `native/vcpkg.json`. Review dependency licenses and inspect the bundled notices before publishing. The CI matrix installs each pair of tarballs in a temporary project and exercises the installed CLI and API.

For local smoke testing after the source build, run `npm run pack:native -- --local`, `npm run pack:core` and `npm run test:package`. npm flattens the scope in archive filenames. For example, `release/rasterrank-core-1.0.0.tgz` contains `@rasterrank/core` and `release/rasterrank-win32-x64-1.0.0.tgz` contains `@rasterrank/win32-x64`. An older unscoped native tarball can have the same filename. Build fresh artifacts from the scoped commit for all six platforms. Packages built against system libraries without the vcpkg notices are marked LOCAL_ONLY and rejected by the publish job.

## Initial npm setup

1. [Create the npm organization](https://docs.npmjs.com/creating-an-organization/) named `rasterrank` on the free public plan or obtain publishing access to it. Confirm that the publishing account can create public packages under `@rasterrank`. Create a protected GitHub environment named `npm`. Restrict deployments to trusted release tags and main for manual validation. Configure approval by a maintainer where available.
2. Run **Publish RasterRank to npm** manually on main. This rebuilds the entire matrix, validates the seven artifacts and runs npm in dry-run mode. Verify that every platform passes before cutting a release.
3. For a first publish where no package settings exist yet, use a short-lived granular npm token with package read and write access to the `@rasterrank` scope, authorized to create the new public packages and publish noninteractively. Grant only the permissions required. Store it as the `NPM_TOKEN` environment secret for the first release only. Keep it out of commits, build logs and pull request workflows.
4. Follow the release procedure below. Once the packages exist, revoke the temporary token and remove the secret. In each npm package's settings configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) for GitHub Actions. Enter owner `SmushyTaco`, repository `RasterRank`, workflow filename `npm.yml` and environment `npm`. Authorize publishing. Configure this close to the next release so the first OIDC publish takes place within npm's activation window.
5. After a successful trusted release, restrict token publication in npm settings. The publish job runs on a GitHub-hosted runner with OIDC and requests provenance.

The earlier unscoped packages are independent. They do not have to be unpublished to release the scoped packages. Never rerun an earlier unscoped release to publish the scoped build.

## Release procedure

1. Review main, the test matrix, generated API docs and package contents. Bump the version in `package.json`, its lockfile and `native/vcpkg.json` together. Commit the reviewed version and wait for successful CI.
2. Create a stable GitHub Release against that exact commit with a matching tag, such as `v1.0.0` for version `1.0.0`. Publishing the release triggers the workflow. Pushing a tag alone does not publish. Prereleases and manual runs only perform a dry run.
3. Approve the protected deployment after reviewing the artifacts. The script verifies versions, package names, dependency links and notices before publishing anything. It publishes the main package last.
4. Verify the registry versions, provenance and a clean `npm install @rasterrank/core` followed by `npx @rasterrank/core doctor`.

If npm accepted some packages before a failure, rerun only failed jobs while the original artifacts are available. Already-published versions are skipped only when their SHA-512 integrity matches. If a rebuilt tarball differs, investigate and release a fresh version across all platforms. Never replace an existing version.
