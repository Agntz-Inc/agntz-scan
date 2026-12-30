# Agent notes for agntz-scan

Public repository. The client half of agntz's coding-agent scanning (TAGN-240): the Claude Code
marketplace and plugin, and the `agntz-scan` CLI, hook and MCP server. The scan API it calls lives
in the private `agntz2.0` repository (`docs/public-api.md`).

- Never merge a pull request and never push to `main`; the merge is the maintainer's.
- No backend code, detection rules, fixtures from customers, secrets or internal hostnames here.
- `plugin/dist/agntz-scan.mjs` is generated: change `src/`, run `npm run build`, commit both.
  `dist/` (the library, `src/index.ts`, and its types) is generated too but not committed: `npm pack`
  builds it.
- No runtime dependencies. Node 20 is the floor (`engines`); tests run on Node 22.
- Fail closed: a hook that cannot decide denies the read. Do not add a path that lets a read
  through on an error.
- Checks: `npm run typecheck && npm test && npm run check:bundle && node scripts/check-version.mjs`.
- A release is a `v<version>` tag on `main`, staged on npm by `.github/workflows/release.yml` and
  approved by a maintainer on npmjs.com (README, "Releasing"). The `Release PR` workflow keeps
  `release/next` as the next release and tags the version once its pull request is merged;
  never push to that branch, and never publish from a laptop. The places that carry the version
  are listed once, in `scripts/versions.mjs`.
