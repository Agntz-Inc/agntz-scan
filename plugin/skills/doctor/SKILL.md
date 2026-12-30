---
name: doctor
description: Check the agntz scan setup on this machine (Node, sign-in, token, Claude Code and Copilot CLI versions).
disable-model-invocation: true
---

Run this command and show the user its output, explaining any FAIL line and how to fix it:

```bash
B="${CLAUDE_PLUGIN_ROOT:-$PLUGIN_ROOT}/dist/agntz-scan.mjs"; if [ -f "$B" ]; then node "$B" doctor; else echo "agntz-scan: the plugin is incomplete (no $B). Reinstall the plugin."; fi
```
