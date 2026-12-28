#!/usr/bin/env node
// agntz-scan: built from src/ by scripts/build.mjs. Do not edit.

// src/cli.ts
import { spawnSync as spawnSync3 } from "node:child_process";
import { resolve as resolve4 } from "node:path";

// src/api.ts
import { setTimeout as sleep } from "node:timers/promises";

// src/config.ts
import { homedir } from "node:os";
import { join } from "node:path";
var VERSION = "0.1.0";
var PROD_API = "https://app.agntz.io/api/public/v1";
var MARKETPLACE = "Agntz-Inc/agntz-scan";
var SUPPORT = "support@agntz.io";
function apiBase() {
  return (process.env.AGNTZ_API_URL || PROD_API).replace(/\/+$/, "");
}
function account(base = apiBase()) {
  return new URL(base).host;
}
function windowsDir(variable) {
  return process.platform === "win32" ? process.env[variable] : void 0;
}
function configDir() {
  if (process.env.AGNTZ_SCAN_HOME) return join(process.env.AGNTZ_SCAN_HOME, "config");
  const base = windowsDir("APPDATA") ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(base, "agntz-scan");
}
function cacheDir() {
  if (process.env.AGNTZ_SCAN_HOME) return join(process.env.AGNTZ_SCAN_HOME, "cache");
  const base = windowsDir("LOCALAPPDATA") ?? process.env.XDG_CACHE_HOME ?? (process.platform === "darwin" ? join(homedir(), "Library", "Caches") : join(homedir(), ".cache"));
  return join(base, "agntz-scan");
}
function scanDeadlineMs() {
  const seconds = Number(process.env.AGNTZ_SCAN_TIMEOUT_SECONDS);
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : 150) * 1e3;
}

// src/api.ts
var ApiError = class extends Error {
  status;
  code;
  requestId;
  constructor(status, code, message, requestId) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
};
var UnreachableError = class extends Error {
};
var TERMINAL = { succeeded: true, failed: true, canceled: true, expired: true };
async function call(method, path, options = {}) {
  const headers = { "User-Agent": `agntz-scan/${VERSION}`, ...options.headers };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body;
  if (options.json !== void 0) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.json);
  } else if (options.body) {
    body = options.body;
  }
  const attempts = options.attempts ?? 3;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let response;
    try {
      response = await fetch(apiBase() + path, {
        method,
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(2e4)
      });
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await sleep(500 * 2 ** (attempt - 1));
      continue;
    }
    if ((response.status === 429 || response.status >= 500) && attempt < attempts) {
      const retryAfter = Number(response.headers.get("retry-after"));
      await response.body?.cancel();
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 10) * 1e3 : 500 * 2 ** (attempt - 1));
      continue;
    }
    if (response.status >= 400) throw await apiError(response);
    return response;
  }
  throw new UnreachableError(`${apiBase()} could not be reached: ${describe(lastError)}`);
}
async function apiError(response) {
  const requestId = response.headers.get("x-request-id") ?? void 0;
  try {
    const { error } = await response.json();
    return new ApiError(response.status, error?.code ?? "http_error", error?.message ?? response.statusText, error?.request_id ?? requestId);
  } catch {
    return new ApiError(response.status, "http_error", `HTTP ${response.status}`, requestId);
  }
}
function describe(error) {
  if (error instanceof Error) {
    return error.cause instanceof Error ? `${error.message} (${error.cause.message})` : error.message;
  }
  return String(error);
}
async function json(method, path, options = {}) {
  return await (await call(method, path, options)).json();
}
async function upload(form, data, filename, contentType) {
  const body = new FormData();
  for (const [name, value] of Object.entries(form.fields)) body.append(name, value);
  body.append("file", new Blob([data], { type: contentType }), filename);
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(form.url, { method: "POST", body, signal: AbortSignal.timeout(6e4) });
      if (response.ok) return;
      lastError = new Error(`upload answered HTTP ${response.status}`);
      if (response.status < 500) break;
    } catch (error) {
      lastError = error;
    }
    await sleep(500 * 2 ** (attempt - 1));
  }
  throw new UnreachableError(`the file could not be uploaded: ${describe(lastError)}`);
}
async function downloadReleased(token2, scanId) {
  const response = await call("GET", `/scans/${encodeURIComponent(scanId)}/download`, { token: token2 });
  const location = response.headers.get("location");
  await response.body?.cancel();
  if (response.status !== 302 || !location) throw new ApiError(response.status, "unexpected_response", "download did not redirect");
  const file = await fetch(new URL(location, apiBase()), { signal: AbortSignal.timeout(6e4) });
  if (!file.ok) throw new UnreachableError(`the released file could not be downloaded: HTTP ${file.status}`);
  return new Uint8Array(await file.arrayBuffer());
}

// src/auth.ts
import { spawn } from "node:child_process";
import { mkdirSync as mkdirSync2, readFileSync as readFileSync2, rmSync, writeFileSync as writeFileSync2 } from "node:fs";
import { hostname } from "node:os";
import { join as join3 } from "node:path";
import { setTimeout as sleep2 } from "node:timers/promises";

// src/credentials.ts
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join as join2 } from "node:path";
var SERVICE = "agntz-scan";
function run(command, args, input) {
  return spawnSync(command, args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 1e4 });
}
function store() {
  const forced = process.env.AGNTZ_SCAN_CREDENTIAL_STORE;
  if (forced === "file" || forced === "keychain" || forced === "secret-service") return forced;
  if (process.platform === "darwin") return "keychain";
  if (process.platform === "linux" && process.env.DBUS_SESSION_BUS_ADDRESS && run("secret-tool", ["--version"]).status === 0) {
    return "secret-service";
  }
  return "file";
}
var filePath = () => join2(configDir(), "credentials.json");
function readFile() {
  try {
    return JSON.parse(readFileSync(filePath(), "utf8"));
  } catch {
    return {};
  }
}
function writeFile(all) {
  mkdirSync(configDir(), { recursive: true, mode: 448 });
  const temp = `${filePath()}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(all, null, 2), { mode: 384 });
  chmodSync(temp, 384);
  renameSync(temp, filePath());
}
function parse(secret) {
  if (!secret) return null;
  try {
    return JSON.parse(Buffer.from(secret.trim(), "base64").toString("utf8"));
  } catch {
    return null;
  }
}
function load(host = account()) {
  switch (store()) {
    case "keychain": {
      const result = run("security", ["find-generic-password", "-s", SERVICE, "-a", host, "-w"]);
      return result.status === 0 ? parse(result.stdout) : null;
    }
    case "secret-service": {
      const result = run("secret-tool", ["lookup", "service", SERVICE, "account", host]);
      return result.status === 0 ? parse(result.stdout) : null;
    }
    case "file":
      return readFile()[host] ?? null;
  }
}
function save(credential, host = account()) {
  const secret = Buffer.from(JSON.stringify(credential)).toString("base64");
  switch (store()) {
    case "keychain": {
      const result = run("security", ["-i"], `add-generic-password -U -s ${SERVICE} -a ${host} -l "agntz scan token (${host})" -w ${secret}
`);
      if (result.status !== 0) throw new Error(`the token could not be saved in the Keychain: ${result.stderr.trim()}`);
      return;
    }
    case "secret-service": {
      const result = run("secret-tool", ["store", `--label=agntz scan token (${host})`, "service", SERVICE, "account", host], secret);
      if (result.status !== 0) throw new Error(`the token could not be saved with secret-tool: ${result.stderr.trim()}`);
      return;
    }
    case "file":
      writeFile({ ...readFile(), [host]: credential });
  }
}
function remove(host = account()) {
  switch (store()) {
    case "keychain":
      run("security", ["delete-generic-password", "-s", SERVICE, "-a", host]);
      return;
    case "secret-service":
      run("secret-tool", ["clear", "service", SERVICE, "account", host]);
      return;
    case "file": {
      const all = readFile();
      delete all[host];
      writeFile(all);
    }
  }
}

// src/auth.ts
var runtime = { script: void 0 };
var pendingPath = (host = account()) => join3(configDir(), `pending-${host.replace(/[^A-Za-z0-9.-]/g, "_")}.json`);
function pending() {
  try {
    const value = JSON.parse(readFileSync2(pendingPath(), "utf8"));
    return value.expires_at > Date.now() ? value : null;
  } catch {
    return null;
  }
}
function clearPending() {
  rmSync(pendingPath(), { force: true });
}
function writePending(value) {
  mkdirSync2(configDir(), { recursive: true, mode: 448 });
  writeFileSync2(pendingPath(), JSON.stringify(value), { mode: 384 });
}
async function start(client) {
  const started = await json("POST", "/cli-auth", { json: { client, device: hostname() } });
  const { expires_in, ...rest } = started;
  const value = { ...rest, expires_at: Date.now() + expires_in * 1e3 };
  writePending(value);
  return value;
}
function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function openBrowser(url) {
  if (process.env.AGNTZ_SCAN_NO_BROWSER) return;
  const [command, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", '""', url.replace(/&/g, "^&")]] : ["xdg-open", [url]];
  try {
    spawn(command, args, { detached: true, stdio: "ignore" }).on("error", () => {
    }).unref();
  } catch {
  }
}
async function waitForApproval(value) {
  let interval = value.interval;
  while (Date.now() < value.expires_at) {
    await sleep2(interval * 1e3);
    try {
      const response = await call("POST", "/cli-auth/token", { json: { device_code: value.device_code }, attempts: 1 });
      const token2 = await response.json();
      const credential = {
        token: token2.access_token,
        token_id: token2.token_id,
        token_name: token2.token_name,
        account_email: token2.account_email,
        expires_at: token2.expires_at
      };
      save(credential);
      clearPending();
      return credential;
    } catch (error) {
      if (!(error instanceof ApiError)) continue;
      if (error.code === "authorization_pending") continue;
      if (error.code === "slow_down") {
        interval += 5;
        continue;
      }
      clearPending();
      throw error;
    }
  }
  clearPending();
  throw new ApiError(400, "expired_token", "the code expired before it was approved");
}
async function ensureSignInStarted(client) {
  let value = pending();
  if (value && alive(value.poller_pid)) return value;
  if (!value) {
    value = await start(client);
    openBrowser(value.verification_uri_complete);
  }
  if (runtime.script) {
    const poller = spawn(process.execPath, [runtime.script, "login", "--resume"], { detached: true, stdio: "ignore", env: process.env });
    poller.unref();
    value = { ...value, poller_pid: poller.pid };
    writePending(value);
  }
  return value;
}

// src/hooks/claude.ts
import { readdirSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { basename as basename3, dirname as dirname2, isAbsolute as isAbsolute2, join as join5, relative as relative2, resolve as resolve2 } from "node:path";

// src/gate.ts
import { basename as basename2 } from "node:path";

// src/scan.ts
import { createHash } from "node:crypto";
import { existsSync, mkdirSync as mkdirSync3, readFileSync as readFileSync3, renameSync as renameSync2, writeFileSync as writeFileSync3 } from "node:fs";
import { basename, join as join4 } from "node:path";
import { setTimeout as sleep3 } from "node:timers/promises";

// src/scope.ts
import { spawnSync as spawnSync2 } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { dirname, extname, relative, isAbsolute, resolve } from "node:path";
var MEDIA = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  // An archive declares no type: the engine opens it by its bytes.
  ".zip": "application/octet-stream",
  ".tar": "application/octet-stream",
  ".gz": "application/octet-stream",
  ".tgz": "application/octet-stream",
  ".bz2": "application/octet-stream",
  ".xz": "application/octet-stream"
};
var TEXT = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain"
};
var MAX_BYTES = 25 * 1024 * 1024;
function real(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
function inside(path, root2) {
  const rel = relative(real(root2), real(path));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}
function tracked(path) {
  const result = spawnSync2("git", ["-C", dirname(path), "ls-files", "--error-unmatch", "--", path], {
    stdio: "ignore",
    timeout: 5e3
  });
  return result.status === 0;
}
function scanType(path, projectDir2) {
  let stats;
  try {
    stats = statSync(path);
  } catch {
    return null;
  }
  if (!stats.isFile()) return null;
  const extension = extname(path).toLowerCase();
  const media = MEDIA[extension];
  if (media) return media;
  const text = TEXT[extension];
  if (text && (!inside(path, projectDir2) || !tracked(path))) return text;
  return null;
}

// src/scan.ts
var ScanFailed = class extends Error {
  scanId;
  code;
  constructor(scanId, code) {
    super(`scan ${scanId} ended ${code}`);
    this.scanId = scanId;
    this.code = code;
  }
};
var ScanTimeout = class extends Error {
  scanId;
  constructor(scanId) {
    super(`scan ${scanId} did not finish in time`);
    this.scanId = scanId;
  }
};
var TooLarge = class extends Error {
};
var RETENTION_MS = 30 * 24 * 3600 * 1e3;
var root = () => join4(cacheDir(), account());
var entryPath = (sha) => join4(root(), "scans", `${sha}.json`);
var enginePath = () => join4(root(), "engine.json");
function writeJson(path, value) {
  mkdirSync3(join4(path, ".."), { recursive: true, mode: 448 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync3(temp, JSON.stringify(value), { mode: 384 });
  renameSync2(temp, path);
}
function readJson(path) {
  try {
    return JSON.parse(readFileSync3(path, "utf8"));
  } catch {
    return null;
  }
}
function cached(sha) {
  const entry = readJson(entryPath(sha));
  if (!entry || Date.now() - entry.cached_at > RETENTION_MS) return null;
  const engine = readJson(enginePath());
  if (engine && entry.engine_version !== engine.engine_version) return null;
  return entry;
}
function sanitizedPath(sha, name) {
  return join4(root(), "released", sha, name);
}
async function fetchSanitized(token2, sha, scan2, release) {
  const name = basename(release?.artifact?.filename || scan2.filename || `${sha}.bin`);
  const path = sanitizedPath(sha, name);
  if (existsSync(path)) return path;
  const data = await downloadReleased(token2, scan2.id);
  mkdirSync3(join4(path, ".."), { recursive: true, mode: 448 });
  writeFileSync3(path, data, { mode: 384 });
  return path;
}
async function submit(token2, path, contentType, data, sha, key) {
  const scan2 = await json("POST", "/scans/presign", {
    token: token2,
    headers: { "Idempotency-Key": key },
    json: { filename: basename(path), content_type: contentType, size_bytes: data.byteLength, sha256: sha }
  });
  if (scan2.status === "awaiting_upload" && scan2.upload) await upload(scan2.upload, data, basename(path), contentType);
  return scan2;
}
async function finish(token2, scan2, deadline) {
  let current = scan2;
  let delay = 500;
  while (!TERMINAL[current.status]) {
    if (Date.now() + delay > deadline) throw new ScanTimeout(current.id);
    await sleep3(delay);
    delay = Math.min(delay * 1.5, 2e3);
    current = await json("GET", `/scans/${encodeURIComponent(current.id)}`, { token: token2 });
  }
  return current;
}
async function scanFile(token2, path, contentType) {
  const data = readFileSync3(path);
  if (data.byteLength > MAX_BYTES) throw new TooLarge(`${basename(path)} is over the 25 MiB the scanner accepts`);
  const sha = createHash("sha256").update(data).digest("hex");
  const hit = cached(sha);
  if (hit && hit.decision.recommended_artifact !== "sanitized") {
    return { scanId: hit.scan_id, decision: hit.decision, release: hit.release, sanitizedPath: null, cached: true };
  }
  if (hit && hit.sanitized_name && existsSync(sanitizedPath(sha, hit.sanitized_name))) {
    return { scanId: hit.scan_id, decision: hit.decision, release: hit.release, sanitizedPath: sanitizedPath(sha, hit.sanitized_name), cached: true };
  }
  const deadline = Date.now() + scanDeadlineMs();
  let key = `agntz-scan-${sha}`;
  let scan2;
  let sanitized = null;
  for (let attempt = 1; ; attempt++) {
    scan2 = await submit(token2, path, contentType, data, sha, key);
    if (attempt === 1 && (scan2.status === "expired" || scan2.status === "failed" || scan2.status === "canceled")) {
      key = `agntz-scan-${sha}-${Date.now()}`;
      continue;
    }
    scan2 = await finish(token2, scan2, deadline);
    if (scan2.status !== "succeeded" || !scan2.decision) {
      throw new ScanFailed(scan2.id, scan2.error?.code ?? (scan2.status === "succeeded" ? "no_decision" : scan2.status));
    }
    if (scan2.decision.outcome !== "allow" || scan2.decision.recommended_artifact !== "sanitized") break;
    try {
      sanitized = await fetchSanitized(token2, sha, scan2, scan2.release ?? null);
      break;
    } catch (error) {
      if (!(error instanceof ApiError && error.code === "file_expired" && attempt === 1)) throw error;
      key = `agntz-scan-${sha}-${Date.now()}`;
    }
  }
  const decision = scan2.decision;
  const release = scan2.release ?? null;
  let engineVersion = null;
  try {
    const result = await json("GET", `/scans/${encodeURIComponent(scan2.id)}/result`, { token: token2 });
    engineVersion = result.versions?.engine_version ?? null;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) throw error;
  }
  if (engineVersion) writeJson(enginePath(), { engine_version: engineVersion });
  writeJson(entryPath(sha), {
    scan_id: scan2.id,
    decision,
    release,
    engine_version: engineVersion,
    cached_at: Date.now(),
    sanitized_name: sanitized ? basename(sanitized) : null
  });
  return { scanId: scan2.id, decision, release, sanitizedPath: sanitized, cached: false };
}

// src/gate.ts
var UNAUTHORIZED = { unauthorized: true, token_reissue_required: true };
function failure(name, cause, scanId, requestId) {
  const ids = [scanId && `scan ${scanId}`, requestId && `request ${requestId}`].filter(Boolean).join(", ");
  return {
    kind: "deny",
    reason: `agntz could not scan ${name} (${cause}${ids ? `; ${ids}` : ""}), so it may not be read. Tell the user; support can help at ${SUPPORT}${ids ? " with the ids above" : ""}.`
  };
}
async function signIn(client, why) {
  try {
    const pending2 = await ensureSignInStarted(client);
    return {
      kind: "sign-in",
      pending: pending2,
      reason: `${why} Approve code ${pending2.user_code} at ${pending2.verification_uri_complete} (opened in the browser), then try again.`
    };
  } catch (error) {
    return { kind: "sign-in", pending: null, reason: `${why} Starting the sign-in failed: ${describe(error)}. Run: agntz-scan login` };
  }
}
async function gateFile(path, projectDir2, client) {
  const contentType = scanType(path, projectDir2);
  if (!contentType) return null;
  const name = basename2(path);
  const credential = load();
  if (!credential || credential.expires_at && Date.parse(credential.expires_at) <= Date.now()) {
    return signIn(client, `agntz scans ${name} before Claude reads it, and this machine is not signed in to agntz.`);
  }
  try {
    const verdict = await scanFile(credential.token, path, contentType);
    const { outcome, reasons } = verdict.decision;
    const why = reasons.length ? reasons.join(", ") : "no reasons given";
    switch (outcome) {
      case "allow":
        if (verdict.sanitizedPath) {
          const removed = verdict.release?.message ? ` ${verdict.release.message}` : "";
          return {
            kind: "sanitized",
            path: verdict.sanitizedPath,
            note: `agntz scan ${verdict.scanId}: ${name} is read from its sanitized copy ${verdict.sanitizedPath}.${removed}`
          };
        }
        return { kind: "pass" };
      case "review":
        return { kind: "ask", reason: `agntz flagged ${name} for review (scan ${verdict.scanId}: ${why}). Allow the read only if you trust this file.` };
      case "indeterminate":
        return { kind: "ask", reason: `agntz could not fully check ${name} (scan ${verdict.scanId}: ${why}). Allow the read only if you trust this file.` };
      case "block":
        return {
          kind: "deny",
          reason: `Blocked by agntz (scan ${verdict.scanId}): ${name} carries ${why}. Do not read it another way; tell the user.`
        };
    }
    return failure(name, `unknown decision ${String(outcome)}`, verdict.scanId);
  } catch (error) {
    if (error instanceof ApiError && UNAUTHORIZED[error.code]) {
      remove();
      return signIn(client, `agntz no longer accepts this machine's token (revoked, expired or its owner left the organization).`);
    }
    if (error instanceof ApiError) return failure(name, `${error.code}: ${error.message}`, void 0, error.requestId);
    if (error instanceof ScanFailed && error.code === "not_funded") {
      return failure(name, "the organization's media-file allowance or balance does not cover another scan", error.scanId);
    }
    if (error instanceof ScanFailed) return failure(name, `the scan ${error.code === "canceled" ? "was canceled" : `failed: ${error.code}`}`, error.scanId);
    if (error instanceof ScanTimeout) return failure(name, "the scan did not finish in time", error.scanId);
    if (error instanceof TooLarge) return failure(name, error.message);
    if (error instanceof UnreachableError) return failure(name, error.message);
    return failure(name, describe(error));
  }
}

// src/hooks/claude.ts
var CLIENT = "Claude Code";
var projectDir = (event) => process.env.CLAUDE_PROJECT_DIR || event.cwd || process.cwd();
function inside2(path, root2) {
  const rel = relative2(root2, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute2(rel);
}
function preToolUse(decision, reason, extra = {}) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason, ...extra } };
}
async function onRead(event) {
  const input = event.tool_input ?? {};
  const path = input.file_path;
  if (typeof path !== "string") return null;
  const root2 = projectDir(event);
  const gate = await gateFile(path, root2, CLIENT);
  if (!gate || gate.kind === "pass") return null;
  switch (gate.kind) {
    case "sanitized":
      return preToolUse(inside2(path, root2) ? "allow" : "ask", gate.note, {
        updatedInput: { ...input, file_path: gate.path },
        additionalContext: gate.note
      });
    case "ask":
      return preToolUse("ask", gate.reason);
    case "deny":
    case "sign-in":
      return preToolUse("deny", gate.reason);
  }
}
var READERS = Object.fromEntries(
  [
    "cat",
    "tac",
    "head",
    "tail",
    "less",
    "more",
    "bat",
    "nl",
    "strings",
    "xxd",
    "hexdump",
    "od",
    "base64",
    "pdftotext",
    "pdfinfo",
    "pdftohtml",
    "pdfdetach",
    "qpdf",
    "mutool",
    "exiftool",
    "identify",
    "tesseract",
    "unzip",
    "zipinfo",
    "zcat",
    "gzcat",
    "gunzip",
    "bzcat",
    "xzcat",
    "tar",
    "bsdtar",
    "7z",
    "grep",
    "egrep",
    "fgrep",
    "rg",
    "sed",
    "awk",
    "cut",
    "sort",
    "uniq",
    "wc",
    "markitdown",
    "pandoc"
  ].map((name) => [name, true])
);
function commandWords(command) {
  const commands = [];
  let words = [];
  let word = "";
  let quote = null;
  let started = false;
  const endWord = () => {
    if (started) words.push(word);
    word = "";
    started = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < command.length) word += command[++i];
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (c === "\\" && i + 1 < command.length) {
      word += command[++i];
      started = true;
    } else if (c === " " || c === "	") {
      endWord();
    } else if (c === "|" || c === ";" || c === "&" || c === "\n" || c === "(" || c === ")") {
      endCommand();
    } else if (c === "<" || c === ">") {
      endWord();
      words.push(c);
    } else {
      word += c;
      started = true;
    }
  }
  endCommand();
  return commands;
}
function expand(cwd, word) {
  const path = word === "~" || word.startsWith("~/") ? join5(homedir2(), word.slice(1)) : resolve2(cwd, word);
  const pattern = basename3(path);
  if (!/[*?[]/.test(pattern)) return [path];
  const source = pattern.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
  const regex = new RegExp(`^${source}$`);
  try {
    return readdirSync(dirname2(path)).filter((entry) => regex.test(entry) && (pattern.startsWith(".") || !entry.startsWith("."))).map((entry) => join5(dirname2(path), entry));
  } catch {
    return [];
  }
}
function readPaths(command, cwd) {
  const paths = [];
  for (const words of commandWords(command)) {
    let index = 0;
    while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index])) index++;
    if (words[index] === "sudo" || words[index] === "command" || words[index] === "xargs") index++;
    const name = (words[index] ?? "").split("/").pop() ?? "";
    const reader = READERS[name] === true;
    for (let i = index + 1; i < words.length; i++) {
      const word = words[i];
      if (word === ">") {
        i++;
        continue;
      }
      if (word === "<") {
        const next = words[++i];
        if (next) paths.push(...expand(cwd, next));
        continue;
      }
      if (reader && !word.startsWith("-")) paths.push(...expand(cwd, word));
    }
  }
  return [...new Set(paths)];
}
async function onBash(event) {
  const command = event.tool_input?.command;
  if (typeof command !== "string") return null;
  const cwd = event.cwd || process.cwd();
  const root2 = projectDir(event);
  const denies = [];
  const copies = [];
  const asks = [];
  for (const path of readPaths(command, cwd)) {
    const gate = await gateFile(path, root2, CLIENT);
    if (!gate || gate.kind === "pass") continue;
    if (gate.kind === "deny" || gate.kind === "sign-in") denies.push(gate.reason);
    else if (gate.kind === "sanitized") copies.push(path);
    else asks.push(gate.reason);
  }
  if (copies.length) {
    denies.push(
      `agntz releases only a sanitized copy of ${copies.join(", ")}. Use the Read tool on ${copies.length > 1 ? "them" : "it"} instead of a shell command: the read is redirected to the copy.`
    );
  }
  if (denies.length) return preToolUse("deny", [...denies, ...asks].join(" "));
  return asks.length ? preToolUse("ask", asks.join(" ")) : null;
}
function mentionedPaths(prompt, cwd) {
  const paths = [];
  for (const match of prompt.matchAll(/(?<!\S)@(?:"([^"]+)"|(\S+))/g)) {
    const raw = (match[1] ?? match[2] ?? "").replace(/[.,;:!?)\]]+$/, "").replace(/#L\d+(-\d+)?$/, "");
    if (raw) paths.push(resolve2(cwd, raw));
  }
  return paths;
}
function problem(name, gate) {
  switch (gate.kind) {
    case "pass":
      return null;
    case "sanitized":
      return `${name}: only its sanitized copy is safe. Mention it without "@" and ask Claude to read it; the read gets the copy.`;
    case "ask":
      return `${gate.reason} To use it anyway, mention it without "@" and ask Claude to read it: you will be asked to confirm.`;
    case "deny":
    case "sign-in":
      return gate.reason;
  }
}
async function onPrompt(event) {
  const cwd = event.cwd || process.cwd();
  const root2 = projectDir(event);
  const problems = [];
  for (const path of mentionedPaths(event.prompt ?? "", cwd)) {
    const gate = await gateFile(path, root2, CLIENT);
    const text = gate && problem(path, gate);
    if (text) problems.push(text);
  }
  for (const attachment of event.attachments ?? []) {
    if (!attachment.file_path) {
      problems.push(`agntz could not check a pasted ${attachment.type ?? "file"}: Claude Code did not save it to disk. Save it as a file and mention it instead.`);
      continue;
    }
    const gate = await gateFile(attachment.file_path, "/nonexistent-project", CLIENT);
    const text = gate && problem("the pasted file", gate);
    if (text) problems.push(text);
  }
  return problems.length ? { decision: "block", reason: `agntz stopped this prompt. ${problems.join(" ")}` } : null;
}
async function onSessionStart() {
  const credential = load();
  const now = Date.now();
  if (credential && (!credential.expires_at || Date.parse(credential.expires_at) > now)) {
    const left = credential.expires_at ? Date.parse(credential.expires_at) - now : Infinity;
    if (left < 7 * 24 * 3600 * 1e3) {
      return { systemMessage: `agntz-scan: this machine's token expires ${credential.expires_at}. Run "agntz-scan login" or /agntz-scan:login to renew it.` };
    }
    return null;
  }
  try {
    const pending2 = await ensureSignInStarted(CLIENT);
    return {
      systemMessage: `agntz-scan: approve code ${pending2.user_code} at ${pending2.verification_uri_complete} to scan files before Claude reads them. Until then, PDFs, images and archives are not read.`
    };
  } catch (error) {
    return { systemMessage: `agntz-scan: not signed in, and the sign-in could not start (${describe(error)}). Run /agntz-scan:login.` };
  }
}
async function handle(event) {
  switch (event.hook_event_name) {
    case "PreToolUse":
      if (event.tool_name === "Read") return onRead(event);
      if (event.tool_name === "Bash") return onBash(event);
      return null;
    case "UserPromptSubmit":
      return onPrompt(event);
    case "SessionStart":
      return onSessionStart();
    default:
      return null;
  }
}

// src/mcp.ts
import { resolve as resolve3 } from "node:path";
import { createInterface } from "node:readline";
var MethodNotFound = class extends Error {
};
var TOOLS = [
  {
    name: "scan_file",
    description: "Scan a local file with agntz for prompt injection, secrets, personal data, active content and malware, and return the decision (allow, review, block, indeterminate) with its reasons. PDFs, images, SVG, archives, Markdown and text are accepted.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Path of the file, absolute or relative to the project." } },
      required: ["path"]
    }
  },
  {
    name: "get_scan",
    description: "Fetch an agntz scan by id (msr_\u2026): status, decision, release and finding counts.",
    inputSchema: { type: "object", properties: { scan_id: { type: "string" } }, required: ["scan_id"] }
  }
];
function token() {
  const credential = load();
  if (!credential) throw new Error("This machine is not signed in to agntz. Run: agntz-scan login");
  return credential.token;
}
async function callTool(name, args) {
  if (name === "scan_file") {
    const path = resolve3(process.env.CLAUDE_PROJECT_DIR || process.cwd(), String(args.path ?? ""));
    const contentType = scanType(path, "/nonexistent-project");
    if (!contentType) throw new Error(`${path} is not a file type agntz scans (PDF, images, SVG, archives, Markdown, text).`);
    const verdict = await scanFile(token(), path, contentType);
    return JSON.stringify({ scan_id: verdict.scanId, decision: verdict.decision, release: verdict.release, sanitized_copy: verdict.sanitizedPath, cached: verdict.cached }, null, 2);
  }
  if (name === "get_scan") {
    const scan2 = await json("GET", `/scans/${encodeURIComponent(String(args.scan_id ?? ""))}`, { token: token() });
    return JSON.stringify(scan2, null, 2);
  }
  throw new Error(`unknown tool ${name}`);
}
async function answer(request) {
  switch (request.method) {
    case "initialize": {
      const asked = request.params?.protocolVersion;
      return {
        protocolVersion: typeof asked === "string" ? asked : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "agntz-scan", version: VERSION }
      };
    }
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS };
    case "tools/call": {
      const params = request.params ?? {};
      const args = params.arguments && typeof params.arguments === "object" ? { ...params.arguments } : {};
      try {
        const text = await callTool(String(params.name), args);
        return { content: [{ type: "text", text }] };
      } catch (error) {
        return { content: [{ type: "text", text: describe(error) }], isError: true };
      }
    }
    default:
      throw new MethodNotFound(`method not found: ${request.method}`);
  }
}
async function serve() {
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}
`);
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      continue;
    }
    if (request.id === void 0 || request.id === null) continue;
    try {
      send({ jsonrpc: "2.0", id: request.id, result: await answer(request) });
    } catch (error) {
      send({ jsonrpc: "2.0", id: request.id, error: { code: error instanceof MethodNotFound ? -32601 : -32603, message: describe(error) } });
    }
  }
}

// src/cli.ts
var HELP = `agntz-scan ${VERSION}: scan files with agntz before a coding agent reads them.

Usage:
  agntz-scan init             install the Claude Code plugin and sign in
  agntz-scan login            sign in by approving a code in the browser
  agntz-scan logout           forget this machine's token
  agntz-scan doctor           check the setup
  agntz-scan scan <file>      scan one file and print the decision
  agntz-scan hook claude      Claude Code hook (reads the event on stdin)
  agntz-scan mcp              MCP server on stdio

Environment:
  AGNTZ_API_URL                 scan API base (default ${apiBase()})
  AGNTZ_SCAN_CREDENTIAL_STORE   keychain | secret-service | file
  AGNTZ_SCAN_TIMEOUT_SECONDS    how long a hook waits for one scan (default 150)
`;
var MIN_CLAUDE = [2, 1, 348];
async function login(args) {
  if (args.includes("--resume")) {
    const value2 = pending();
    if (!value2) return 0;
    try {
      await waitForApproval(value2);
    } catch {
      clearPending();
    }
    return 0;
  }
  const value = await start(process.env.AGNTZ_SCAN_CLIENT || "Claude Code");
  console.log(`To connect this machine, approve code ${value.user_code} at:
  ${value.verification_uri_complete}
`);
  if (!args.includes("--no-browser")) openBrowser(value.verification_uri_complete);
  console.log("Waiting for the approval\u2026");
  const credential = await waitForApproval(value);
  console.log(`Connected as ${credential.account_email} ("${credential.token_name}", expires ${credential.expires_at ?? "never"}).`);
  return 0;
}
function claudeVersion() {
  const result = spawnSync3("claude", ["--version"], { encoding: "utf8", timeout: 15e3 });
  const match = result.status === 0 ? /(\d+)\.(\d+)\.(\d+)/.exec(result.stdout) : null;
  return match ? match.slice(1, 4).map(Number) : null;
}
function atLeast(version, minimum) {
  for (let i = 0; i < minimum.length; i++) {
    const a = version[i] ?? 0;
    const b = minimum[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}
async function doctor() {
  let ok = true;
  const line = (good, text) => {
    if (!good) ok = false;
    console.log(`${good ? "ok  " : "FAIL"}  ${text}`);
  };
  const [major] = process.versions.node.split(".").map(Number);
  line((major ?? 0) >= 20, `Node ${process.versions.node} (20 or later)`);
  line(true, `scan API ${apiBase()}`);
  line(true, `token store: ${store()}`);
  const credential = load();
  if (!credential) {
    line(false, "not signed in: run agntz-scan login");
  } else {
    try {
      const me = await json("GET", "/me", { token: credential.token });
      line(true, `signed in as ${credential.account_email} with "${me.token_name}" (${me.scopes.join(", ")}), expires ${credential.expires_at ?? "never"}`);
    } catch (error) {
      line(false, `the token is not accepted: ${describe(error)}. Run agntz-scan login`);
    }
  }
  const version = claudeVersion();
  if (version) {
    line(atLeast(version, MIN_CLAUDE), `Claude Code ${version.join(".")} (${MIN_CLAUDE.join(".")} or later)`);
  } else {
    console.log("--    Claude Code not found on PATH");
  }
  return ok ? 0 : 1;
}
function init() {
  const version = claudeVersion();
  if (!version) {
    console.error("Claude Code is not on PATH. Install it first: https://code.claude.com/docs/en/setup");
    return 1;
  }
  if (!atLeast(version, MIN_CLAUDE)) {
    console.error(`Claude Code ${version.join(".")} is older than ${MIN_CLAUDE.join(".")}. Run: claude update`);
    return 1;
  }
  const install = spawnSync3("claude", ["plugin", "install", "agntz-scan", "--marketplace", MARKETPLACE], { stdio: "inherit" });
  if (install.status !== 0) return install.status ?? 1;
  return load() ? doctor() : login([]).then(doctor);
}
async function hook(agent) {
  if (agent !== "claude") {
    console.error(`unknown agent ${agent ?? ""}: only "claude" is supported`);
    return 2;
  }
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const output = await handle(event);
  if (output) process.stdout.write(JSON.stringify(output));
  return 0;
}
async function scan(file) {
  if (!file) {
    console.error("usage: agntz-scan scan <file>");
    return 2;
  }
  const credential = load();
  if (!credential) {
    console.error("Not signed in: run agntz-scan login");
    return 1;
  }
  const path = resolve4(file);
  const contentType = scanType(path, "/nonexistent-project");
  if (!contentType) {
    console.error(`${path}: not a file type agntz scans`);
    return 2;
  }
  const verdict = await scanFile(credential.token, path, contentType);
  console.log(JSON.stringify(verdict, null, 2));
  return verdict.decision.outcome === "allow" ? 0 : 1;
}
async function main(argv) {
  runtime.script = process.argv[1];
  const [command, ...args] = argv;
  switch (command) {
    case "init":
      return init();
    case "login":
      return login(args);
    case "logout":
      remove();
      console.log("Signed out. The token stays valid until it expires or is revoked in the app.");
      return 0;
    case "doctor":
      return doctor();
    case "scan":
      return scan(args[0]);
    case "hook":
      return hook(args[0]);
    case "mcp":
      await serve();
      return 0;
    case "--version":
    case "-v":
      console.log(VERSION);
      return 0;
    case void 0:
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return 0;
    default:
      console.error(`unknown command ${command}

${HELP}`);
      return 2;
  }
}
main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`agntz-scan: ${describe(error)}`);
    process.exitCode = 2;
  }
);
