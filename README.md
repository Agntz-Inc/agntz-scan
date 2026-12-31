# agntz-scan

Scans files with [agntz](https://agntz.io) before a coding agent reads them. A PDF, image, SVG or
archive can carry instructions a person never sees: white text, metadata, a QR code, a comment.
The agent reads them all. This plugin puts a scan in front of every such read, outside the model's
control, and acts on the decision:

| Decision | What Claude Code does |
|---|---|
| `allow` | reads the file; when the scan rebuilt it (PDF, SVG, images), reads the sanitized copy instead |
| `review`, `indeterminate` | asks you before reading |
| `block` | refuses the read and tells you which findings stopped it |
| the scan failed, the API cannot be reached, the scan takes too long | refuses the read and names the scan id for support |

Building your own agent? The same package is a library and a CLI: see
[For your own agent](#for-your-own-agent).

## Install

Claude Code 2.1.348 or later and Node.js 20 or later on `PATH`. The plugin declares that floor in
its manifest (`engines`), which Claude Code reads from 2.1.323; 2.0.15 to 2.1.75 refuse to load the
plugin because of the field, and the versions between install it without checking. Run `npx agntz-scan doctor` to check a machine.

```bash
claude plugin install agntz-scan --marketplace Agntz-Inc/agntz-scan
```

Start Claude Code. The first session shows a code and opens the agntz app: check the code matches and
click **Approve**. That is all. To sign in again later, run `/agntz-scan:login`; to check the setup,
`/agntz-scan:doctor`.

From npm instead (installs into Claude Code, Copilot CLI, Cursor, Grok Build's `grok` and Codex,
whichever is on this machine, then signs in):

```bash
npx agntz-scan init
```

### GitHub Copilot

Copilot CLI, and VS Code agent mode and the Copilot app, which share its hook runtime. Node.js 20
or later on `PATH`.

```bash
copilot plugin marketplace add Agntz-Inc/agntz-scan
copilot plugin install agntz-scan@agntz
```

The plugin is the same one: Copilot reads its Copilot hooks (`com.github.copilot/hooks/hooks.json`)
and Claude Code its own. What differs from Claude Code:

- Files are scanned when Copilot reads them with `view`, the editor's `view` or `grep`, when a
  `bash` command names them (the same check as for Claude Code, below), and when you mention them
  with `@`.
- PowerShell commands, and input typed into a shell Copilot keeps running, are not parsed: any
  PDF, image, archive or outside text file they name is refused, and Copilot is told to read it
  with `view`, which scans first.
- To sign in again, run `npx agntz-scan login`; `npx agntz-scan doctor` checks the setup. At the
  start of a session that is not signed in, the sign-in code goes to Copilot with a request to
  pass it on, since Copilot shows nothing a session hook prints; a read it refuses names the fix.
- A scan shows no status line: Copilot drops a hook's answer when one is printed, so the read
  waits the few seconds of the scan without a message.
- Copilot reads a PDF as raw bytes. A cleaned PDF is rebuilt as page images with an invisible OCR
  layer, whose text does not come through raw bytes; Copilot may report a larger copy as too large
  to read at once.
- `review` and `indeterminate` ask you in an interactive session; in autopilot, `-p` and the cloud
  agent, Copilot cannot ask and refuses the read.
- Copilot cannot stop a submitted prompt, so a refused `@` file replaces what the model receives
  with the refusal instead.

### Cursor and Grok Build

Cursor's desktop agent and Grok Build's terminal agent (`grok`). Node.js 20 or later on `PATH`.

```bash
npx agntz-scan init
```

`init` copies the program to `~/.config/agntz-scan/agntz-scan.mjs` and installs its hooks: for
Cursor into `~/.cursor/hooks.json`, next to your own hooks there; for `grok` as
`~/.grok/hooks/agntz-scan.json`. Run `init` again to update them, and `npx agntz-scan doctor` to
check them. What differs from Claude Code:

- In Cursor, files are scanned when the agent reads them with Read or searches one file with Grep,
  when a shell command names them, and when they are attached to a prompt. A read Cursor makes
  another way is checked once more after it reads the file and before the model gets it, and a file
  that may be read only as its sanitized copy is refused there.
- Cursor cannot ask you to confirm a read, so a file flagged for review is refused when read, and
  put to you when a shell command reads it. `grok` asks.
- The Cursor hooks that gate a read, a command or a prompt are declared with `failClosed: true`:
  without it, Cursor lets the call through when a hook crashes, times out or prints nothing. The
  session hook, which only passes on a sign-in code, is not.
- In `grok`, files are scanned on `read_file`, `grep` and shell commands, and an `@` file, which
  `grok` puts into the prompt without reading it, is checked before the prompt is sent. `grok` runs
  your hooks only in a folder you have trusted, and lists the entries of `~/.cursor/hooks.json` as
  hooks it does not run; that is expected.
- Leave `grok`'s `[features] cursor_hook_entries` off: `~/.grok/hooks/agntz-scan.json` already
  covers `grok`. With it on, `grok` also runs the Cursor hooks, which then check its `@` files too
  and stop a prompt with any `@` name that is not a full path, such as `@docs/a.pdf` or
  `@dataclass`, since they are not told the folder `grok` was started in (type the full path after
  the `@`, or leave the `@` out). A file that may be read only as its
  sanitized copy is no longer served: alone, the Cursor
  hooks refuse it, since `grok` runs Cursor's read hook only after the read; beside `grok`'s own
  hooks, reading the copy needs your approval, which a `grok -p` run cannot give.
- In `grok` and Cursor a shell command is refused when it names, by a relative path, a PDF, image,
  archive, Markdown or text file (tracked project files included) or a glob: their shell keeps the
  folder of an earlier `cd`, which the hook cannot see, so it cannot tell which file that is. Use
  an absolute path, or the read tool, which are scanned.
- Neither shows a pasted image to the hook, so pasted images are not scanned there.
- At the start of a session that is not signed in, the sign-in code goes to the agent with a
  request to pass it on. To sign in again, run `npx agntz-scan login`.

Both also load the Claude Code plugins enabled in `~/.claude/settings.json`, so with the plugin
installed in Claude Code its hooks run there too and scan the same reads. Cursor then refuses a
shell command reading a file flagged for review instead of asking you, since the plugin's hook
cannot ask there and a refusal from either hook wins. Without `init`, the plugin is the only
protection they get, and Cursor does not apply the plugin's `onFailure` setting: it lets a
call through when the hook cannot start (no `node` on `PATH`), is killed or times out. Under Cursor
that hook answers within its own deadline (at most 120 s, against the plugin's 180 s), starts no
new check after it, and exits 2 on any error of its own, so a slow or unreachable API is refused.

### Codex

Codex CLI 0.180.0 or later, and Node.js 20 or later on `PATH`.

```bash
npx agntz-scan init
```

`init` copies the program to `~/.config/agntz-scan/agntz-scan.mjs` and adds its hooks to
`~/.codex/hooks.json` (`$CODEX_HOME/hooks.json`), next to your own hooks there. **Then open Codex
and trust them in `/hooks`**: Codex skips a hook it has not reviewed, so nothing is scanned until
you do. Running `init` again updates the program and leaves our hooks where they are, with the
same definitions: Codex ties trust to a hook's definition and its place in the file. `npx
agntz-scan doctor` asks Codex whether it loads and trusts them. What differs from Claude Code:

- Codex has no file-reading tool: it reads files with shell commands. The files a command names
  when Codex starts it are scanned as in Claude Code, read from the folder the command runs in.
  Images it opens with `view_image` are scanned too, and redirected to their sanitized copy.
- Codex can type into a program it started (`write_stdin`) without running a hook, so what an
  interactive program (a `python3` or `node` prompt, a shell) is told to read afterwards is not
  scanned. Only the command that starts it is.
- A call Codex runs on a remote machine is refused: its files are not on this one.
- A file agntz releases only as a sanitized copy is refused when a shell command reads it, with
  the copy's path to read instead. The copy then passes while the API confirms the release and
  hands out the same bytes (24 hours after the scan by default); after that it is scanned like
  any file.
- Codex cannot ask you to confirm a read: it runs a call it is told to ask about. So a file
  flagged for review is refused.
- The gating hook is declared with `onFailure: "block"`: without it, Codex runs the call when the
  hook crashes or times out. An event the hook cannot read fails it, so the call is blocked too.
- An `@` file in a prompt is not given to the model as content: Codex reads it with a shell
  command, which is scanned. Not scanned: images attached when Codex starts (`--image`) or pasted,
  instruction files Codex loads itself (`AGENTS.md`), files edited with `apply_patch`, and MCP
  tools that read files.
- The Codex app and IDE extension run their own Codex: it must be 0.180.0 or later for
  `onFailure` to hold; `doctor` checks only the `codex` on `PATH`.

The plugin is not used for Codex: Codex asks for a new review of a plugin's hooks after every
update and skips them until then. If the Codex app imports your Claude Code configuration
(external agent import, plugins and hooks), turn that off for agntz-scan: the plugin's hooks are
written in Claude Code's form, which Codex cannot run, so every shell command would be blocked.

## What is scanned, and what is never sent

| File | Scanned |
|---|---|
| PDF, PNG, JPEG, GIF, WebP, SVG | always |
| ZIP, TAR, gzip, bzip2, xz, 7-Zip, RAR | always (7-Zip and RAR cannot be opened, so you are asked) |
| Markdown and plain text | only from outside the project, or untracked by git inside it |
| source code and every other type | never; it is not uploaded |

Files are scanned when Claude reads them with the Read or Grep tool, when you mention them with `@`
or paste them into the prompt, and when a shell command names them: every existing file a command
names is scanned before it runs, unless the command is one that never prints a file (`cp`, `mv`,
`rm`, `ls`, `mkdir`, `echo` and a few others). Commands inside `$(…)`, backticks, `sh -c` and `for`
loops count, and so do file names written in a heredoc script (`python3 - <<EOF`); comments do not. A command whose files cannot be told from the
command line is refused, with a pointer to the Read tool:

- a variable, command substitution or brace expansion among the files a reader (`cat`, `pdftotext`,
  `grep`…) is given;
- a PDF, image, archive or outside text file that an earlier part of the same command downloads
  or copies (`curl -o`, `curl -O`, `curl … >`, `wget`, `cp`), or a reader's file that is missing
  when an earlier part of the command may create it (`unzip … && cat out/notes.md`), since its
  bytes cannot be scanned before the command runs; a file an earlier local command writes
  (`> out.txt`, `tee`, `pdftotext a.pdf a.txt`) is its own output and is allowed;
- file names fed through `xargs`, `parallel`, `find -exec` or `fd -x`;
- commands piped or fed to a shell, built by `eval` or named by a variable;
- a glob or in-scope name after a `cd` into a directory that cannot be worked out, or a glob that
  matches thousands of files.

A file is uploaded once: the decision is cached on this machine by the file's SHA-256, type and name,
and a repeat on the same token replays the earlier scan. Each read of a cached file still makes one
small request, so a revoked token or an unreachable API stops it too, and the decision applied is
the one the API holds. A file released as a sanitized copy also downloads that copy, to check that
the copy on disk is the one released, for as long as the API hands it out (24 hours after the scan
by default). Once the release has expired, at least 24 hours after the scan, the copy on disk is
used while it matches the hash recorded with it, so anything able to write the cache could replace
both. When the scanning engine is updated, files are scanned again by the new one;
while the service runs an older engine again (a rollback), a file is scanned once by it and that
result is kept until the newer engine is back.

What leaves your machine: the bytes of in-scope files, their names and sizes, to `app.agntz.io` and
the storage it signs an upload for. Results are kept 30 days and are visible to you, and to your
organization's admins, in the app under Media Scanner API.

## Failing closed

Every read and prompt hook is declared with `onFailure: "block"`. If `node` is missing from `PATH`,
the hook crashes or a scan does not finish within its time, Claude Code refuses the read (or the
prompt) instead of letting it through. `/agntz-scan:doctor` shows what is wrong.

## For organizations

Force-enable the plugin for everyone through Claude Code managed settings. Its hooks keep running
under `allowManagedHooksOnly`, and a developer cannot turn the plugin off in their own settings:

```json
{
  "extraKnownMarketplaces": {
    "agntz": {
      "source": { "source": "github", "repo": "Agntz-Inc/agntz-scan", "ref": "<release commit, full 40-character SHA>" }
    }
  },
  "enabledPlugins": { "agntz-scan@agntz": true }
}
```

Pin `ref` to the full SHA of a release commit you reviewed (Claude Code 2.1.324 or later reads a SHA
there); the app's Coding agents page (Settings → Integrations) shows the snippet with the current
release filled in. Each developer approves one sign-in on first use.

Installed this way, the plugin runs from a copy in each developer's `~/.claude/plugins`, which a
developer can edit. To make the hooks harder to change, deploy a checkout of this repository at the
release commit to a directory only an administrator can write (parent directories included) and
declare it instead: `"source": { "source": "directory", "path": "<that absolute path>" }`. The
plugin is listed by relative path and needs no packages installed. See Claude Code's
[Make force-enabled plugin hooks harder to edit](https://code.claude.com/docs/en/settings-reference#make-force-enabled-plugin-hooks-harder-to-edit).

For Copilot CLI, install the hooks as a policy hook, which a developer cannot disable
(`disableAllHooks` does not apply to it) and which runs on the host even in a sandboxed session.
Deploy a release of this repository to a directory only an administrator can write, then a
root-owned file that is not group- or world-writable at `/etc/github-copilot/policy.d/agntz-scan.json`
(Windows: `C:\ProgramData\GitHub\Copilot\policy.d\agntz-scan.json`):

```json
{
  "version": 1,
  "hooks": {
    "sessionStart": [{ "type": "command", "exec": "node", "args": ["<release>/plugin/dist/agntz-scan.mjs", "hook", "copilot", "sessionStart"], "timeoutSec": 20 }],
    "preToolUse": [{ "type": "command", "matcher": "view|str_replace_editor|grep|rg|bash|powershell|write_bash|write_powershell", "exec": "node", "args": ["<release>/plugin/dist/agntz-scan.mjs", "hook", "copilot", "preToolUse"], "timeoutSec": 180 }],
    "userPromptTransformed": [{ "type": "command", "exec": "node", "args": ["<release>/plugin/dist/agntz-scan.mjs", "hook", "copilot", "userPromptTransformed"], "timeoutSec": 180 }]
  }
}
```

Keep `timeoutSec` at 180: Copilot lets a call through when a hook times out, and without the field
it waits only 30 s, less than a slow scan.

Alternatively, require the plugin through Copilot's managed settings (`extraKnownMarketplaces` and
`enabledPlugins`, the same keys as Claude Code's); hooks of a required plugin keep running under
`allowManagedHooksOnly`.

For Cursor, deploy the hooks through device management as Cursor's enterprise hooks file, which
runs for every user and project: `/Library/Application Support/Cursor/hooks.json` on macOS,
`/etc/cursor/hooks.json` on Linux, `C:\ProgramData\Cursor\hooks.json` on Windows. Take
[`plugin/cursor/hooks.json`](plugin/cursor/hooks.json) and replace `./dist/agntz-scan.mjs` with the
absolute path of `plugin/dist/agntz-scan.mjs` in a release deployed to a directory only an
administrator can write. Keep `failClosed` and the timeouts. Hooks set in Cursor's team dashboard
cannot set `failClosed`, so they let a read through when the hook fails; use the file. On Teams and
Enterprise plans, a team marketplace can also import this repository and mark `agntz-scan` as
Required; it installs the same hooks from `plugin/cursor/hooks.json`. Turn on **Block until hooks
are ready** in the dashboard, or the first prompt after Cursor starts may run before the hooks load.

For `grok`, put the hooks in `/etc/grok/requirements.toml` or `/etc/grok/managed_config.toml`,
which a developer cannot disable: see Grok Build's hooks guide, "Enforced hooks". Use the entries
of `~/.grok/hooks/agntz-scan.json` as `init` writes it, with two changes: `command` names `node`
by its absolute path in a location only an administrator can write (`init` writes plain `node`,
found on the developer's `PATH`), and the program path names `plugin/dist/agntz-scan.mjs` in a
release deployed to such a location (the copy `init` makes lives in the user's own configuration
folder).

For Codex, declare the hooks in `requirements.toml`, where they are trusted by policy and
`[features].hooks = true` keeps a developer from turning hooks off (see Codex's hooks guide,
"Managed hooks in local Codex"). Name `node` and the program by absolute paths in a folder only
an administrator can write, and this environment's scan API:

```toml
[features]
hooks = true

[hooks]
managed_dir = "/opt/agntz-scan"

[[hooks.PreToolUse]]
matcher = "^(Bash|view_image)$"

[[hooks.PreToolUse.hooks]]
type = "command"
command = "AGNTZ_API_URL=https://app.agntz.io/api/public/v1 /opt/node/bin/node /opt/agntz-scan/plugin/dist/agntz-scan.mjs hook codex PreToolUse"
timeout = 180
onFailure = "block"

[[hooks.SessionStart]]

[[hooks.SessionStart.hooks]]
type = "command"
command = "AGNTZ_API_URL=https://app.agntz.io/api/public/v1 /opt/node/bin/node /opt/agntz-scan/plugin/dist/agntz-scan.mjs hook codex SessionStart"
timeout = 20
```

## For your own agent

```sh
npm install agntz-scan
```

An agent you build reads files from outside: uploads, attachments, downloads. Pass each one through
`scanned()` before the model sees it, and give the model what it returns:

```ts
import { scanned } from 'agntz-scan'

let bytes: Uint8Array
try {
  bytes = await scanned('/tmp/upload/invoice.pdf') // or scanned(buffer, { filename: 'invoice.pdf' })
} catch (error) {
  // Refuse the file. An AgntzScanError's code, scanId, outcome and reasons say why.
  throw error
}
// Give `bytes` to the model, never the file you passed in.
```

`scanned(input, options?)` takes a file path or a `Uint8Array` and resolves with the bytes the scan
released only when its decision is `allow`. The type is `options.contentType`, else the one the
name's extension says (`options.filename`, else the path's name), else the one the first bytes
show; give bytes a `filename` when you have one, since the scan reads the name too.
When the scan rebuilt the file (PDF, SVG, images), that is the cleaned copy, downloaded from the
API: give the model those bytes, not the file you passed in. `scanFile()` takes the same arguments
and also returns the decision, the release and the released file's type and name (a cleaned SVG
comes back as a PNG). Every file given to either is scanned; the coding-agent rules above (source
code and tracked project files are never sent) do not apply. Nothing is cached on disk.
`timeoutMs` (default 5 minutes) bounds the whole call, from reading the file to downloading what
was released. When it runs out, the call rejects at once and asks the API to cancel the scan, best
effort and without waiting for the answer; a scan that finishes anyway is charged like any other.

Everything else rejects with an `AgntzScanError`, one subclass per case:

| Error | When |
|---|---|
| `NotAllowedError` | the decision is `review`, `block` or `indeterminate` (`outcome`, `reasons`), or nothing was released |
| `ScanFailedError` | the scan failed or was canceled; `code` names the cause |
| `ScanTimeoutError` | the call took longer than `timeoutMs`, reading the input included |
| `InputError` | the path cannot be read: missing, a directory, no permission (`code` is Node's, such as `ENOENT`), or not a regular file (a pipe, socket or device: `not_a_file`; pass its bytes instead) |
| `UnreachableApiError` | the API or its storage could not be reached after retries |
| `MissingTokenError`, `UnauthorizedError`, `ForbiddenError` | no token, or a token that is revoked, expired or lacks `scans:read`/`scans:write` |
| `RateLimitedError` | the token is over its per-minute limit |
| `TooLargeError` | the file is over 25 MiB; nothing is sent |
| `UnsupportedTypeError` | neither the name, the first bytes nor `contentType` is a type agntz scans (PDF, PNG, JPEG, GIF, WebP, SVG, archives, text); nothing is sent |
| `ApiRequestError` | any other error answer from the API or its storage (`status`), or an answer that is not valid JSON |

The token is read from `AGNTZ_API_TOKEN` (or `options.token`). Create one with `scans:read` and
`scans:write` in the app under Settings → API tokens and set it the way the project sets its other
API keys (its secret store or environment), never in code. `AGNTZ_API_URL` (or `options.apiUrl`)
points it at another environment.

From any other language, use the CLI: with `AGNTZ_API_TOKEN` set it needs no sign-in, prints the
decision as JSON, writes the released bytes to `--out` and exits 0 only when the file is allowed.

```bash
AGNTZ_API_TOKEN=… npx agntz-scan scan invoice.pdf --out invoice.scanned.pdf
```

Or call the REST API directly: <https://app.agntz.io/api/public/v1/docs>.

To set it up with a coding agent, give it this:

> Install `agntz-scan`. Wherever the agent receives a file from outside (uploads, attachments,
> downloads), pass it through `scanned()` before the model sees it, and give the model what it
> returns; refuse the file when it throws. Read the token from `AGNTZ_API_TOKEN`, like this
> project's other API keys.

## The token

The sign-in mints a token with `scans:read` and `scans:write` only, named after the tool and the
machine, valid 90 days. It is stored in the macOS Keychain, in the Secret Service on Linux
(`secret-tool`), and otherwise in `~/.config/agntz-scan/credentials.json` readable only by you.
Revoke it in the app under Settings → Integrations → Coding agents, which lists each connected
machine.

## Commands

```text
agntz-scan init             install the Claude Code plugin and sign in
agntz-scan login            sign in by approving a code in the browser
agntz-scan logout           forget this machine's token
agntz-scan doctor           check the setup
agntz-scan scan <file> [--out <path>]
                            scan one file, print the decision, write the released bytes to
                            <path>; exits 0 only when the file is allowed
agntz-scan hook claude      the Claude Code hook (reads the event on stdin)
agntz-scan mcp              MCP server on stdio: scan_file, get_scan
```

`AGNTZ_API_URL` points everything at another environment, for example
`https://dev.agntz.io/api/public/v1`. Tokens are kept per API host. With `AGNTZ_API_TOKEN` set,
`scan` uses that token instead of the sign-in and follows the library's rules: every file is
scanned and nothing is cached.

## Known limits

- The shell check is a net under the Read hook, not a shell. It does not see files a program finds
  by itself (a script with the names inside it, `rg pattern ~/Downloads` over a directory, a
  variable passed to a program that is not a known reader, a name built in code such as
  `glob.glob('*.pdf')` or `os.path.join(…)`), and it does not model every shell form (arithmetic
  `(( … << … ))`, every glob pattern). Grep over a whole directory is not checked. Loops and
  functions are read once, in order: a substitution in a loop body is checked with the directory
  the loop starts in, even when a later `cd` in the body changes it. Code given to `fish -c`,
  `pwsh -c` or `npm exec -c` is searched for the file names written in it, not parsed as a shell
  (a glob or a `cd` inside it is not followed). After a copy of a tree, a glob or a directory,
  reading anything under its destination in the same command is refused, also files the copy
  does not touch. The words of a command are read without their quotes, so a quoted glob given
  to a program (`node x.js '*.txt'`) is expanded as if the shell had. The Read tool, `@` mentions
  and pasted files are always checked.
- Content piped from the network straight into a reader (`curl -sL URL | pdftotext - -`) never
  becomes a file and is not scanned.
- Some ordinary commands are refused: a reader given files through a command substitution
  (`wc -l $(git ls-files)`), `xargs` running anything that may print a file, or `fish`/`pwsh` code
  that is a single variable (`pwsh -Command '$PSVersionTable'`).
- Files named in code or in a heredoc fed to a program the hook does not know as a data tool are
  scanned even when the code only writes them (`open('out.pdf', 'wb')`, the target of a copy).
- Windows is not tested yet.
- Claude Code checks permission rules against the sanitized copy's path, not the original's: a deny
  rule written for one file does not stop Claude reading that file's sanitized copy.
- A file replaced on disk between the scan and the read is read as replaced.
- Node's `fetch` does not use `HTTPS_PROXY`. Behind a proxy, start Claude Code with
  `NODE_USE_ENV_PROXY=1` (Node 22.21 or 24.5 and later).
- Copilot lets a tool call through when it times a hook out, even a policy hook. The hook answers
  within its own deadline (at most 120 s, against Copilot's 180 s) and starts no new check after
  it, so a slow or unreachable API is refused; only a hook process that freezes is not.
- Copilot does not list pasted files or images to a prompt hook, so they are not scanned; files
  mentioned with `@` and files Copilot reads are. Copilot's cloud agent runs in GitHub's sandbox,
  whose firewall does not reach agntz by default, and is not supported. Copilot CLI older than
  1.0.129 is not supported: `doctor` says so and `init` skips it.
- Under Copilot, give the MCP tool `scan_file` an absolute path: its server may start in the plugin's
  directory, where a relative path does not point into the project.
- Cursor's cloud agents do not run the hooks `init` installs nor the enterprise hooks file: they
  run only a repository's `.cursor/hooks.json` and hooks set in Cursor's dashboard, and none in
  their first, read-only turns. Tab completions are not gated. Cursor and `grok` were tested at
  Cursor 3.36.19 and `grok` 2.0.31.
- Codex skips hooks nobody has trusted in `/hooks`, so after `init` nothing is scanned there until
  you trust them; hooks deployed in `requirements.toml` need no review. Codex was tested at 0.180.0.
- Agents other than Claude Code, Copilot, Cursor, `grok` and Codex are not supported yet.

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build     # rebuilds plugin/dist/agntz-scan.mjs, which is committed: the plugin runs it as is
                  # and dist/ (the library and its types), which is not: npm pack builds it
npm run check:bundle
node scripts/check-version.mjs
```

### Releasing

A release is a tag on `main`; GitHub Actions stages it on npm and a maintainer approves it there.
Two people act: whoever merges the release pull request, and a maintainer who approves on npm.

1. After each merge to `main`, the `Release PR` workflow keeps the branch `release/next` one
   commit ahead of `main`: "Release x.y.z", with the version set in every place that carries it
   (`node scripts/bump-version.mjs`), the bundle rebuilt, and a message listing the pull requests
   merged since the last release. Do not push to `release/next` yourself: the workflow replaces it.
2. When you want to release, open the pull request from `release/next` (the run's summary links
   it; GitHub fills in the title and description from the commit) and label it `infra`. The
   organization does not let workflows open pull requests, so this is a person's click. Once it is
   open, the workflow keeps its title and description current; after it updates the branch, CI on
   the pull request may wait for approval in the merge box (`Release` runs every check again
   anyway). The next version is a patch; add the label `release:minor` or `release:major` for a
   larger step and the branch is redone.
3. Merge it. The workflow tags the commit on `main` that set the version `v<x.y.z>` and starts
   the `Release` workflow on that tag. It works from `main`'s state rather than from the merge
   event, so if its run was dropped or failed, re-running `Release PR` (Actions → Release PR →
   Run workflow) tags the version and starts a `Release` that never ran. A `Release` run that
   failed is re-run itself. Only the version `main` carries is released this way: if two version
   changes land before the workflow runs, a maintainer pushes the earlier tag by hand.
4. The `Release` workflow checks that the tag is on `main` and matches every version above, runs
   the checks and packs the tarball in a job with no npm credential, then stages that tarball with
   `npm stage publish` in a job that runs no package code. Trusted publishing authenticates it (no
   npm token is stored here) and npm attaches provenance. A version with a prerelease suffix
   (`v0.3.0-rc.1`) is staged under the `next` dist-tag; a stable version lower than the highest one
   already published (a backport) is refused, since it would need an explicit dist-tag.
5. A maintainer with write access to the package on npm (the `agntz-inc` org's `developers` team)
   opens **Staged Packages** on npmjs.com and checks:
   - the version and the dist-tag (`latest`, or `next` for a prerelease);
   - the file list and the SHASUM printed by the workflow's "Pack" step;
   - the publisher: GitHub Actions, this repository, the tag's ref; and that the commit the
     package was built from is a commit of `main` itself, not of a branch merged into it. Take
     that commit from the `Release` run's page header on GitHub (not from its log: the tagged
     commit's own `release.yml` wrote that), check the tag still points at it, and check it is on
     `main`'s first-parent line: `git fetch origin --tags && git rev-list --first-parent
     origin/main | grep -qx <commit>`. A workflow on any branch can create a release tag, so this
     check is the one that keeps other code from being published.

   Then they approve with 2FA. Nothing is installable before that. After a stable release, move
   `next` by hand if a prerelease left it behind (`npm dist-tag add agntz-scan@<x.y.z> next`).

Any pull request that changes the version releases it when merged: the workflow tags a version on
`main` that has no tag yet. That is how to choose a version yourself, a prerelease
(`0.3.0-rc.1`) included: `node scripts/bump-version.mjs <version>`, `npm run build`, then merge
with a merge commit or a squash (a rebase merge could put the version on a commit before the
rebuilt bundle, which `Release` then refuses). While `main` carries a prerelease, the workflow
leaves `release/next` alone until a plain version is set the same way.

#### One-time setup

The workflow's checks run inside the workflow, so they hold only together with these settings:

- GitHub, repository settings:
  - a tag ruleset on `v*` ("Protect release tags") that restricts updating and deleting those
    tags to maintainers. Creating one is open to anyone with write access, so the `Release PR`
    workflow can tag a merged release: GitHub does not accept the GitHub Actions app as a bypass
    actor here (HTTP 422). Anyone with write access can therefore stage a release, by pushing a
    tag or by changing the version on `main`. Staging publishes nothing; the approval on npm, with
    its check that the commit is on `main`, is what gates a release, and a published tag cannot be
    moved or deleted except by a maintainer;
  - the labels `release:minor` and `release:major`;
  - the `npm` environment, with deployment limited to tags matching `v*`.
- npm, package settings → Trusted publishing: GitHub Actions with organization `Agntz-Inc`,
  repository `agntz-scan`, workflow `release.yml`, environment `npm`, and `npm stage publish` as
  its only allowed action. npm drops a trusted publisher that has not published within 2 days, so
  add it just before tagging the first release.
- npm, package settings → Publishing access, once a release has gone through this workflow:
  **Require two-factor authentication and disallow tokens**. Trusted publishing keeps working.

## License

Apache-2.0
