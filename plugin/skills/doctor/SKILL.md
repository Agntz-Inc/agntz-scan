---
name: doctor
description: Check the agntz scan setup on this machine (Node, sign-in, token, Claude Code version).
disable-model-invocation: true
---

Run this command and show the user its output, explaining any FAIL line and how to fix it:

```bash
node "${CLAUDE_PLUGIN_ROOT}/dist/agntz-scan.mjs" doctor
```
