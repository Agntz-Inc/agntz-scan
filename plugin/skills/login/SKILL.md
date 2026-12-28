---
name: login
description: Sign this machine in to agntz so files are scanned before Claude reads them. Use when agntz-scan says the machine is not signed in or its token was revoked or expired.
disable-model-invocation: true
---

Run this command and show the user its output. It prints a code and a link, opens the browser, and
waits until the user approves the code in the agntz app (up to 10 minutes):

```bash
node "${CLAUDE_PLUGIN_ROOT}/dist/agntz-scan.mjs" login
```

Tell the user to check that the code in the browser matches the one printed, then click Approve.
When the command reports "Connected as …", files can be read again.
