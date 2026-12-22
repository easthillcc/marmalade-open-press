# Releasing

Marmalade Open Press, made by [Marmalade](https://marmalade.family).

For the maintainers. One version, one tag, one release; the workflows do the rest.

## One-time setup

Only the owner of the npm package can do these.

1. On npmjs.com, open the package `marmalade-open-press`, then Settings, then Trusted Publisher. Choose GitHub Actions, organisation `easthillcc`, repository `marmalade-open-press`, workflow file name `release.yml`. Enter the file name only, with the extension. The fields are case-sensitive and npm does not check them when you save, so a mistake shows only at the first publish.
2. The configuration expires if no publish succeeds within two days of creating it. Make it shortly before the first release.
3. Optional: in the repository settings, add a ruleset on `main` that requires the `test` checks to pass before a merge. If you do, leave the experimental Windows check out of the required list.

## Each release

1. Change the version in every file that names it. `test/release.test.js` checks that they agree: `package.json`, `package-lock.json` (twice: the top and `packages[""]`), `server.json` (twice: the top and `packages[0]`), `CITATION.cff`, and the first heading of `CHANGELOG.md`. `src/version.js` and the MCP server read it from `package.json`.
2. Add the entry to `CHANGELOG.md`, in plain English. Say so if the output changed.
3. If the output changed, rebuild the examples with `npm run example` and `npm run example:x1a`, and commit the PDFs.
4. Run `npm test`. Merge to `main`.
5. Create the tag `v` plus the version, for example `v1.1.1`, on the merged commit, and publish a GitHub release from it. Do not mark it as a pre-release: a pre-release does nothing, because the `release` workflow skips it.

## What the workflows then do

1. `release` checks that the tag is `v` plus the version in `package.json`, and stops with a message if not.
2. It runs the `test` workflow, without its macOS row: GitHub does not always find a macOS machine, and a release must not wait for one. Look at that row on `main` before you release.
3. It publishes the package to npm with provenance, through trusted publishing. No token is stored.
4. It publishes `server.json` to the MCP Registry, through `mcp-registry`.

## If something fails

- Fix the cause and run the `release` workflow again from the same tag. A step that already finished is not repeated: if the version is on npm, the npm step is skipped.
- `mcp-registry` can also be run alone, from the Actions tab, to publish `server.json` again.

## Fallback: publish from a laptop

1. Log in to npm, then run `npm ci` and `npm publish --access public` in a clean checkout of the tag (the `prepack` step needs TypeScript, which `npm ci` installs). The package then has no provenance.
2. Publish the GitHub release. The `release` workflow sees the version on npm, skips the npm step, and publishes to the MCP Registry.
