# Releasing

One description everywhere: `package.json` (`description`, `keywords`) is the source; GitHub's description and topics are synced from it before each release, npm takes it at release, and the Release workflow refuses to publish if GitHub differs.

The same process as every EXTANT APE package:

1. Bump the same `version` in `packages/core`, `packages/react`, `packages/payload` and `packages/studbook`, and the same string in `packages/core/src/version.ts` (`CORE_VERSION`; its test fails if it differs from `package.json`), commit as `Release x.y.z`, tag `vx.y.z`, and push the commit and the tag.
2. The Release workflow has two jobs. The build job checks that the tagged commit is on `main`, then tests, builds and packs all four. The publish job publishes the packed files straight to npm with provenance, through trusted publishing (OIDC, no stored token). No approval step follows, so tag only a release that is ready to be public. Prereleases go to the `alpha` dist-tag once a package has a stable version; before that they are also `latest`.
3. Confirm each package with `npm view <package-name>@x.y.z version`. It should print `x.y.z`.

Every release note opens with a line saying whether it is a security release and what a host must do.

Running the workflow again skips each package whose version is already on npm and publishes the rest, so a rerun can finish a release that stopped partway. If npm can't say whether a version is there, the job fails.

Pushing the `vX.Y.Z` tag publishes, so a session pushes it only after checks and the security review pass. Push the release commit to `main` before the tag. Sessions never run `npm publish` by hand and never handle npm sign-in or tokens.

The owner publishes a new package's first version by hand (`npm publish --access public`), because npm can only trust a workflow for a package that exists. Then the owner sets up trusted publishing once for that package:

```bash
npm trust github <package-name> --repo ExtantApe/OnePedigree --file release.yml --environment npm-publish --allow-publish --yes
```

A new package's trusted publisher is set with this command. It allows direct publishing and names the `npm-publish` environment. A package that is already set up keeps its current trusted publisher until the owner replaces it. npm can't edit a trusted publisher, so replacing one means revoking the old one first, then running this command.

(The desktop app has its own workflow, `desktop.yml`.)
