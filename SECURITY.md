# Security

Report a vulnerability in this plugin or the agntz service to security@agntz.io, or privately
through GitHub's "Report a vulnerability" on this repository. Please do not open a public issue.

What runs on your machine is `plugin/dist/agntz-scan.mjs`, built from `src/` by
`scripts/build.mjs`; CI fails when the committed bundle differs from a fresh build. It has no
runtime dependencies.
