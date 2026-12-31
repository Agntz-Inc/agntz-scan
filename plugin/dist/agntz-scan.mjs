#!/usr/bin/env node
// agntz-scan: built from src/ by scripts/build.mjs. Do not edit.

// src/cli.ts
import { spawnSync as spawnSync4 } from "node:child_process";
import { existsSync as existsSync3, writeFileSync as writeFileSync5 } from "node:fs";
import { resolve as resolve6 } from "node:path";
import { setTimeout as sleep4 } from "node:timers/promises";

// src/api.ts
import { setTimeout as sleep } from "node:timers/promises";

// src/config.ts
import { homedir } from "node:os";
import { join } from "node:path";
var VERSION = "0.2.7";
var PROD_API = "https://app.agntz.io/api/public/v1";
var MARKETPLACE = "Agntz-Inc/agntz-scan";
var SUPPORT = "support@agntz.io";
function apiBase(override) {
  return (override || process.env.AGNTZ_API_URL || PROD_API).replace(/\/+$/, "");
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
var StorageError = class extends ApiError {
};
var UnreachableError = class extends Error {
};
var DeadlineExceeded = class extends UnreachableError {
};
var TERMINAL = { succeeded: true, failed: true, canceled: true, expired: true };
function requestTimer(cap, deadline) {
  const left = deadline === void 0 ? cap : deadline - Date.now();
  if (left <= 0) throw new DeadlineExceeded("ran out of time before the scan API answered");
  return { signal: AbortSignal.timeout(Math.min(cap, left)), byDeadline: deadline !== void 0 && left <= cap };
}
async function backoff(ms, deadline) {
  if (deadline !== void 0 && Date.now() + ms >= deadline) return false;
  await sleep(ms);
  return true;
}
async function request(method, path, options) {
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
  const base = apiBase(options.base);
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const timer = requestTimer(2e4, options.deadline);
    let response;
    try {
      response = await fetch(base + path, { method, headers, body, redirect: "manual", signal: timer.signal });
    } catch (error) {
      if (timer.byDeadline && timer.signal.aborted) throw new DeadlineExceeded(`ran out of time waiting for ${base}`);
      lastError = error;
      if (attempt < attempts && !await backoff(500 * 2 ** (attempt - 1), options.deadline)) break;
      continue;
    }
    if ((response.status === 429 || response.status >= 500) && attempt < attempts) {
      const retryAfter = Number(response.headers.get("retry-after"));
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1e3 : 500 * 2 ** (attempt - 1);
      if (options.deadline !== void 0 && Date.now() + wait >= options.deadline) throw await apiError(response, timer);
      await response.body?.cancel();
      await sleep(wait);
      continue;
    }
    if (response.status >= 400) throw await apiError(response, timer);
    return { response, timer };
  }
  throw new UnreachableError(`${base} could not be reached: ${describe(lastError)}`);
}
async function call(method, path, options = {}) {
  return (await request(method, path, options)).response;
}
async function apiError(response, timer) {
  const requestId = response.headers.get("x-request-id") ?? void 0;
  let body;
  try {
    body = await readBody(response, timer, async (r) => await r.json(), `the scan API's HTTP ${response.status} answer`);
  } catch (error2) {
    if (error2 instanceof DeadlineExceeded || error2 instanceof ApiError) throw error2;
    return new ApiError(response.status, "http_error", `HTTP ${response.status}`, requestId);
  }
  const error = body?.error;
  return new ApiError(response.status, error?.code ?? "http_error", error?.message ?? response.statusText, error?.request_id ?? requestId);
}
function describe(error) {
  if (error instanceof Error) {
    return error.cause instanceof Error ? `${error.message} (${error.cause.message})` : error.message;
  }
  return String(error);
}
async function readBody(response, timer, read, what) {
  try {
    return await read(response);
  } catch (error) {
    if (timer.byDeadline && timer.signal.aborted) throw new DeadlineExceeded(`ran out of time reading ${what}`);
    if (error instanceof SyntaxError) {
      throw new ApiError(response.status, "invalid_response", `${what} is not valid JSON`, response.headers.get("x-request-id") ?? void 0);
    }
    throw new UnreachableError(`${what} could not be read: ${describe(error)}`);
  }
}
async function json(method, path, options = {}) {
  const { response, timer } = await request(method, path, options);
  return readBody(response, timer, async (r) => await r.json(), `the scan API's answer to ${method} ${path.split("?")[0]}`);
}
async function upload(form, data, filename, contentType, deadline) {
  const body = new FormData();
  for (const [name, value] of Object.entries(form.fields)) body.append(name, value);
  body.append("file", new Blob([data], { type: contentType }), filename);
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const timer = requestTimer(6e4, deadline);
    try {
      const response = await fetch(form.url, { method: "POST", body, signal: timer.signal });
      await response.body?.cancel();
      if (response.ok) return;
      if (response.status < 500) throw new StorageError(response.status, "upload_rejected", `the upload was refused: HTTP ${response.status}`);
      lastError = new Error(`upload answered HTTP ${response.status}`);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (timer.byDeadline && timer.signal.aborted) throw new DeadlineExceeded("ran out of time uploading the file");
      lastError = error;
    }
    if (attempt < 3 && !await backoff(500 * 2 ** (attempt - 1), deadline)) break;
  }
  throw new UnreachableError(`the file could not be uploaded: ${describe(lastError)}`);
}
async function fetchStored(url, deadline) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const timer = requestTimer(6e4, deadline);
    try {
      const response = await fetch(url, { signal: timer.signal });
      if (response.ok) return new Uint8Array(await response.arrayBuffer());
      await response.body?.cancel();
      if (response.status < 500) throw new StorageError(response.status, "download_rejected", `the released file could not be downloaded: HTTP ${response.status}`);
      lastError = new Error(`storage answered HTTP ${response.status}`);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (timer.byDeadline && timer.signal.aborted) throw new DeadlineExceeded("ran out of time downloading the released file");
      lastError = error;
    }
    if (attempt < 3 && !await backoff(500 * 2 ** (attempt - 1), deadline)) break;
  }
  throw new UnreachableError(`the released file could not be downloaded: ${describe(lastError)}`);
}
async function downloadReleased(token, scanId, deadline, base) {
  const response = await call("GET", `/scans/${encodeURIComponent(scanId)}/download`, { token, deadline, base });
  const location = response.headers.get("location");
  await response.body?.cancel();
  if (response.status !== 302 || !location) throw new ApiError(response.status, "unexpected_response", "download did not redirect");
  return fetchStored(new URL(location, apiBase(base)), deadline);
}

// src/auth.ts
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync as mkdirSync2, readFileSync as readFileSync2, renameSync as renameSync2, rmSync, statSync, writeFileSync as writeFileSync2 } from "node:fs";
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
  if (process.platform === "linux" && process.env.DBUS_SESSION_BUS_ADDRESS) {
    const probe = run("secret-tool", ["search", "service", SERVICE, "account", "__probe__"]);
    if (!probe.error && probe.status === 0) return "secret-service";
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
var StoreFailed = class extends Error {
};
var slug = () => account().replace(/[^A-Za-z0-9.-]/g, "_");
var pendingPath = () => join3(configDir(), `pending-${slug()}.json`);
var lockPath = () => join3(configDir(), `pending-${slug()}.lock`);
var errorPath = () => join3(configDir(), `sign-in-error-${slug()}.txt`);
function recordSignInError(message) {
  mkdirSync2(configDir(), { recursive: true, mode: 448 });
  writeFileSync2(errorPath(), message, { mode: 384 });
}
function takeSignInError() {
  try {
    const message = readFileSync2(errorPath(), "utf8");
    rmSync(errorPath(), { force: true });
    return message;
  } catch {
    return null;
  }
}
function pending() {
  try {
    const value = JSON.parse(readFileSync2(pendingPath(), "utf8"));
    return value.expires_at > Date.now() ? value : null;
  } catch {
    return null;
  }
}
function writePending(value) {
  mkdirSync2(configDir(), { recursive: true, mode: 448 });
  const temp = `${pendingPath()}.${process.pid}.tmp`;
  writeFileSync2(temp, JSON.stringify(value), { mode: 384 });
  renameSync2(temp, pendingPath());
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
async function exclusive(deadline, body) {
  mkdirSync2(configDir(), { recursive: true, mode: 448 });
  const owner = `${process.pid}:${randomUUID()}`;
  for (; ; ) {
    try {
      writeFileSync2(lockPath(), owner, { flag: "wx", mode: 384 });
      break;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      let holder = "";
      try {
        holder = readFileSync2(lockPath(), "utf8");
      } catch (readError) {
        if (readError instanceof Error && "code" in readError && readError.code === "ENOENT") continue;
        throw readError;
      }
      let stale = holder ? !alive(Number(holder.split(":")[0])) : false;
      if (!holder) {
        try {
          stale = Date.now() - statSync(lockPath()).mtimeMs > 1e4;
        } catch (statError) {
          if (statError instanceof Error && "code" in statError && statError.code === "ENOENT") continue;
          throw statError;
        }
      }
      if (stale) {
        const aside = `${lockPath()}.${randomUUID()}`;
        try {
          renameSync2(lockPath(), aside);
        } catch (renameError) {
          if (renameError instanceof Error && "code" in renameError && renameError.code === "ENOENT") continue;
          throw renameError;
        }
        try {
          if (readFileSync2(aside, "utf8") !== holder) linkSync(aside, lockPath());
        } catch {
        }
        rmSync(aside, { force: true });
        continue;
      }
      if (Date.now() + 100 > deadline) throw new Error("another agntz-scan process is starting a sign-in");
      await sleep2(100);
    }
  }
  try {
    return await body();
  } finally {
    try {
      if (readFileSync2(lockPath(), "utf8") === owner) rmSync(lockPath(), { force: true });
    } catch {
    }
  }
}
function clearPending(deviceCode) {
  return exclusive(Date.now() + 15e3, () => {
    const current = pending();
    if (!current || current.device_code === deviceCode) rmSync(pendingPath(), { force: true });
  });
}
async function start(client, deadline) {
  const started = await json("POST", "/cli-auth", { json: { client, device: hostname() }, deadline });
  const { expires_in, ...rest } = started;
  return { ...rest, expires_at: Date.now() + expires_in * 1e3 };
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
    let token;
    try {
      const response = await call("POST", "/cli-auth/token", { json: { device_code: value.device_code }, attempts: 1 });
      token = await response.json();
    } catch (error) {
      if (!(error instanceof ApiError)) continue;
      if (error.code === "authorization_pending") continue;
      if (error.code === "slow_down") {
        interval += 5;
        continue;
      }
      await clearPending(value.device_code).catch(() => {
      });
      throw error;
    }
    const credential = {
      token: token.access_token,
      token_id: token.token_id,
      token_name: token.token_name,
      account_email: token.account_email,
      expires_at: token.expires_at
    };
    try {
      save(credential);
    } catch (error) {
      await clearPending(value.device_code).catch(() => {
      });
      throw new StoreFailed(`approved, but the token could not be stored: ${error instanceof Error ? error.message : String(error)}`);
    }
    await clearPending(value.device_code).catch(() => {
    });
    return credential;
  }
  await clearPending(value.device_code).catch(() => {
  });
  throw new ApiError(400, "expired_token", "the code expired before it was approved");
}
async function beginLogin(client) {
  return exclusive(Date.now() + 3e4, async () => {
    const existing = pending();
    if (existing && alive(existing.poller_pid) && existing.poller_pid !== process.pid) return { pending: existing, owner: false };
    const value = { ...existing ?? await start(client, Date.now() + 3e4), poller_pid: process.pid };
    writePending(value);
    return { pending: value, owner: true };
  });
}
function spawnPoller(value) {
  if (!runtime.script) return value;
  const poller = spawn(process.execPath, [runtime.script, "login", "--resume"], { detached: true, stdio: ["pipe", "ignore", "ignore"], env: process.env });
  poller.stdin?.end(JSON.stringify(value));
  poller.unref();
  const owned = { ...value, poller_pid: poller.pid };
  writePending(owned);
  return owned;
}
function ensureSignInStarted(client, deadline) {
  return exclusive(deadline, async () => {
    const value = pending();
    if (value && alive(value.poller_pid)) return value;
    if (value) return spawnPoller(value);
    const started = await start(client, deadline);
    writePending(started);
    openBrowser(started.verification_uri_complete);
    return spawnPoller(started);
  });
}

// src/hooks/claude.ts
import { closeSync, openSync, readSync, realpathSync as realpathSync3, statSync as statSync6 } from "node:fs";
import { basename as basename6, extname as extname3 } from "node:path";

// src/gate.ts
import { basename as basename3 } from "node:path";

// src/scan.ts
import { createHash } from "node:crypto";
import { mkdirSync as mkdirSync3, readdirSync, readFileSync as readFileSync3, renameSync as renameSync3, rmSync as rmSync2, statSync as statSync3, writeFileSync as writeFileSync3 } from "node:fs";
import { basename as basename2, dirname as dirname2, join as join5, sep as sep2 } from "node:path";
import { setTimeout as sleep3 } from "node:timers/promises";

// src/scope.ts
import { spawnSync as spawnSync2 } from "node:child_process";
import { realpathSync, statSync as statSync2 } from "node:fs";
import { basename, dirname, extname, isAbsolute, join as join4, relative, resolve, sep } from "node:path";
var MEDIA = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  // An archive declares no type: the engine opens it by its bytes, and one it cannot open
  // (7-Zip, RAR) comes back indeterminate, which asks the user.
  ".zip": "application/octet-stream",
  ".tar": "application/octet-stream",
  ".gz": "application/octet-stream",
  ".tgz": "application/octet-stream",
  ".bz2": "application/octet-stream",
  ".tbz2": "application/octet-stream",
  ".xz": "application/octet-stream",
  ".txz": "application/octet-stream",
  ".7z": "application/octet-stream",
  ".rar": "application/octet-stream"
};
var TEXT = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain"
};
var ACCEPTED = {
  "text/plain": true,
  "text/markdown": true,
  "application/octet-stream": true,
  "image/png": true,
  "image/jpeg": true,
  "image/gif": true,
  "image/webp": true,
  "image/svg+xml": true,
  "application/pdf": true
};
function typeForExtension(extension) {
  return MEDIA[extension] ?? TEXT[extension];
}
var IN_SCOPE_EXTENSION = new RegExp(`\\.(${[...Object.keys(MEDIA), ...Object.keys(TEXT)].map((e) => e.slice(1)).join("|")})$`, "i");
var MAX_BYTES = 25 * 1024 * 1024;
function inside(path, root2) {
  let realRoot = root2;
  try {
    realRoot = realpathSync(root2);
  } catch {
    realRoot = resolve(root2);
  }
  const rel = relative(realRoot, path);
  return rel !== "" && rel.split(sep)[0] !== ".." && !isAbsolute(rel);
}
function askGit(path, env) {
  const result = spawnSync2("git", ["-C", dirname(path), "ls-files", "--error-unmatch", "--", path], {
    stdio: ["ignore", "ignore", "pipe"],
    encoding: "utf8",
    timeout: 5e3,
    env: { ...env, LC_ALL: "C", LANGUAGE: "C" }
    // English messages whatever the user's locale
  });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  if (result.status === 128 && /not a git repository \(or any (of the parent directories|parent up to mount point)/.test(result.stderr ?? "")) return false;
  return null;
}
function tracked(path) {
  const asSet = askGit(path, process.env);
  if (asSet === true) return true;
  const overrides = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_CEILING_DIRECTORIES"];
  if (!overrides.some((name) => process.env[name])) return asSet;
  const plain = Object.fromEntries(Object.entries(process.env).filter(([name]) => !overrides.includes(name)));
  const discovered = askGit(path, plain);
  if (discovered === true) return true;
  return asSet === null || discovered === null ? null : false;
}
function projectWork(path, projectDir) {
  let target = path;
  try {
    target = realpathSync(path);
  } catch {
    return false;
  }
  return inside(target, projectDir) ? tracked(target) : false;
}
function typeOf(path, projectDir) {
  const extension = extname(path).toLowerCase();
  const media = MEDIA[extension];
  if (media) return media;
  const text2 = TEXT[extension];
  if (!text2 || !inside(path, projectDir)) return text2 ?? null;
  const isTracked = tracked(path);
  if (isTracked === null) return { problem: `could not tell whether ${path} is tracked by git` };
  return isTracked ? null : text2;
}
function scope(path, projectDir) {
  let target;
  let named;
  try {
    target = realpathSync(path);
    if (!statSync2(target).isFile()) return null;
    named = join4(realpathSync(dirname(resolve(path))), basename(path));
  } catch {
    return null;
  }
  const byTarget = typeOf(target, projectDir);
  if (byTarget !== null && typeof byTarget === "object") return byTarget;
  if (target !== named) {
    const byName = typeOf(named, projectDir);
    if (byName !== null && typeof byName === "object") return byName;
    if (byName !== byTarget) return { problem: `${path} is a link to ${target}, and the two names call for different handling` };
  }
  return byTarget ? { type: byTarget, path: target } : null;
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
var ScanRequestFailed = class extends Error {
  scanId;
  constructor(scanId, cause) {
    super(`scan ${scanId}`, { cause });
    this.scanId = scanId;
  }
};
var TooLarge = class extends Error {
};
var RETENTION_MS = 30 * 24 * 3600 * 1e3;
var hash = (text2, length) => createHash("sha256").update(text2).digest("hex").slice(0, length);
var sha256Of = (data) => createHash("sha256").update(data).digest("hex");
function fileSha256(path) {
  try {
    return sha256Of(readFileSync3(path));
  } catch {
    return null;
  }
}
var root = (credential) => join5(cacheDir(), account(), hash(credential.account_email, 16));
function writeAtomic(path, data) {
  mkdirSync3(join5(path, ".."), { recursive: true, mode: 448 });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync3(temp, data, { mode: 384 });
  renameSync3(temp, path);
}
function readJson(path) {
  try {
    return JSON.parse(readFileSync3(path, "utf8"));
  } catch {
    return null;
  }
}
function prune(dir) {
  const marker = join5(dir, "pruned");
  try {
    if (Date.now() - statSync3(marker).mtimeMs < 24 * 3600 * 1e3) return;
  } catch {
  }
  for (const sub of ["scans", "released"]) {
    let names = [];
    try {
      names = readdirSync(join5(dir, sub));
    } catch {
      continue;
    }
    for (const name of names) {
      const path = join5(dir, sub, name);
      try {
        if (Date.now() - statSync3(path).mtimeMs > RETENTION_MS) rmSync2(path, { recursive: true, force: true });
      } catch {
      }
    }
  }
  writeAtomic(marker, "");
}
function compareVersions(a, b) {
  const parts = (v) => (v.match(/\d+/g) ?? []).map(Number);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d;
  }
  return 0;
}
var enginesDir = (credential) => join5(configDir(), "engines", account(), hash(credential.account_email, 16));
function newestEngine(credential) {
  let names = [];
  try {
    names = readdirSync(enginesDir(credential));
  } catch {
    return null;
  }
  const versions = names.filter((name) => name.startsWith("v=")).map((name) => decodeURIComponent(name.slice(2)));
  return versions.length ? versions.reduce((a, b) => compareVersions(a, b) >= 0 ? a : b) : null;
}
function servedEngine(credential) {
  try {
    return readFileSync3(join5(enginesDir(credential), "served"), "utf8") || null;
  } catch {
    return null;
  }
}
function recordServed(credential, version) {
  mkdirSync3(enginesDir(credential), { recursive: true, mode: 448 });
  writeAtomic(join5(enginesDir(credential), "served"), version);
}
function recordEngine(credential, version) {
  mkdirSync3(enginesDir(credential), { recursive: true, mode: 448 });
  writeFileSync3(join5(enginesDir(credential), `v=${encodeURIComponent(version)}`), "", { mode: 384 });
}
async function finish(token, scanId, deadline, base) {
  let delay = 0;
  for (; ; ) {
    if (delay) {
      if (Date.now() + delay > deadline) throw new ScanTimeout(scanId);
      await sleep3(delay);
    }
    const scan2 = await json("GET", `/scans/${encodeURIComponent(scanId)}`, { token, deadline, base });
    if (TERMINAL[scan2.status]) return scan2;
    delay = delay ? Math.min(delay * 1.5, 2e3) : 500;
  }
}
async function engineOf(token, scanId, deadline) {
  const result = await json("GET", `/scans/${encodeURIComponent(scanId)}/result`, { token, deadline });
  return result.versions?.engine_version ?? null;
}
var wantsCopy = (scan2) => scan2.decision?.outcome === "allow" && scan2.decision.recommended_artifact === "sanitized";
var tokenRejected = (error) => error instanceof ApiError && !(error instanceof StorageError) && error.status === 401;
var releasesRecommended = (scan2) => scan2.decision?.outcome === "allow" && scan2.release?.allowed === true && scan2.decision.recommended_artifact !== "none" && scan2.release.artifact?.type === scan2.decision.recommended_artifact;
async function fetchSanitized(token, dir, scan2, deadline, downloaded) {
  const name = basename2(scan2.release?.artifact?.filename || scan2.filename || "released");
  const path = join5(dir, "released", scan2.id, name === ".." || name === "." ? "released" : name);
  const bytes = downloaded ?? await downloadReleased(token, scan2.id, deadline);
  writeAtomic(path, bytes);
  return { path, sha256: sha256Of(bytes) };
}
async function releasedCopy(path, deadline) {
  if (!path.startsWith(cacheDir() + sep2)) return null;
  const credential = load();
  if (!credential) return null;
  const dir = root(credential);
  if (dirname2(dirname2(path)) !== join5(dir, "released")) return null;
  const scansDir = join5(dir, "scans");
  let names = [];
  try {
    names = readdirSync(scansDir);
  } catch {
    return null;
  }
  const actual = fileSha256(path);
  if (!actual) return null;
  let entry = null;
  for (const name of names) {
    const candidate = readJson(join5(scansDir, name));
    if (candidate?.sanitized_path === path && candidate.sanitized_sha256 === actual) {
      entry = candidate;
      break;
    }
  }
  if (!entry) return null;
  let scan2;
  try {
    scan2 = await json("GET", `/scans/${encodeURIComponent(entry.scan_id)}`, { token: credential.token, deadline });
    if (!(scan2.status === "succeeded" && wantsCopy(scan2) && releasesRecommended(scan2))) return "withdrawn";
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 410)) return "withdrawn";
    throw error;
  }
  try {
    return sha256Of(await downloadReleased(credential.token, entry.scan_id, deadline)) === actual ? "released" : null;
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.code === "file_expired")) return null;
    throw error;
  }
}
var RELEASE_WINDOW_MS = 24 * 60 * 60 * 1e3;
function pastWindow(scan2) {
  const finished = scan2.finished_at ? Date.parse(scan2.finished_at) : Number.NaN;
  return Number.isFinite(finished) && Date.now() - finished >= RELEASE_WINDOW_MS;
}
function verdict(scan2, sanitizedPath, cached, released) {
  return { scanId: scan2.id, decision: scan2.decision, release: scan2.release ?? null, sanitizedPath, cached, ...released && { released } };
}
async function scanFile(credential, path, contentType, deadline, name = basename2(path), withBytes = false) {
  const { token } = credential;
  if (statSync3(path).size > MAX_BYTES) throw new TooLarge(`${name} is over the 25 MiB the scanner accepts`);
  const data = readFileSync3(path);
  if (data.byteLength > MAX_BYTES) throw new TooLarge(`${name} is over the 25 MiB the scanner accepts`);
  const sha = createHash("sha256").update(data).digest("hex");
  const dir = root(credential);
  const identity = `${sha}-${hash(`${contentType}|${name}`, 12)}`;
  const entryPath = join5(dir, "scans", `${identity}.json`);
  const engine = newestEngine(credential);
  const hit = readJson(entryPath);
  let gone = false;
  if (hit && hit.sha256 === sha && Date.now() - hit.cached_at < RETENTION_MS) {
    let scan2 = null;
    try {
      scan2 = await json("GET", `/scans/${encodeURIComponent(hit.scan_id)}`, { token, deadline });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) throw error;
      if (!(error instanceof ApiError && (error.status === 404 || error.status === 410))) throw new ScanRequestFailed(hit.scan_id, error);
      gone = true;
    }
    const served = servedEngine(credential);
    const rollbackOn = served !== null && engine !== null && compareVersions(served, engine) < 0;
    const accepted = hit.accepted_under === engine && rollbackOn;
    const stale = engine !== null && !accepted && (hit.engine_version === null || compareVersions(hit.engine_version, engine) < 0);
    if (scan2 && scan2.status === "succeeded" && scan2.decision && scan2.sha256 === sha && !stale) {
      let released;
      if (withBytes && releasesRecommended(scan2)) {
        try {
          released = await downloadReleased(token, scan2.id, deadline);
        } catch (error) {
          if (tokenRejected(error)) throw error;
          if (!(error instanceof ApiError && error.code === "file_expired")) throw new ScanRequestFailed(scan2.id, error);
          gone = true;
        }
      }
      if (!gone && !wantsCopy(scan2)) {
        prune(dir);
        return verdict(scan2, null, true, released);
      }
      if (!gone && wantsCopy(scan2)) {
        let bytes = released;
        let expired = false;
        if (!bytes) {
          try {
            bytes = await downloadReleased(token, scan2.id, deadline);
          } catch (error) {
            if (tokenRejected(error)) throw error;
            if (!(error instanceof ApiError && error.code === "file_expired")) throw new ScanRequestFailed(scan2.id, error);
            expired = pastWindow(scan2);
          }
        }
        const local = hit.sanitized_path ? fileSha256(hit.sanitized_path) : null;
        if (local && (bytes ? local === sha256Of(bytes) : expired && local === hit.sanitized_sha256)) {
          prune(dir);
          return verdict(scan2, hit.sanitized_path, true, released);
        }
        if (bytes) {
          const restored = await fetchSanitized(token, dir, scan2, deadline, bytes);
          writeAtomic(entryPath, JSON.stringify({ ...hit, sanitized_path: restored.path, sanitized_sha256: restored.sha256 }));
          prune(dir);
          return verdict(scan2, restored.path, true, released);
        }
        gone = true;
      }
    }
  }
  const base = `agntz-scan-${identity}`;
  let key = gone ? `${base}-${Date.now()}` : base;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ref = await json("POST", "/scans/presign", {
      token,
      deadline,
      headers: { "Idempotency-Key": key },
      json: { filename: name, content_type: contentType, size_bytes: data.byteLength, sha256: sha }
    });
    try {
      const stale = ref.status === "expired" || ref.status === "failed" || ref.status === "canceled" || ref.status === "awaiting_upload" && !ref.upload;
      if (stale && attempt < 3) {
        key = `${base}-${Date.now()}`;
        continue;
      }
      const uploaded = ref.status === "awaiting_upload" && Boolean(ref.upload);
      if (uploaded && ref.upload) await upload(ref.upload, data, name, contentType, deadline);
      let scan2;
      try {
        scan2 = await finish(token, ref.id, deadline);
      } catch (error) {
        if (error instanceof ApiError && (error.status === 404 || error.status === 410) && attempt < 3) {
          key = `${base}-${Date.now()}`;
          continue;
        }
        throw error;
      }
      if (scan2.status !== "succeeded" || !scan2.decision) {
        throw new ScanFailed(scan2.id, scan2.error?.code ?? (scan2.status === "succeeded" ? "no_decision" : scan2.status));
      }
      const version = await engineOf(token, scan2.id, deadline);
      const newest = newestEngine(credential);
      if (version && newest && compareVersions(version, newest) < 0 && !uploaded && attempt < 3) {
        key = key === base ? `${base}-${newest}` : `${base}-${newest}-${Date.now()}`;
        continue;
      }
      const acceptedUnder = version && newest && compareVersions(version, newest) < 0 ? newest : null;
      if (version) recordEngine(credential, version);
      if (version && uploaded) recordServed(credential, version);
      let sanitized = null;
      let released;
      if (wantsCopy(scan2) || withBytes && releasesRecommended(scan2)) {
        try {
          if (withBytes && releasesRecommended(scan2)) released = await downloadReleased(token, scan2.id, deadline);
          if (wantsCopy(scan2)) sanitized = await fetchSanitized(token, dir, scan2, deadline, released);
        } catch (error) {
          if (error instanceof ApiError && error.code === "file_expired" && attempt < 3) {
            key = `${base}-${Date.now()}`;
            continue;
          }
          throw error;
        }
      }
      const entry = {
        scan_id: scan2.id,
        sha256: sha,
        cached_at: Date.now(),
        sanitized_path: sanitized?.path ?? null,
        sanitized_sha256: sanitized?.sha256 ?? null,
        engine_version: version,
        accepted_under: acceptedUnder
      };
      writeAtomic(entryPath, JSON.stringify(entry));
      prune(dir);
      return verdict(scan2, sanitized?.path ?? null, false, released);
    } catch (error) {
      if (error instanceof ScanFailed || error instanceof ScanTimeout || tokenRejected(error)) throw error;
      throw new ScanRequestFailed(ref.id, error);
    }
  }
  throw new ScanFailed(key, "no_decision");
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
async function signIn(client, why, deadline) {
  const failed = takeSignInError();
  if (failed) return { kind: "sign-in", reason: `${why} The last sign-in failed on this machine: ${failed}. Run: npx agntz-scan doctor` };
  try {
    const pending2 = await ensureSignInStarted(client, deadline);
    return {
      kind: "sign-in",
      reason: `${why} Approve code ${pending2.user_code} at ${pending2.verification_uri_complete} (opened in the browser), then try again.`
    };
  } catch (error) {
    return { kind: "sign-in", reason: `${why} Starting the sign-in failed: ${describe(error)}. Run: npx agntz-scan login` };
  }
}
function decide(name, verdict2) {
  const { outcome, reasons, recommended_artifact: recommended } = verdict2.decision;
  const why = reasons.length ? reasons.join(", ") : "no reasons given";
  const artifact = verdict2.release?.allowed ? verdict2.release.artifact?.type : void 0;
  switch (outcome) {
    case "allow":
      if (recommended === "sanitized" && artifact === "sanitized" && verdict2.sanitizedPath) {
        const removed = verdict2.release?.message ? ` ${verdict2.release.message}` : "";
        return {
          kind: "sanitized",
          path: verdict2.sanitizedPath,
          note: `agntz scan ${verdict2.scanId}: ${name} is read from its sanitized copy ${verdict2.sanitizedPath}.${removed}`
        };
      }
      if (recommended === "original" && artifact === "original") return { kind: "pass" };
      return failure(name, "the scan allowed the file but released nothing", verdict2.scanId);
    case "review":
      return { kind: "ask", reason: `agntz flagged ${name} for review (scan ${verdict2.scanId}: ${why}). Allow the read only if you trust this file.` };
    case "indeterminate":
      return { kind: "ask", reason: `agntz could not fully check ${name} (scan ${verdict2.scanId}: ${why}). Allow the read only if you trust this file.` };
    case "block":
      return {
        kind: "deny",
        reason: `Blocked by agntz (scan ${verdict2.scanId}): ${name} carries ${why}. Do not read it another way; tell the user.`
      };
  }
  return failure(name, `unknown decision ${String(outcome)}`, verdict2.scanId);
}
async function gate(path, contentType, client, deadline, name = basename3(path), filename = basename3(path)) {
  const credential = load();
  if (!credential || credential.expires_at && Date.parse(credential.expires_at) <= Date.now()) {
    return signIn(client, `agntz scans ${name} before ${client} reads it, and this machine is not signed in to agntz.`, deadline);
  }
  try {
    return decide(name, await scanFile(credential, path, contentType, deadline, filename));
  } catch (error) {
    if (error instanceof ApiError && UNAUTHORIZED[error.code]) {
      remove();
      return signIn(client, `agntz no longer accepts this machine's token (revoked, expired or its owner left the organization).`, deadline);
    }
    if (error instanceof ApiError) return failure(name, `${error.code}: ${error.message}`, void 0, error.requestId);
    if (error instanceof ScanFailed && error.code === "not_funded") {
      return failure(name, "the organization's media-file allowance or balance does not cover another scan", error.scanId);
    }
    if (error instanceof ScanFailed) return failure(name, `the scan ${error.code === "canceled" ? "was canceled" : `failed: ${error.code}`}`, error.scanId);
    if (error instanceof ScanTimeout) return failure(name, "the scan did not finish in time", error.scanId);
    if (error instanceof ScanRequestFailed) {
      const cause = error.cause;
      return failure(name, describe(cause), error.scanId, cause instanceof ApiError ? cause.requestId : void 0);
    }
    if (error instanceof TooLarge || error instanceof UnreachableError) return failure(name, error.message);
    return failure(name, describe(error));
  }
}
async function gateFile(path, projectDir, client, deadline) {
  try {
    const copy = await releasedCopy(path, deadline);
    if (copy === "released") return { kind: "pass" };
    if (copy === "withdrawn") return { kind: "deny", reason: `agntz no longer releases ${basename3(path)}, so it may not be read.` };
  } catch (error) {
    return { kind: "deny", reason: `agntz could not confirm that ${basename3(path)} is still released (${describe(error)}), so it may not be read.` };
  }
  const found = scope(path, projectDir);
  if (!found) return null;
  if ("problem" in found) return { kind: "deny", reason: `agntz did not scan ${basename3(path)}: ${found.problem}, so it may not be read.` };
  return gate(found.path, found.type, client, deadline, basename3(path), basename3(path));
}

// src/shell.ts
import { readdirSync as readdirSync2, statSync as statSync4 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { basename as basename4, isAbsolute as isAbsolute2, join as join6, parse as parse2, relative as relative2, resolve as resolve2, sep as sep3 } from "node:path";
function home(word) {
  return word === "~" || word.startsWith("~/") ? join6(homedir2(), word.slice(1)) : word;
}
var NON_READERS = Object.fromEntries(
  ["cp", "mv", "rm", "ln", "ls", "mkdir", "rmdir", "touch", "chmod", "chown", "stat", "du", "echo", "printf", "true", "false", "test", "[", "export", "unset", "which", "type", "popd", "sleep", "kill", "mktemp", "open", "xdg-open", "tr"].map((name) => [name, true])
);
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
    "pdftoppm",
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
    "unrar",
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
    "pandoc",
    "jq",
    "diff",
    "paste",
    "iconv",
    "fold",
    "rev"
  ].map((name) => [name, true])
);
var WRAPPERS = Object.fromEntries(
  ["sudo", "command", "builtin", "exec", "env", "nice", "nohup", "time", "timeout", "stdbuf", "caffeinate"].map((name) => [name, true])
);
var KEYWORDS = Object.fromEntries(
  ["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "case", "esac", "!", "{", "}"].map((name) => [name, true])
);
var SHELLS = { sh: true, bash: true, zsh: true, dash: true, ksh: true };
var FOREIGN_SHELLS = { fish: true, pwsh: true, powershell: true };
var FISH_CODE = /^(-[a-z]*c[a-z]*|--command)$/;
var PWSH_CODE = /^-c(o(m(m(a(n(d)?)?)?)?)?)?$/i;
var PWSH_ENCODED = /^-(e|ec|en(c(o(d(e(d(c(o(m(m(a(n(d)?)?)?)?)?)?)?)?)?)?)?)?)$/i;
var SHELL_INFO = /^(--version|-v|-version|--help|-h|-\?|-help)$/i;
var PWSH_FILE = /^-f(i(l(e)?)?)?$/i;
var RUNNERS = { xargs: true, parallel: true };
var PATTERN_FIRST = { grep: true, egrep: true, fgrep: true, rg: true, sed: true, awk: true, jq: true };
var PATTERN_OPTION = /^(-e|-f|--regexp|--expression|--file|--from-file)(=.*)?$|^-[ef].+/;
var VALUE_OPTIONS = {
  grep: ["-A", "-B", "-C", "-m", "-d", "-D", "--max-count", "--include", "--exclude"],
  egrep: ["-A", "-B", "-C", "-m"],
  fgrep: ["-A", "-B", "-C", "-m"],
  rg: ["-A", "-B", "-C", "-m", "-g", "-t", "-T", "-M", "-j", "--glob", "--type", "--max-count"],
  awk: ["-v", "-F"],
  head: ["-n", "-c"],
  tail: ["-n", "-c"],
  cut: ["-d", "-f", "-c", "-b"],
  sort: ["-k", "-t", "-o"],
  // `-c`/`--css` is a link written into the output, not a file pandoc reads.
  pandoc: ["-f", "--from", "-r", "--read", "-t", "--to", "-w", "--write", "--resource-path", "-M", "--metadata", "-V", "--variable", "--data-dir", "-c", "--css"],
  tar: ["--exclude", "-b", "--blocking-factor", "--format", "--transform", "--strip-components", "--owner", "--group", "--mode", "--mtime"],
  bsdtar: ["--exclude", "-b", "--format", "--strip-components", "--include", "-s"],
  pdftotext: ["-f", "-l", "-r", "-x", "-y", "-W", "-H", "-enc", "-opw", "-upw"],
  pdftoppm: ["-f", "-l", "-r", "-scale-to"],
  tesseract: ["-l", "--psm", "--oem", "-c"],
  python: ["-m", "-W", "-X"],
  python3: ["-m", "-W", "-X"]
};
var FILE_OPTIONS = {
  pandoc: [
    "--csl",
    "-H",
    "--include-in-header",
    "-B",
    "--include-before-body",
    "-A",
    "--include-after-body",
    "--template",
    "--reference-doc",
    "-L",
    "--lua-filter",
    "-F",
    "--filter",
    "--bibliography",
    "--metadata-file",
    "--highlight-style",
    "--syntax-definition",
    "--abbreviations"
  ],
  tar: ["-T", "--files-from", "-X", "--exclude-from"],
  bsdtar: ["-T", "--files-from", "-X", "--exclude-from"]
};
var CODE_OPTIONS = { "-c": true, "-e": true, "--eval": true, "-p": true, "--print": true };
var NOT_CODE = { git: true, docker: true, podman: true, kubectl: true, gh: true, make: true, ag: true, ack: true, ssh: true };
var INTERPRETER = /^(python[\d.]*|pypy[\d.]*|ipython[\d.]*|node(js)?|tsx|ts-node|ruby|perl|php|deno|bun|Rscript|R|julia|osascript|lua|tclsh|swift)$/;
var RUNNER_SUBCOMMAND = {
  uv: "run",
  poetry: "run",
  pipenv: "run",
  pdm: "run",
  rye: "run",
  hatch: "run",
  conda: "run",
  pixi: "run",
  pipx: "run",
  pnpm: "exec",
  npm: "exec",
  npx: null,
  bunx: null,
  uvx: null
};
var RUNNER_OPTION_VALUES = { "--with": true, "--from": true, "-p": true, "--python": true, "--project": true, "--directory": true, "-n": true, "--name": true, "-e": true, "--env": true, "--package": true };
function interpreterAt(words, index) {
  const name = commandName(words[index]);
  if (INTERPRETER.test(name)) return index;
  if (!(name in RUNNER_SUBCOMMAND)) return -1;
  let j = index + 1;
  const sub = RUNNER_SUBCOMMAND[name];
  if (sub) {
    if (words[j] !== sub) return -1;
    j++;
  }
  while (j < words.length && words[j].startsWith("-")) j += RUNNER_OPTION_VALUES[words[j]] ? 2 : 1;
  return INTERPRETER.test(commandName(words[j])) ? j : -1;
}
var commandName = (word) => (word ?? "").split("/").pop() ?? "";
var isGlob = (word) => /[*?[]/.test(word);
var isDynamic = (word) => /[$`{}]/.test(word);
var WHOLE_EXPANSION = /^(\$[A-Za-z_][A-Za-z0-9_]*|\$\{[^}]*\}|\$\(…\)|\$[@*0-9#?])$/;
function isArithmetic(inner) {
  if (!inner.startsWith("(")) return false;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "(") depth++;
    else if (inner[i] === ")" && --depth === 0) return i === inner.length - 1;
  }
  return false;
}
function substitution(command, open2) {
  let depth = 1;
  let quote = null;
  for (let i = open2 + 1; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"') i++;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === "\\") i++;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return [command.slice(open2 + 1, i), i + 1];
  }
  return [command.slice(open2 + 1), command.length];
}
function commandWords(command) {
  const commands = [];
  const substitutions = [];
  const substitutionAt = [];
  const bodies = [];
  const pipes = [];
  const found = (...inner) => {
    for (const text2 of inner) {
      substitutions.push(text2);
      substitutionAt.push(commands.length);
    }
  };
  const heredocs = [];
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
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && i + 1 < command.length) word += command[++i];
      else if (c === "$" && command[i + 1] === "(") {
        const [inner, next] = substitution(command, i + 1);
        found(inner);
        word += "$(\u2026)";
        i = next - 1;
      } else if (c === "`") {
        const close = command.indexOf("`", i + 1);
        found(command.slice(i + 1, close < 0 ? command.length : close));
        word += "$(\u2026)";
        i = close < 0 ? command.length : close;
      } else word += c;
      continue;
    }
    if (c === "#" && !started) {
      while (i + 1 < command.length && command[i + 1] !== "\n") i++;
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
    } else if (c === "\n") {
      endCommand();
      for (const { delimiter, quoted, tabs, at } of heredocs.splice(0)) {
        const lines = command.slice(i + 1).split("\n");
        let consumed = 0;
        const text2 = [];
        for (const line of lines) {
          consumed += line.length + 1;
          if ((tabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
          text2.push(line);
        }
        bodies.push({ text: text2.join("\n"), quoted, at });
        i += consumed;
      }
    } else if (c === "$" && command.startsWith("((", i + 1) && isArithmetic(substitution(command, i + 1)[0])) {
      const [inner, next] = substitution(command, i + 1);
      found(...substitutionsIn(inner));
      word += "0";
      started = true;
      i = next - 1;
    } else if (c === "$" && command[i + 1] === "(") {
      const [inner, next] = substitution(command, i + 1);
      found(inner);
      word += "$(\u2026)";
      started = true;
      i = next - 1;
    } else if (c === "&" && command[i + 1] === ">") {
      endWord();
      words.push(">");
      i += command[i + 2] === ">" ? 2 : 1;
    } else if ("|;&()`".includes(c)) {
      const before = commands.length;
      endCommand();
      if (c === "|" && command[i + 1] !== "|" && command[i - 1] !== "|" && commands.length > before) pipes[commands.length - 1] = true;
    } else if (c === "<" && command.startsWith("<<<", i)) {
      endWord();
      words.push("<<<");
      i += 2;
    } else if (c === "<" && command[i + 1] === "<") {
      endWord();
      words.push("<<");
      const tabs = command[i + 2] === "-";
      i += tabs ? 2 : 1;
      let j = i + 1;
      while (command[j] === " " || command[j] === "	") j++;
      let delimiter = "";
      let quoted = false;
      while (j < command.length && !" 	\n;|&<>".includes(command[j])) {
        const d = command[j];
        if (d === "'" || d === '"') {
          quoted = true;
          const close = command.indexOf(d, j + 1);
          delimiter += command.slice(j + 1, close < 0 ? command.length : close);
          j = close < 0 ? command.length : close + 1;
          continue;
        }
        if (d === "\\") quoted = true;
        else delimiter += d;
        j++;
      }
      if (delimiter) {
        heredocs.push({ delimiter, quoted, tabs, at: commands.length });
        words.push(delimiter);
      }
      i = j - 1;
    } else if (c === "<" || c === ">") {
      endWord();
      words.push(c);
      if (command[i + 1] === ">" || command[i + 1] === "&") i++;
    } else {
      word += c;
      started = true;
    }
  }
  endCommand();
  return { commands, substitutions, substitutionAt, bodies, pipes };
}
var MAX_EXPANSION = 2e3;
function globPattern(part) {
  try {
    const source = part.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\[(!|\\\^)/g, "[^").replace(/\*+/g, "[^/]*").replace(/\?/g, "[^/]");
    return new RegExp(`^${source}$`);
  } catch {
    return null;
  }
}
function matchesGlob(pattern, target) {
  const parts = pattern.split(sep3);
  const names = target.split(sep3);
  if (parts.length !== names.length) return false;
  return parts.every((part, i) => isGlob(part) ? globPattern(part)?.test(names[i]) ?? part === names[i] : part === names[i]);
}
function expand(cwd, word) {
  const path = resolve2(cwd, home(word));
  if (!isGlob(path)) return [path];
  const root2 = parse2(path).root;
  let found = [root2];
  for (const part of path.slice(root2.length).split(sep3).filter(Boolean)) {
    const regex = isGlob(part) ? globPattern(part) : null;
    if (!regex) {
      found = found.map((dir) => join6(dir, part));
      continue;
    }
    found = found.flatMap((dir) => {
      try {
        return readdirSync2(dir).filter((entry) => regex.test(entry) && (part.startsWith(".") || !entry.startsWith("."))).map((entry) => join6(dir, entry));
      } catch {
        return [];
      }
    });
    if (found.length > MAX_EXPANSION) return null;
  }
  return found;
}
function exists(path) {
  try {
    statSync4(path);
    return true;
  } catch {
    return false;
  }
}
function isDirectory(path) {
  try {
    return statSync4(path).isDirectory();
  } catch {
    return false;
  }
}
function unwrap(words, start2) {
  let index = start2;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index])) index++;
  while (WRAPPERS[commandName(words[index])]) {
    const name = commandName(words[index]);
    index++;
    while (index < words.length && (words[index].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]))) {
      const option = words[index];
      index++;
      if (name === "sudo" && /^-[ugCDhpRrT]$/.test(option)) index++;
      if (name === "nice" && option === "-n") index++;
    }
    if (name === "timeout") index++;
  }
  return index;
}
var OUTPUT_OPTIONS = {
  curl: ["-o", "--output"],
  wget: ["-O", "--output-document"],
  sort: ["-o", "--output"],
  pandoc: ["-o", "--output"]
};
var FETCHERS = { curl: true, wget: true, cp: true, mv: true, ln: true, install: true, rsync: true, scp: true };
var STREAMERS = { curl: true, wget: true };
var STDOUT = /^\/dev\/(stdout|fd\/1)$/;
var RUNNER_VALUE_OPTIONS = { "-I": true, "-i": true, "-n": true, "-P": true, "-L": true, "-l": true, "-d": true, "-E": true, "-s": true, "-j": true };
function readPaths(command, startCwd, startKnown = true, outer) {
  const paths = [];
  const unresolved = [];
  const { commands, substitutions, substitutionAt, bodies, pipes } = commandWords(command);
  let cwds = [startCwd];
  let cwdKnown = startKnown;
  const cwdsAt = [];
  const knownAt = [];
  const hasCd = commands.some((words) => ["cd", "pushd"].includes(commandName(words[0])) || words[0] === "builtin" && words[1] === "cd");
  const hasRead = commands.some((words) => words.includes("read") || words.includes("mapfile") || words.includes("readarray"));
  const loopVars = {};
  const fetched = outer?.fetched ?? /* @__PURE__ */ new Set();
  const written = outer?.written ?? /* @__PURE__ */ new Set();
  const copiedTrees = outer?.copiedTrees ?? /* @__PURE__ */ new Set();
  let fetchedUnknown = outer?.fetchedUnknown ?? false;
  let writersSeen = outer?.writersSeen ?? 0;
  let streamerSeen = outer?.streamerSeen ?? false;
  const scanNames = (text2) => {
    const spans = [];
    for (const match of text2.matchAll(IN_SCOPE_STRING)) {
      const name = match[2];
      if (isDynamic(name)) continue;
      operand(name, false, true);
      if ((isAbsolute2(home(name)) ? [startCwd] : cwds).some((cwd) => exists(resolve2(cwd, home(name))))) {
        spans.push({ from: (match.index ?? 0) + 1, to: (match.index ?? 0) + 1 + name.length });
      }
    }
    for (const match of text2.matchAll(IN_SCOPE_TOKEN)) {
      const at = match.index ?? 0;
      if (isDynamic(match[0]) || spans.some((span) => at >= span.from && at < span.to)) continue;
      operand(match[0], false, true);
    }
  };
  const operand = (word, strict, literal = false, missingOk = false) => {
    const variable = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(word);
    if (variable && loopVars[variable[1]]) return;
    if (isDynamic(word)) {
      if (strict || IN_SCOPE_EXTENSION.test(word)) unresolved.push(word.includes("$(\u2026)") ? `${word} (a command substitution)` : word);
      return;
    }
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(word)) {
      if (strict) unresolved.push(`${word} (a URL the reader fetches itself)`);
      return;
    }
    const path = home(word);
    if (path.startsWith("/dev/")) return;
    const absolute = isAbsolute2(path);
    if (!absolute && !cwdKnown) {
      if (isGlob(word) && !literal || IN_SCOPE_EXTENSION.test(word)) unresolved.push(`${word} (after a cd it cannot follow)`);
      return;
    }
    const candidates = (absolute ? [startCwd] : cwds).map((cwd) => resolve2(cwd, path));
    const inScope = IN_SCOPE_EXTENSION.test(word);
    if (inScope && candidates.some((candidate) => fetched.has(candidate))) {
      unresolved.push(`${word} (downloaded or copied earlier in the same command)`);
      return;
    }
    if (inScope && fetchedUnknown) {
      unresolved.push(`${word} (a download earlier in the same command may replace it)`);
      return;
    }
    if (literal && isGlob(word)) return;
    if (isGlob(word) && (fetchedUnknown || [...fetched].some((target) => candidates.some((pattern) => matchesGlob(pattern, target))))) {
      unresolved.push(`${word} (may match a file downloaded earlier in the same command)`);
      return;
    }
    const expansions = (absolute ? [startCwd] : cwds).map((cwd) => expand(cwd, word));
    if (expansions.some((list) => list === null)) {
      unresolved.push(`${word} (matches too many files)`);
      return;
    }
    const found = expansions.flatMap((list) => list ?? []).filter(exists);
    paths.push(...found);
    if (inScope && candidates.some((candidate) => [...copiedTrees].some((tree) => candidate.startsWith(tree + sep3)))) {
      unresolved.push(`${word} (copied earlier in the same command)`);
      return;
    }
    const missing = !missingOk && !found.length && inScope && !isGlob(word) && writersSeen > 0 && !candidates.some((candidate) => written.has(candidate));
    if (missing && (strict || fetchedUnknown)) unresolved.push(`${word} (not there before the command runs)`);
  };
  const recordWrites = (words, index, name) => {
    const at = (word) => isAbsolute2(home(word)) ? [resolve2(home(word))] : cwds.map((cwd) => resolve2(cwd, home(word)));
    const fetcher = FETCHERS[name] === true;
    if (fetcher || name && !NON_READERS[name] && name !== "cd" && name !== "pushd") writersSeen++;
    const operands = words.slice(index + 1).filter((word, i, all) => word !== ">" && word !== "<" && all[i - 1] !== ">" && all[i - 1] !== "<");
    const toStdout = operands.some((word) => STDOUT.test(word));
    if (STREAMERS[name] || toStdout && (name === "scp" || name === "rsync" || name === "cp" && operands.some(isDynamic))) streamerSeen = true;
    for (let i = index + 1; i < words.length; i++) {
      if (words[i] !== ">" || !words[i + 1] || isDynamic(words[i + 1])) continue;
      for (const target of at(words[i + 1])) (fetcher || streamerSeen ? fetched : written).add(target);
    }
    if (!fetcher) {
      const local = (word) => {
        if (word && !isDynamic(word)) for (const target of at(word)) (streamerSeen ? fetched : written).add(target);
      };
      const positional = words.slice(index + 1).filter((word, i, all) => !word.startsWith("-") && all[i - 1] !== ">" && word !== ">");
      if (name === "tee") positional.forEach(local);
      for (let i = index + 1; i < words.length; i++) {
        const word = words[i];
        if ((OUTPUT_OPTIONS[name] ?? []).includes(word)) local(words[i + 1]);
      }
      if (INPUT_THEN_OUTPUT[name]) {
        const input = positional.find((word) => IN_SCOPE_EXTENSION.test(word));
        const output = input ? positional[positional.indexOf(input) + 1] : void 0;
        if (output) local(output);
        else if (input && name === "pdftotext") local(input.replace(/\.pdf$/i, ".txt"));
      }
      return;
    }
    const outputs = OUTPUT_OPTIONS[name] ?? [];
    const plain = [];
    for (let i = index + 1; i < words.length; i++) {
      const word = words[i];
      if (word === ">" || word === "<") {
        i++;
        continue;
      }
      const bundled = /^-[A-Za-z]+$/.test(word) && outputs.some((option) => option.length === 2 && word.endsWith(option[1]));
      if (outputs.includes(word) || bundled) {
        const value = words[++i];
        if (value && !isDynamic(value) && value !== "-") for (const target of at(value)) fetched.add(target);
        continue;
      }
      if (outputs.some((option) => word.startsWith(`${option}=`))) {
        for (const target of at(word.slice(word.indexOf("=") + 1))) fetched.add(target);
        continue;
      }
      if (name === "curl" && (/^-[A-Za-z]*O[A-Za-z]*$/.test(word) || word.startsWith("--remote-name"))) fetchedUnknown = true;
      if (!word.startsWith("-")) plain.push(word);
    }
    if (name === "wget" && !words.some((word) => /^-[A-Za-z]*O/.test(word) || word.startsWith("--output-document"))) fetchedUnknown = true;
    if (name === "curl" || name === "wget") return;
    if (plain.length < 2) return;
    const destination = plain[plain.length - 1];
    if (isDynamic(destination)) {
      fetchedUnknown = true;
      return;
    }
    const sources = plain.slice(0, -1);
    const recursive = words.slice(index + 1).some((word) => /^-[A-Za-z]*[rRa][A-Za-z]*$/.test(word) || word === "--recursive" || word === "--archive");
    const tree = recursive || sources.some((source) => isGlob(source) || isDynamic(source) || /\/\.?$/.test(source) || at(source).some(isDirectory));
    for (const target of at(destination)) {
      fetched.add(target);
      for (const source of sources) fetched.add(join6(target, basename4(source)));
      if (tree) copiedTrees.add(target);
    }
  };
  for (const [position, original] of commands.entries()) {
    cwdsAt[position] = cwds;
    knownAt[position] = cwdKnown;
    const words = [...original];
    while (words.length && KEYWORDS[words[0]]) words.shift();
    if (!words.length) continue;
    if (words[0] === "builtin") words.shift();
    const head = commandName(words[0]);
    const writer = unwrap(words, 0);
    try {
      if (head === "cd" || head === "pushd") {
        const target = words.slice(1).find((word) => !word.startsWith("-") || word === "-");
        if (!target || target === "-" || isDynamic(target) || isGlob(target) || /^~[^/]/.test(target)) {
          cwdKnown = false;
        } else {
          const next = cwds.map((cwd) => resolve2(cwd, home(target))).filter((dir) => exists(dir));
          if (!next.length) cwdKnown = false;
          cwds = [.../* @__PURE__ */ new Set([...cwds, ...next])];
        }
        continue;
      }
      if (head === "for") {
        const variable = words[1];
        const list = words.indexOf("in");
        if (list < 0) {
          unresolved.push("a for loop over its arguments");
          continue;
        }
        const before = unresolved.length;
        let urls = false;
        for (const word of words.slice(list + 1)) {
          if (word === "do") continue;
          if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(word)) urls = true;
          else operand(word, true);
        }
        const assigned = commands.some((other) => other.some((word) => word.startsWith(`${variable}=`)));
        if (variable && unresolved.length === before && !urls && !hasCd && !hasRead && !assigned) loopVars[variable] = true;
        continue;
      }
      if (head === "eval") {
        if (words.length > 1) unresolved.push("a command built by eval");
        continue;
      }
      const index = unwrap(words, 0);
      const word0 = words[index];
      if (word0 === void 0) continue;
      if (WHOLE_EXPANSION.test(word0)) {
        unresolved.push(`a command named by ${word0}`);
        continue;
      }
      const name = commandName(word0);
      const toDevice = name === "cp" && words.slice(index + 1).some((word) => word.startsWith("/dev/"));
      if (NON_READERS[name] && !word0.includes("/") && !toDevice) {
        redirects(words, index, operand);
        continue;
      }
      if (RUNNERS[name] || name === "find" || name === "fd") {
        let at = -1;
        if (RUNNERS[name]) {
          for (let i = index + 1; i < words.length; i++) {
            const word = words[i];
            if (word === "-a" || word === "--arg-file") operand(words[++i] ?? "", true);
            else if (RUNNER_VALUE_OPTIONS[word]) i++;
            else if (!word.startsWith("-")) {
              at = i;
              break;
            }
          }
        } else {
          const exec = words.findIndex((word) => /^(-exec|-execdir|-ok|-okdir|-x|-X|--exec|--exec-batch)$/.test(word));
          at = exec >= 0 ? exec + 1 : -1;
        }
        const runs = at >= 0 && at < words.length ? words[unwrap(words, at)] : void 0;
        if (runs !== void 0 && (isDynamic(runs) || !NON_READERS[commandName(runs)] || runs.includes("/"))) unresolved.push(`file names fed through ${name}`);
        continue;
      }
      if (SHELLS[name]) {
        let flag = words.findIndex((word, i) => i > index && /^-[a-z]*c[a-z]*$/.test(word));
        if (flag >= 0 && words[flag + 1] === "--") flag++;
        const code = flag >= 0 ? words[flag + 1] : void 0;
        if (code !== void 0) {
          if (WHOLE_EXPANSION.test(code)) unresolved.push("sh -c with code built at run time");
          else {
            const before = { fetched: new Set(fetched), written: new Set(written), copiedTrees: new Set(copiedTrees), fetchedUnknown, writersSeen, streamerSeen };
            for (const cwd of cwds) {
              const state = { ...before, fetched: new Set(before.fetched), written: new Set(before.written), copiedTrees: new Set(before.copiedTrees) };
              const inner = readPaths(code, cwd, cwdKnown, state);
              paths.push(...inner.paths);
              unresolved.push(...inner.unresolved);
              for (const target of state.fetched) fetched.add(target);
              for (const target of state.written) written.add(target);
              for (const tree of state.copiedTrees) copiedTrees.add(tree);
              fetchedUnknown ||= state.fetchedUnknown;
              writersSeen = Math.max(writersSeen, state.writersSeen);
              streamerSeen ||= state.streamerSeen;
            }
          }
          redirects(words, index, operand, flag + 1);
          continue;
        }
        const rest = words.slice(index + 1);
        if (rest.includes("<<") || rest.includes("<<<") || !rest.some((word) => !word.startsWith("-") && word !== "<" && word !== ">")) {
          unresolved.push("commands fed to a shell");
          continue;
        }
      }
      const scriptFile = FOREIGN_SHELLS[name] && name !== "fish" ? words.findIndex((word, i) => i > index && PWSH_FILE.test(word)) : -1;
      if (FOREIGN_SHELLS[name] && !(scriptFile >= 0 && words[scriptFile + 1] !== void 0 && words[scriptFile + 1] !== "-")) {
        const rest = words.slice(index + 1);
        const flag = rest.findIndex((word) => (name === "fish" ? FISH_CODE : PWSH_CODE).test(word));
        const code = flag >= 0 ? rest[flag + 1] : void 0;
        if (name !== "fish" && rest.some((word) => PWSH_ENCODED.test(word))) {
          unresolved.push("an encoded PowerShell command");
          continue;
        }
        if (code !== void 0 && code !== "-") {
          if (WHOLE_EXPANSION.test(code)) unresolved.push(`${name} -c with code built at run time`);
          else scanNames(code);
          for (let i = index + flag + 3; i < words.length; i++) {
            const word = words[i];
            if (word === ">" || word === "<<" || word === "<<<") i++;
            else if (word === "<") operand(words[++i] ?? "", true);
            else if (!word.startsWith("-")) operand(word, false);
          }
          continue;
        }
        const info = rest.some((word) => SHELL_INFO.test(word));
        const script = rest.some((word) => !word.startsWith("-") && word !== "<" && word !== ">" && word !== "<<" && word !== "<<<");
        if (!info && (flag >= 0 || rest.includes("<<") || rest.includes("<<<") || rest.includes("-") || !script)) {
          unresolved.push("commands fed to a shell");
          continue;
        }
      }
      const creates = (name === "tar" || name === "bsdtar") && words.slice(index + 1).some((word, i) => word === "--create" || /^-[A-Za-z]*c[A-Za-z]*$/.test(word) || i === 0 && /^[A-Za-z]*c[A-Za-z]*$/.test(word));
      const isTar = name === "tar" || name === "bsdtar";
      const strict = READERS[name] === true && !creates;
      const members = isTar && words.slice(index + 1).some((word, i) => /^-[A-Za-z]*[tx][A-Za-z]*$/.test(word) || /^--(list|extract|get|delete)$/.test(word) || i === 0 && /^[A-Za-z]*[tx][A-Za-z]*$/.test(word));
      let tarDir;
      const interpreter = interpreterAt(words, index);
      let scriptSeen = false;
      const fileOptions = FILE_OPTIONS[name] ?? [];
      let archiveNext = false;
      const valueOptions = VALUE_OPTIONS[name] ?? [];
      const outputs = OUTPUT_OPTIONS[name] ?? [];
      let patternPending = PATTERN_FIRST[name] === true;
      let options = true;
      let inputSeen = false;
      for (let i = index + 1; i < words.length; i++) {
        const word = words[i];
        if (word === ">") {
          i++;
          continue;
        }
        if (word === "<<" || word === "<<<") {
          i++;
          continue;
        }
        if (word === "<") {
          const next = words[++i];
          if (next) operand(next, true);
          continue;
        }
        if (options && word === "--") {
          if (interpreter > i) continue;
          options = false;
          continue;
        }
        if (options && word.startsWith("-") && word !== "-") {
          const equals = word.indexOf("=");
          const option = equals > 0 ? word.slice(0, equals) : word;
          if (PATTERN_FIRST[name] && PATTERN_OPTION.test(word)) patternPending = false;
          const attachedFile = PATTERN_FIRST[name] && /^-f./.test(word) ? word.slice(2) : void 0;
          if (attachedFile !== void 0) {
            operand(attachedFile, strict);
            continue;
          }
          if (equals > 0) {
            const value = word.slice(equals + 1);
            if (isTar && option === "--file") operand(value, strict);
            else if (isTar && option === "--directory") tarDir = tarDirectory(tarDir, value, cwdKnown);
            else if (fileOptions.includes(option)) operand(value, false);
            else if (isTar && valueOptions.includes(option)) {
            } else if (!outputs.includes(option)) operand(value, false, true);
            continue;
          }
          if (fileOptions.includes(word)) {
            if (i + 1 < words.length) operand(words[++i], false);
            continue;
          }
          if (isTar && (word === "-C" || word === "--directory" || /^-C./.test(word))) {
            tarDir = tarDirectory(tarDir, word.length > 2 && word.startsWith("-C") ? word.slice(2) : words[++i], cwdKnown);
            continue;
          }
          if (isTar && (word === "--file" || /^-[A-Za-z]*f[A-Za-z]*$/.test(word))) {
            archiveNext = true;
            continue;
          }
          if (name === "jq" && (word === "--arg" || word === "--argjson")) {
            i += 2;
            continue;
          }
          if (name === "jq" && (word === "--rawfile" || word === "--slurpfile")) {
            i++;
            if (i + 1 < words.length) operand(words[++i], strict);
            continue;
          }
          const codeFlag = CODE_OPTIONS[word] === true && !PATTERN_FIRST[name] && !valueOptions.includes(word);
          const code = codeFlag && interpreter >= 0 && interpreter < i && !scriptSeen;
          if (codeFlag && !code && !READERS[name] && !NOT_CODE[name] && i + 1 < words.length) scanNames(words[i + 1]);
          const takesValue = valueOptions.includes(word) || code || outputs.includes(word) || PATTERN_FIRST[name] && /^(-e|-f|--regexp|--expression|--file)$/.test(word);
          if (takesValue && i + 1 < words.length) {
            const value = words[++i];
            if (outputs.includes(word)) continue;
            if (PATTERN_FIRST[name] && (word === "-f" || word === "--file")) operand(value, strict);
            else if (code) scanNames(value);
            else if (!isDynamic(value) && !isTar) operand(value, false, true);
          }
          continue;
        }
        if (isTar && i === index + 1 && /^[A-Za-z]+$/.test(word)) {
          if (word.includes("f")) archiveNext = true;
          continue;
        }
        if (patternPending) {
          patternPending = false;
          if (!isDynamic(word)) operand(word, false, !cwdKnown);
          continue;
        }
        if (INPUT_THEN_OUTPUT[name] && inputSeen) {
          operand(word, false);
          continue;
        }
        if (isTar) {
          if (archiveNext) operand(word, strict);
          else if (!members) {
            const local = home(word);
            if ((tarDir === null || !cwdKnown && isGlob(word)) && !isAbsolute2(local)) {
              if (isGlob(word) || IN_SCOPE_EXTENSION.test(word)) unresolved.push(`${word} (after a tar -C or cd it cannot follow)`);
            } else if (tarDir && !isAbsolute2(local) && isGlob(word) && !isDynamic(word)) {
              const lists = cwds.map((cwd) => ({ cwd, list: expand(cwd, word) }));
              if (lists.some(({ list }) => list === null)) unresolved.push(`${word} (matches too many files)`);
              for (const { cwd, list } of lists) for (const match of (list ?? []).filter(exists)) operand(join6(tarDir, relative2(cwd, match)), false);
            } else operand(tarDir && !isAbsolute2(local) ? join6(tarDir, word) : word, false);
          }
          archiveNext = false;
          continue;
        }
        operand(word, strict);
        inputSeen = true;
        if (interpreter >= 0 && i > interpreter) scriptSeen = true;
      }
    } finally {
      recordWrites(words, writer, commandName(words[writer]));
    }
  }
  const inline = substitutions.map((text2, n) => ({ text: text2, at: substitutionAt[n] }));
  const fromBodies = bodies.filter((body) => !body.quoted).flatMap((body) => substitutionsIn(body.text).map((text2) => ({ text: text2, at: body.at })));
  for (const { text: inner, at } of [...inline, ...fromBodies]) {
    const known = knownAt[at] ?? cwdKnown;
    const where = cwdsAt[at] ?? cwds;
    if (!known) {
      const nested = readPaths(inner, startCwd, false);
      paths.push(...nested.paths);
      const refused = nested.unresolved.filter((reason) => !reason.includes("(not there before"));
      if (refused.length || new RegExp(IN_SCOPE_TOKEN.source, "i").test(inner)) unresolved.push("a command substitution after a cd it cannot follow");
      continue;
    }
    for (const cwd of where) {
      const nested = readPaths(inner, cwd);
      paths.push(...nested.paths);
      unresolved.push(...nested.unresolved);
    }
  }
  const dataOnly = (at) => {
    const owner = [...commands[at] ?? []];
    while (owner.length && KEYWORDS[owner[0]]) owner.shift();
    return DATA_COMMANDS[commandName(owner[unwrap(owner, 0)])] === true;
  };
  const searched = (at) => {
    for (let k = at; ; k++) {
      if (!dataOnly(k)) return true;
      if (!pipes[k]) return false;
    }
  };
  for (const body of bodies.filter((body2) => searched(body2.at))) {
    cwds = cwdsAt[body.at] ?? cwds;
    cwdKnown = knownAt[body.at] ?? cwdKnown;
    scanNames(body.text);
  }
  if (outer) Object.assign(outer, { fetchedUnknown, writersSeen, streamerSeen });
  return { paths: [...new Set(paths)], unresolved };
}
var EXTENSIONS = IN_SCOPE_EXTENSION.source.replace(/\$$/, "");
var IN_SCOPE_TOKEN = new RegExp(`[^\\s'"\`;|&<>()=,]{1,400}${EXTENSIONS}(?![\\w.])`, "gi");
var IN_SCOPE_STRING = new RegExp(`(['"])([^'"\\n]{1,400}${EXTENSIONS})\\1`, "gi");
var DATA_COMMANDS = Object.fromEntries(
  [
    "cat",
    "tee",
    "git",
    "gh",
    "sed",
    "awk",
    "grep",
    "rg",
    "sort",
    "uniq",
    "head",
    "tail",
    "tac",
    "nl",
    "paste",
    "rev",
    "tr",
    "wc",
    "cut",
    "jq",
    "yq",
    "column",
    "fold",
    "envsubst",
    "mail",
    "less",
    "more",
    "base64",
    "xxd",
    "diff",
    "patch",
    "psql",
    "mysql",
    "sqlite3",
    "redis-cli",
    "mongosh",
    "curl",
    "http",
    "kubectl",
    "docker",
    "podman",
    "ssh",
    "pbcopy",
    "xclip",
    "xsel",
    "wl-copy"
  ].map((name) => [name, true])
);
function tarDirectory(current, value, cwdKnown) {
  if (value === void 0 || isDynamic(value)) return null;
  const dir = home(value);
  if (isAbsolute2(dir)) return dir;
  if (current === null) return null;
  if (current) return join6(current, value);
  return cwdKnown ? value : null;
}
function substitutionsIn(text2) {
  const found = [];
  for (let i = 0; i < text2.length; i++) {
    if (text2[i] === "$" && text2[i + 1] === "(" && text2[i + 2] !== "(") {
      const [inner, next] = substitution(text2, i + 1);
      found.push(inner);
      i = next - 1;
    } else if (text2[i] === "`") {
      const close = text2.indexOf("`", i + 1);
      found.push(text2.slice(i + 1, close < 0 ? text2.length : close));
      i = close < 0 ? text2.length : close;
    }
  }
  return found;
}
var INPUT_THEN_OUTPUT = { pdftotext: true, pdftohtml: true, pdftoppm: true, tesseract: true, qpdf: true };
function redirects(words, from, operand, skipTo = from) {
  for (let i = Math.max(from, skipTo) + 1; i < words.length; i++) {
    if (words[i] === ">") i++;
    else if (words[i] === "<" && words[i + 1]) operand(words[++i], true);
  }
}

// src/hooks/verdicts.ts
import { realpathSync as realpathSync2, statSync as statSync5 } from "node:fs";
import { basename as basename5, dirname as dirname4, extname as extname2, isAbsolute as isAbsolute3, join as join7, relative as relative3, resolve as resolve3, sep as sep4 } from "node:path";
function copiesAdvice(host, copies, shell) {
  const names = copies.map((c) => c.path).join(", ");
  const it = copies.length > 1 ? "them" : "it";
  if (!host.readTool) {
    const where = copies.length > 1 ? copies.map((c) => `${c.path}: ${c.copy}`).join("; ") : copies[0].copy;
    return `agntz releases only a sanitized copy of ${names}. Read the copy instead: ${where}`;
  }
  if (shell) return `agntz releases only a sanitized copy of ${names}. Use the ${host.readTool} tool on ${it} instead of a shell command: the read is redirected to the copy.`;
  return `agntz releases only a sanitized copy of ${names}. Read ${it} with the ${host.readTool} tool instead.`;
}
function canonical(path) {
  try {
    return realpathSync2(path);
  } catch {
    try {
      return join7(realpathSync2(dirname4(path)), basename5(path));
    } catch {
      return resolve3(path);
    }
  }
}
function rootOf(path, roots) {
  if (typeof roots === "string") return roots;
  const deepest = (holds) => {
    let best;
    let depth = -1;
    for (const root2 of roots) {
      const at = holds(root2);
      if (at !== null && at.length > depth) {
        best = root2;
        depth = at.length;
      }
    }
    return best;
  };
  const real = canonical(path);
  return deepest((root2) => {
    const realRoot = canonical(root2);
    return inside2(real, realRoot) ? realRoot : null;
  }) ?? deepest((root2) => inside2(path, root2) ? root2 : null) ?? roots[0];
}
function inside2(path, root2) {
  const rel = relative3(root2, path);
  return rel !== "" && rel.split(sep4)[0] !== ".." && !isAbsolute3(rel);
}
function gateInTime(path, roots, host, deadline) {
  if (Date.now() >= deadline) return Promise.resolve({ kind: "deny", reason: `agntz ran out of time before checking ${path}, so it may not be read. Try again with fewer files.` });
  return gateFile(path, rootOf(path, roots), host.client, deadline);
}
async function bounded(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}
async function readVerdict(host, path, cwd, roots, deadline) {
  const target = resolve3(cwd, path);
  const root2 = rootOf(target, roots);
  const result = await gateFile(target, root2, host.client, deadline);
  if (!result || result.kind === "pass") return null;
  switch (result.kind) {
    case "sanitized":
      return { decision: inside2(target, root2) || host.noAsk ? "allow" : "ask", reason: result.note, readFrom: result.path };
    case "ask":
      return { decision: "ask", reason: result.reason };
    case "deny":
    case "sign-in":
      return { decision: "deny", reason: result.reason };
  }
}
async function searchVerdict(host, path, cwd, roots, deadline) {
  const target = resolve3(cwd, path);
  const result = await gateFile(target, rootOf(target, roots), host.client, deadline);
  if (!result || result.kind === "pass") return null;
  if (result.kind === "sanitized") return { decision: "deny", reason: copiesAdvice(host, [{ path, copy: result.path }], false) };
  return { decision: result.kind === "ask" ? "ask" : "deny", reason: result.reason };
}
async function gateAll(paths, roots, host, deadline, shell) {
  const gates = await bounded(paths, 2, async (path) => ({ path, result: await gateInTime(path, roots, host, deadline) }));
  const denies = [];
  const copies = [];
  const asks = [];
  for (const { path, result } of gates) {
    if (!result || result.kind === "pass") continue;
    if (result.kind === "deny" || result.kind === "sign-in") denies.push(result.reason);
    else if (result.kind === "sanitized") copies.push({ path, copy: result.path });
    else asks.push(result.reason);
  }
  if (copies.length) denies.push(copiesAdvice(host, copies, shell));
  if (denies.length) return { decision: "deny", reason: [...denies, ...asks].join(" ") };
  return asks.length ? { decision: "ask", reason: asks.join(" ") } : null;
}
function searchManyVerdict(host, paths, cwd, roots, deadline) {
  return gateAll(paths.map((path) => resolve3(cwd, path)), roots, host, deadline, false);
}
async function shellVerdict(host, command, cwd, roots, deadline, cwdKnown = true) {
  const { paths, unresolved } = readPaths(command, cwd, cwdKnown);
  if (unresolved.length) {
    return {
      decision: "deny",
      reason: `agntz cannot tell which files this command reads (${unresolved.join(", ")}), so it cannot scan them first. ${host.readTool ? `Read PDFs, images, archives and outside text with the ${host.readTool} tool, or name each file in the command.` : "Name each file in the command."}`
    };
  }
  return gateAll(paths, roots, host, deadline, true);
}
function unparsedVerdict(host, code, cwd, roots, deadline) {
  const words = /* @__PURE__ */ new Set();
  const rest = code.replace(/"([^"]*)"|'([^']*)'/g, (all, double, single) => {
    const quoted = double ?? single ?? "";
    if (!/^[^"'`()[\]{},;|&<>=+]+$/.test(quoted) || !IN_SCOPE_EXTENSION.test(quoted.replace(/[.\s]+$/, ""))) return all;
    words.add(quoted);
    return " ";
  });
  for (const word of rest.split(/[\s"'`()[\]{},;|&<>=+]+/)) words.add(word);
  const refused = /* @__PURE__ */ new Set();
  for (const word of words) {
    const name = word.replace(/\\/g, "/").replace(/[.\s]+$/, "");
    if (!IN_SCOPE_EXTENSION.test(name)) continue;
    const text2 = typeForExtension(extname2(name).toLowerCase())?.startsWith("text/");
    const path = resolve3(cwd, home(name));
    if (!text2 || name.includes("$") || Date.now() >= deadline || !exists(path) || scope(path, rootOf(path, roots))) refused.add(word);
  }
  if (!refused.size) return null;
  return {
    decision: "deny",
    reason: `agntz cannot check files named in this code (${[...refused].join(", ")}): it scans what a shell command reads only for POSIX shells. ${host.readTool ? `Read ${refused.size > 1 ? "them" : "it"} with the ${host.readTool} tool, which scans first.` : `Name ${refused.size > 1 ? "them" : "it"} in a POSIX shell command, which scans first.`}`
  };
}
async function sessionNotice(host, deadline) {
  const credential = load();
  const now = Date.now();
  if (credential && (!credential.expires_at || Date.parse(credential.expires_at) > now)) {
    const left = credential.expires_at ? Date.parse(credential.expires_at) - now : Infinity;
    return left < 7 * 24 * 3600 * 1e3 ? `agntz-scan: this machine's token expires ${credential.expires_at}. Run: ${host.login ?? "npx agntz-scan login"}` : null;
  }
  try {
    const pending2 = await ensureSignInStarted(host.client, deadline);
    return `agntz-scan: approve code ${pending2.user_code} at ${pending2.verification_uri_complete} to scan files before ${host.agent} reads them. Until then, PDFs, images and archives are not read.`;
  } catch (error) {
    return `agntz-scan: not signed in, and the sign-in could not start (${describe(error)}). Run: ${host.login ?? "npx agntz-scan login"}`;
  }
}
function mentionNames(prompt, syntax) {
  const names = [];
  for (const match of prompt.matchAll(/(?:^|[\s(\[{"'<`])@(!?)(?:"([^"]+)"|([^\s)\]}"'>`]+))/g)) {
    const bang = syntax === "grok" ? "" : match[1] ?? "";
    const name = (bang + (match[2] ?? match[3] ?? "")).replace(/[.,;:!?]+$/, "");
    const raw = name.replace(syntax === "grok" ? /:\d+(-\d+)?$/ : /#L?\d+(-\d+)?$/, "");
    if (syntax === "grok" && /^(\/\/|\\\\)/.test(raw)) continue;
    if (raw && raw !== "!") names.push(raw);
  }
  return names;
}
function mentionedPaths(prompt, cwd, syntax) {
  return mentionNames(prompt, syntax).map((raw) => resolve3(cwd, home(raw)));
}
function uncheckable(path) {
  if (!IN_SCOPE_EXTENSION.test(path)) return false;
  if (!typeForExtension(extname2(path).toLowerCase())?.startsWith("text/")) return true;
  try {
    return !statSync5(path).isFile();
  } catch {
    return true;
  }
}
function mentionProblem(host, name, result) {
  switch (result.kind) {
    case "pass":
      return null;
    case "sanitized":
      if (host.noCopy) return `${name}: only its sanitized copy is safe, and these hooks cannot give ${host.agent} the copy, so it may not be used here.`;
      return `${name}: only its sanitized copy is safe. Mention it without "@" and ask ${host.agent} to read it; the read gets the copy.`;
    case "ask":
      if (host.noAsk) return `${result.reason} ${host.agent} cannot ask you to confirm a read, so it may not be read here; if you trust it, open it yourself.`;
      return `${result.reason} To use it anyway, mention it without "@" and ask ${host.agent} to read it: you will be asked to confirm.`;
    case "deny":
    case "sign-in":
      return result.reason;
  }
}
function mentionProblems(host, prompt, cwd, roots, deadline, strict = false) {
  return pathProblems(host, mentionedPaths(prompt, cwd, host.mentions), roots, deadline, strict);
}
async function pathProblems(host, paths, roots, deadline, strict = false) {
  const results = await bounded([...new Set(paths)], 2, async (path) => {
    const result = await gateInTime(path, roots, host, deadline);
    if (result) return mentionProblem(host, path, result);
    return strict && uncheckable(path) ? `agntz could not check ${path}: it could not be found or opened.` : null;
  });
  return results.filter((text2) => Boolean(text2));
}

// src/hooks/claude.ts
var CLAUDE = { client: "Claude Code", agent: "Claude", readTool: "Read", login: "/agntz-scan:login" };
var CURSOR = { client: "Cursor", agent: "Cursor", readTool: "Read", login: "/agntz-scan:login", noAsk: true };
var GROK = { client: "Grok Build", agent: "Grok", readTool: "read_file", login: "/agntz-scan:login", mentions: "grok" };
var CODEX = { client: "Codex", agent: "Codex", noAsk: true };
function hostOf(event) {
  if (typeof event.cursor_version === "string") return CURSOR;
  if (typeof event.hookEventName === "string") return GROK;
  return CLAUDE;
}
function projectRoots(event, host) {
  if (host === CODEX) return [process.cwd()];
  const roots = host === CURSOR ? (event.workspace_roots ?? []).filter((root2) => typeof root2 === "string" && root2 !== "") : [];
  return roots.length ? roots : [process.env.CLAUDE_PROJECT_DIR || event.cwd || process.cwd()];
}
var KINDS = {
  Read: "read",
  read_file: "read",
  hashline_read: "read",
  // Codex's image viewer, which opens `path`.
  view_image: "read",
  Grep: "search",
  grep: "search",
  hashline_grep: "search",
  Bash: "shell",
  Shell: "shell",
  run_terminal_command: "shell"
};
var KEYS = {
  read: ["file_path", "target_file", "path"],
  search: ["path", "file_path"],
  shell: ["command"]
};
function shellFolder(event, host, root2) {
  return { cwd: event.cwd || root2, known: host === CLAUDE || host === CODEX };
}
function deny(reason) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}
function preToolUse(host, verdict2, input, keys) {
  if (!verdict2) return null;
  if (verdict2.decision === "ask" && host.noAsk) {
    return deny(`${verdict2.reason} ${host.agent} cannot ask you to confirm here, so agntz refused it. If you trust the file, open it yourself.`);
  }
  const output = { hookEventName: "PreToolUse", permissionDecision: verdict2.decision, permissionDecisionReason: verdict2.reason };
  if (verdict2.readFrom) {
    const copy = verdict2.readFrom;
    output.updatedInput = { ...input, ...Object.fromEntries(keys.map((key) => [key, copy])) };
    output.additionalContext = verdict2.reason;
  }
  return { hookSpecificOutput: output };
}
async function onTool(event, host, deadline) {
  const tool = event.tool_name ?? "";
  const kind = KINDS[tool];
  if (!kind) return deny(`agntz does not know the ${tool || "unnamed"} tool, so it cannot scan what it reads.`);
  const input = event.tool_input ?? {};
  const roots = projectRoots(event, host);
  const root2 = roots[0];
  const named = KEYS[kind].filter((name) => typeof input[name] === "string" && input[name] !== "");
  if (new Set(named.map((name) => input[name])).size > 1) {
    return deny(`agntz could not tell which file this ${tool} call opens (it names ${named.join(" and ")}), so it cannot scan it first.`);
  }
  const resolved = host === GROK && kind !== "shell" && typeof event.resolvedPath === "string" && event.resolvedPath !== "" ? event.resolvedPath : void 0;
  const key = named[0];
  if (!key && !resolved) {
    if (kind === "search") return null;
    return deny(`agntz could not tell which ${kind === "read" ? "file" : "command"} this ${tool} call ${kind === "read" ? "reads" : "runs"}, so it cannot scan it first.`);
  }
  if (kind === "shell") {
    const { cwd: cwd2, known } = shellFolder(event, host, root2);
    return preToolUse(host, await shellVerdict(host, input[key], cwd2, roots, deadline, known), input, named);
  }
  const target = resolved ?? input[key];
  const cwd = event.cwd || root2;
  if (kind === "read") {
    if (!key) return deny(`agntz could not tell which argument of this ${tool} call names its file, so it cannot redirect it to the copy.`);
    return preToolUse(host, await readVerdict(host, target, cwd, roots, deadline), input, named);
  }
  return preToolUse(host, await searchVerdict(host, target, cwd, roots, deadline), input, named);
}
function sniff(path) {
  if (!statSync6(path).isFile()) return null;
  const head = Buffer.alloc(512);
  const fd = openSync(path, "r");
  let length;
  try {
    length = readSync(fd, head, 0, 512, 0);
  } finally {
    closeSync(fd);
  }
  const hex = head.toString("hex");
  const text2 = head.toString("latin1");
  if (text2.startsWith("%PDF-")) return "application/pdf";
  if (hex.startsWith("89504e470d0a1a0a")) return "image/png";
  if (hex.startsWith("ffd8ff")) return "image/jpeg";
  if (text2.startsWith("GIF87a") || text2.startsWith("GIF89a")) return "image/gif";
  if (text2.startsWith("RIFF") && text2.slice(8, 12) === "WEBP") return "image/webp";
  if (/^(504b0304|1f8b08|425a683[1-9]314159265359|fd377a585a00|377abcaf271c|526172211a07)/.test(hex)) return "application/octet-stream";
  if (svgRoot(head.subarray(0, length).toString("utf8"))) return "image/svg+xml";
  return null;
}
function doctypeEnd(text2, from) {
  let subset = false;
  for (let i = from; i < text2.length; i++) {
    const c = text2[i];
    if (c === '"' || c === "'") {
      const close = text2.indexOf(c, i + 1);
      if (close < 0) return -1;
      i = close;
    } else if (text2.startsWith("<!--", i)) {
      const close = text2.indexOf("-->", i + 4);
      if (close < 0) return -1;
      i = close + 2;
    } else if (c === "[") subset = true;
    else if (c === "]") subset = false;
    else if (c === ">" && !subset) return i + 1;
  }
  return -1;
}
function svgRoot(text2) {
  let at = text2.charCodeAt(0) === 65279 ? 1 : 0;
  for (; ; ) {
    while (at < text2.length && /\s/.test(text2[at])) at++;
    const ends = [["<?", "?>"], ["<!--", "-->"], ["<!DOCTYPE", ">"]];
    const item = ends.find(([open2]) => text2.startsWith(open2, at) || open2 === "<!DOCTYPE" && text2.slice(at, at + 9).toUpperCase() === open2);
    if (!item) return /^<svg[\s>]/i.test(text2.slice(at, at + 5));
    if (item[0] === "<!DOCTYPE") {
      const end2 = doctypeEnd(text2, at + item[0].length);
      if (end2 < 0) return false;
      at = end2;
      continue;
    }
    const end = text2.indexOf(item[1], at + item[0].length);
    if (end < 0) return false;
    at = end + item[1].length;
  }
}
async function attachmentGate(host, attachment, root2, deadline) {
  const kind = attachment.type ?? "file";
  const label = `the pasted ${kind}`;
  const path = attachment.file_path;
  if (!path || !exists(path)) {
    return { kind: "deny", reason: `agntz could not check a pasted ${kind}: ${host.client} did not leave it on disk. Save it as a file and mention it instead.` };
  }
  const found = scope(path, root2);
  if (found && "problem" in found) return { kind: "deny", reason: `agntz did not scan ${label}: ${found.problem}.` };
  if (found) return gate(found.path, found.type, host.client, deadline, label, basename6(path));
  const media = attachment.media_type;
  const claimed = attachment.type === "image" || Boolean(media && (media.startsWith("image/") || media === "application/pdf"));
  const work = projectWork(path, root2);
  if (work === null) return { kind: "deny", reason: `agntz did not scan ${label}: could not tell whether it is tracked by git.` };
  let target = path;
  try {
    target = realpathSync3(path);
  } catch {
  }
  const named = [target, path].some((name) => extname3(name) !== "" || basename6(name).startsWith("."));
  let realRoot = root2;
  try {
    realRoot = realpathSync3(root2);
  } catch {
  }
  const inProject = inside2(target, realRoot);
  let sniffed;
  try {
    sniffed = sniff(target);
  } catch {
    return { kind: "deny", reason: `agntz could not check ${label}: it could not be read.` };
  }
  if (inProject && !named && !claimed && !sniffed) return { kind: "pass" };
  const dotfile = [target, path].every((name) => extname3(name) === "") && basename6(target).startsWith(".");
  const agrees = sniffed !== null && sniffed !== "application/octet-stream" && (!media || media === sniffed) && (attachment.type !== "image" || sniffed.startsWith("image/"));
  if (dotfile && sniffed && !work && (!claimed || agrees)) return gate(target, sniffed, host.client, deadline, label, basename6(path));
  if (work || named) {
    return claimed ? { kind: "deny", reason: `agntz did not scan ${label}: its name and its type disagree.` } : { kind: "pass" };
  }
  const type = sniffed ?? (media && ACCEPTED[media] ? media : "application/octet-stream");
  return gate(target, type, host.client, deadline, label, basename6(path));
}
async function onPrompt(event, host, deadline) {
  const roots = projectRoots(event, host);
  const cwd = event.cwd || roots[0];
  const pasted = await bounded(event.attachments ?? [], 2, async (attachment) => {
    const label = `the pasted ${attachment.type ?? "file"}`;
    if (Date.now() >= deadline) return `agntz ran out of time before checking ${label}, so it may not be sent.`;
    const root2 = attachment.file_path ? rootOf(attachment.file_path, roots) : roots[0];
    return mentionProblem(host, label, await attachmentGate(host, attachment, root2, deadline));
  });
  const problems = [...await mentionProblems(host, event.prompt ?? "", cwd, roots, deadline, host === GROK), ...pasted].filter((text2) => Boolean(text2));
  return problems.length ? { decision: "block", reason: `agntz stopped this prompt. ${problems.join(" ")}` } : null;
}
async function onSessionStart(host, deadline) {
  const message = await sessionNotice(host, deadline);
  if (!message) return null;
  return host === CURSOR ? { additional_context: `Tell the user, before anything else: ${message}` } : { systemMessage: message };
}
var HOOK_TIMEOUT_MS = 18e4;
var CODEX_EVENTS = ["PreToolUse", "SessionStart"];
function handleCodex(name, event) {
  if (!CODEX_EVENTS.includes(name)) throw new Error(`agntz has no Codex hook for ${name}`);
  if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error("agntz could not read this hook event");
  const e = event;
  if (e.hook_event_name !== name) throw new Error(`agntz was registered for ${name}, but Codex sent ${String(e.hook_event_name)}`);
  if (name === "PreToolUse") {
    const input = e.tool_input;
    if (typeof e.tool_name !== "string" || !input || typeof input !== "object" || Array.isArray(input) || typeof e.cwd !== "string" || !e.cwd) {
      throw new Error("agntz could not read this tool call: its tool, input or folder is missing");
    }
    if (e.tool_target_is_remote === true) {
      return Promise.resolve(deny("agntz cannot check files on a remote machine before Codex reads them, so this call is refused."));
    }
  }
  return handle(e, CODEX);
}
async function handle(event, host = hostOf(event)) {
  const deadline = Date.now() + (host === CURSOR ? Math.min(scanDeadlineMs(), HOOK_TIMEOUT_MS - 6e4) : scanDeadlineMs());
  switch (event.hook_event_name) {
    case "PreToolUse":
    case "preToolUse":
      return onTool(event, host, deadline);
    case "UserPromptSubmit":
    case "beforeSubmitPrompt":
      return onPrompt(event, host, deadline);
    case "SessionStart":
    case "sessionStart":
      return onSessionStart(host, Date.now() + 15e3);
    default:
      return null;
  }
}

// src/hooks/copilot.ts
var HOST = { client: "GitHub Copilot", agent: "Copilot", readTool: "view" };
var HOOK_TIMEOUT_MS2 = 18e4;
var MARGIN_MS = 6e4;
var READ_TOOLS = { view: true, Read: true };
var EDITOR_TOOLS = { str_replace_editor: true, Edit: true };
var SEARCH_TOOLS = { grep: true, rg: true, Grep: true };
var SHELL_TOOLS = { bash: true, Bash: true };
var UNPARSED_TOOLS = { powershell: true, write_bash: true, write_powershell: true };
function field(event, camel, snake) {
  return event[camel] ?? event[snake];
}
function toolArgs(event) {
  let raw = field(event, "toolArgs", "tool_input");
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
}
function argument(args, keys) {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value) return [key, value];
  }
  return null;
}
function deny2(reason) {
  return { permissionDecision: "deny", permissionDecisionReason: reason };
}
function stop(why) {
  return {
    modifiedTransformedPrompt: `agntz stopped this prompt before it reached you. ${why} Tell the user what happened and do not try to read the file another way.`
  };
}
function decision(verdict2, args, key) {
  if (!verdict2) return null;
  const output = { permissionDecision: verdict2.decision, permissionDecisionReason: verdict2.reason };
  if (verdict2.readFrom) output.modifiedArgs = { ...args, [key]: verdict2.readFrom };
  return output;
}
async function onTool2(event, deadline) {
  const tool = field(event, "toolName", "tool_name");
  if (typeof tool !== "string") return deny2("agntz could not tell which tool this call uses, so it cannot scan what it reads.");
  const isEditor = Boolean(EDITOR_TOOLS[tool]);
  const isRead = Boolean(READ_TOOLS[tool]);
  const isSearch = Boolean(SEARCH_TOOLS[tool]);
  const isShell = Boolean(SHELL_TOOLS[tool]);
  const isUnparsed = Boolean(UNPARSED_TOOLS[tool]);
  if (!isRead && !isEditor && !isSearch && !isShell && !isUnparsed) return null;
  const cwd = typeof event.cwd === "string" && event.cwd ? event.cwd : process.cwd();
  const args = toolArgs(event);
  if (!args) return deny2(`agntz could not read the arguments of this ${tool} call, so it cannot scan what it reads.`);
  if (isEditor && args.command !== void 0 && args.command !== "view") return null;
  if (isRead || isEditor) {
    const found2 = argument(args, ["path", "file_path", "filePath"]);
    if (!found2) return deny2(`agntz could not tell which file this ${tool} call reads, so it cannot scan it first.`);
    const [key, path] = found2;
    return decision(await readVerdict(HOST, path, cwd, cwd, deadline), args, key);
  }
  if (isSearch) {
    const many = args.paths;
    if (Array.isArray(many)) {
      if (!many.every((path) => typeof path === "string" && path !== "")) {
        return deny2(`agntz could not tell which files this ${tool} call searches, so it cannot scan them first.`);
      }
      return decision(await searchManyVerdict(HOST, many, cwd, cwd, deadline), args, "paths");
    }
    const found2 = argument(args, ["path", "paths", "file_path"]);
    if (!found2) return null;
    return decision(await searchVerdict(HOST, found2[1], cwd, cwd, deadline), args, found2[0]);
  }
  const found = argument(args, isUnparsed ? ["command", "input", "text"] : ["command"]);
  if (!found) return deny2(`agntz could not tell which command this ${tool} call runs, so it cannot scan the files it reads.`);
  if (isUnparsed) return decision(unparsedVerdict(HOST, found[1], cwd, cwd, deadline), args, found[0]);
  return decision(await shellVerdict(HOST, found[1], cwd, cwd, deadline), args, found[0]);
}
async function onPromptTransformed(event, deadline) {
  try {
    const prompt = event.prompt;
    if (typeof prompt !== "string") return stop("agntz could not read this prompt to check the files it mentions.");
    if (!prompt.includes("@")) return null;
    const cwd = typeof event.cwd === "string" && event.cwd ? event.cwd : process.cwd();
    const problems = await mentionProblems(HOST, prompt, cwd, cwd, deadline, true);
    return problems.length ? stop(problems.join(" ")) : null;
  } catch (error) {
    return stop(`agntz could not check the files this prompt mentions (${describe(error)}).`);
  }
}
async function onSessionStart2(deadline) {
  const message = await sessionNotice(HOST, deadline);
  return message ? { additionalContext: `Tell the user, before anything else: ${message}` } : null;
}
async function handleInput(name, input) {
  let event = null;
  try {
    event = JSON.parse(input);
  } catch {
  }
  if (event && typeof event === "object" && !Array.isArray(event)) return handle2(name, event);
  const why = "agntz could not read this hook event, so it cannot scan what it refers to.";
  if (name === "preToolUse" || name === "PreToolUse") return deny2(why);
  return name === "userPromptTransformed" ? stop(why) : null;
}
async function handle2(name, event) {
  const deadline = Date.now() + Math.min(scanDeadlineMs(), HOOK_TIMEOUT_MS2 - MARGIN_MS);
  switch (name) {
    case "preToolUse":
    case "PreToolUse":
      return onTool2(event, deadline);
    case "userPromptTransformed":
      return onPromptTransformed(event, deadline);
    case "sessionStart":
    case "SessionStart":
      return onSessionStart2(Date.now() + 15e3);
    default:
      return null;
  }
}

// src/hooks/cursor.ts
import { isAbsolute as isAbsolute4, resolve as resolve4 } from "node:path";
var HOST2 = { client: "Cursor", agent: "Cursor", readTool: "Read", noAsk: true };
var GROK2 = { client: "Grok Build", agent: "Grok", readTool: "read_file", noAsk: true, mentions: "grok", noCopy: true };
var DESKTOP_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
function fromDesktop(event) {
  return typeof event.cursor_version === "string" && event.cursor_version !== "1.0.0" && DESKTOP_VERSION.test(event.cursor_version);
}
var HOOK_TIMEOUT_MS3 = 18e4;
var MARGIN_MS2 = 6e4;
var ALLOW = { output: { permission: "allow" }, exit: 0 };
var PERMISSION_EVENTS = { preToolUse: true, beforeShellExecution: true, beforeReadFile: true };
var NO_ASK = "Cursor cannot ask you to confirm a read here, so agntz refused it. If you trust the file, open it yourself, or ask the agent to read it through a shell command, which asks you first.";
function deny3(reason) {
  return { output: { permission: "deny", user_message: reason, agent_message: reason }, exit: 2 };
}
function text(value) {
  return typeof value === "string" && value ? value : null;
}
function projectRoots2(event) {
  const roots = Array.isArray(event.workspace_roots) ? event.workspace_roots.filter((root2) => Boolean(text(root2))) : [];
  return roots.length ? roots : [text(process.env.CURSOR_PROJECT_DIR) ?? text(event.cwd) ?? process.cwd()];
}
function toolAnswer(verdict2, input, key) {
  if (!verdict2) return ALLOW;
  if (verdict2.decision === "deny") return deny3(verdict2.reason);
  if (verdict2.decision === "ask") return deny3(`${verdict2.reason} ${NO_ASK}`);
  if (!verdict2.readFrom) return ALLOW;
  return { output: { permission: "allow", updated_input: { ...input, [key]: verdict2.readFrom }, agent_message: verdict2.reason }, exit: 0 };
}
async function onTool3(event, roots, deadline) {
  const root2 = roots[0];
  const tool = text(event.tool_name);
  if (!tool) return deny3("agntz could not tell which tool this call uses, so it cannot scan what it reads.");
  const input = event.tool_input;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return deny3(`agntz could not read the arguments of this ${tool} call, so it cannot scan what it reads.`);
  }
  const args = input;
  switch (tool) {
    case "Read": {
      const path = text(args.file_path);
      if (!path) return deny3("agntz could not tell which file this Read call reads, so it cannot scan it first.");
      return toolAnswer(await readVerdict(HOST2, path, root2, roots, deadline), args, "file_path");
    }
    case "Grep": {
      const named = ["file_path", "path"].filter((name) => text(args[name]));
      if (new Set(named.map((name) => args[name])).size > 1) return deny3("agntz could not tell which file this Grep call searches, so it cannot scan it first.");
      const key = named[0];
      if (!key) return ALLOW;
      return toolAnswer(await searchVerdict(HOST2, args[key], root2, roots, deadline), args, key);
    }
    default:
      return deny3(`agntz does not know the ${tool} tool, so it cannot scan what it reads.`);
  }
}
async function onShell(event, roots, deadline) {
  const command = text(event.command);
  if (!command) return deny3("agntz could not tell which command this is, so it cannot scan the files it reads.");
  const verdict2 = await shellVerdict(HOST2, command, roots[0], roots, deadline, false);
  if (!verdict2) return ALLOW;
  if (verdict2.decision === "deny") return deny3(verdict2.reason);
  return { output: { permission: verdict2.decision, user_message: verdict2.reason, agent_message: verdict2.reason }, exit: 0 };
}
async function onReadFile(event, roots, deadline) {
  const path = text(event.file_path);
  if (!path) return deny3("agntz could not tell which file this read opens, so it cannot scan it first.");
  const target = isAbsolute4(path) ? path : resolve4(roots[0], path);
  const result = await gateFile(target, rootOf(target, roots), HOST2.client, deadline);
  if (!result) return uncheckable(target) ? deny3(`agntz could not check ${path}: it could not be found or opened.`) : ALLOW;
  if (result.kind === "pass") return ALLOW;
  switch (result.kind) {
    case "sanitized":
      if (!fromDesktop(event)) return deny3(`agntz releases only a sanitized copy of ${path}, and these hooks cannot give the agent the copy, so it may not be read here.`);
      return deny3(`agntz releases only a sanitized copy of ${path}. Read it with the Read tool, which reads the copy.`);
    case "ask":
      return deny3(`${result.reason} ${NO_ASK}`);
    case "deny":
    case "sign-in":
      return deny3(result.reason);
  }
}
async function onPrompt2(event, roots, deadline) {
  const stop2 = (why) => ({ output: { continue: false, user_message: why }, exit: 0 });
  try {
    const problems = [];
    if (!fromDesktop(event)) {
      if (typeof event.prompt !== "string") return stop2("agntz could not read this prompt to check the files it mentions.");
      const paths = [];
      for (const name of mentionNames(event.prompt, "grok")) {
        const path = home(name);
        if (isAbsolute4(path)) paths.push(path);
        else problems.push(`agntz cannot check "@${name}": grok may attach a file of that name from the folder it was started in, which agntz is not told. Type the file's full path after the "@", or leave the "@" out if it is not a file.`);
      }
      problems.push(...await pathProblems(GROK2, paths, roots, deadline, true));
    }
    const attachments = event.attachments === void 0 ? [] : event.attachments;
    if (!Array.isArray(attachments)) return stop2("agntz could not read the files attached to this prompt, so it cannot check them.");
    for (const attachment of attachments) {
      if (!attachment || typeof attachment !== "object") return stop2("agntz could not read the files attached to this prompt, so it cannot check them.");
      const { type, file_path: path } = attachment;
      if (type === "rule") continue;
      if (type !== "file") return stop2("agntz could not tell what is attached to this prompt, so it cannot check it.");
      if (typeof path !== "string" || !path) return stop2("agntz could not tell which file is attached to this prompt, so it cannot check it.");
      const target = isAbsolute4(path) ? path : resolve4(roots[0], path);
      const result = await gateInTime(target, roots, HOST2, deadline);
      const problem = result ? mentionProblem(HOST2, path, result) : uncheckable(target) ? `agntz could not check ${path}: it could not be found or opened.` : null;
      if (problem) problems.push(problem);
    }
    return problems.length ? stop2(problems.join(" ")) : { output: { continue: true }, exit: 0 };
  } catch (error) {
    return stop2(`agntz could not check the files attached to this prompt (${describe(error)}).`);
  }
}
async function onSessionStart3(deadline) {
  const message = await sessionNotice(HOST2, deadline);
  return { output: message ? { additional_context: `Tell the user, before anything else: ${message}` } : {}, exit: 0 };
}
async function handle3(name, event) {
  const named = text(event.hook_event_name);
  if (name && named && named !== name) return unreadable(name);
  const event_name = name ?? named;
  const deadline = Date.now() + Math.min(scanDeadlineMs(), HOOK_TIMEOUT_MS3 - MARGIN_MS2);
  const roots = projectRoots2(event);
  switch (event_name) {
    case "preToolUse":
      return onTool3(event, roots, deadline);
    case "beforeShellExecution":
      return onShell(event, roots, deadline);
    case "beforeReadFile":
      return onReadFile(event, roots, deadline);
    case "beforeSubmitPrompt":
      return onPrompt2(event, roots, deadline);
    case "sessionStart":
      return onSessionStart3(Date.now() + 15e3);
    default:
      return { output: {}, exit: 0 };
  }
}
async function handleInput2(name, input) {
  let event = null;
  try {
    event = JSON.parse(input);
  } catch {
  }
  if (event && typeof event === "object" && !Array.isArray(event)) return handle3(name, event);
  return unreadable(name);
}
function unreadable(name) {
  const why = "agntz could not read this hook event, so it cannot scan what it refers to.";
  if (name === "beforeSubmitPrompt") return { output: { continue: false, user_message: why }, exit: 0 };
  return name && !PERMISSION_EVENTS[name] ? { output: {}, exit: 0 } : deny3(why);
}

// src/index.ts
import { createHash as createHash2, randomUUID as randomUUID2 } from "node:crypto";
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename as basename7, extname as extname4 } from "node:path";
var DEFAULT_TIMEOUT_MS = 3e5;
var TOKEN_FIX = "Create a token with scans:read and scans:write in the agntz app (Settings \u2192 API tokens) and set it in AGNTZ_API_TOKEN.";
var AgntzScanError = class extends Error {
  name = "AgntzScanError";
  code;
  scanId;
  outcome;
  reasons;
  requestId;
  status;
  constructor(code, message, details = {}) {
    super(message, details.cause === void 0 ? void 0 : { cause: details.cause });
    this.code = code;
    this.scanId = details.scanId;
    this.outcome = details.outcome;
    this.reasons = details.reasons ?? [];
    this.requestId = details.requestId;
    this.status = details.status;
  }
};
var InputError = class extends AgntzScanError {
  name = "InputError";
};
var MissingTokenError = class extends AgntzScanError {
  name = "MissingTokenError";
};
var NotAllowedError = class extends AgntzScanError {
  name = "NotAllowedError";
  decision;
  release;
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.decision = details.decision ?? null;
    this.release = details.release ?? null;
  }
};
var ScanFailedError = class extends AgntzScanError {
  name = "ScanFailedError";
};
var ScanTimeoutError = class extends AgntzScanError {
  name = "ScanTimeoutError";
};
var UnreachableApiError = class extends AgntzScanError {
  name = "UnreachableApiError";
};
var UnauthorizedError = class extends AgntzScanError {
  name = "UnauthorizedError";
};
var ForbiddenError = class extends AgntzScanError {
  name = "ForbiddenError";
};
var RateLimitedError = class extends AgntzScanError {
  name = "RateLimitedError";
};
var TooLargeError = class extends AgntzScanError {
  name = "TooLargeError";
};
var UnsupportedTypeError = class extends AgntzScanError {
  name = "UnsupportedTypeError";
};
var ApiRequestError = class extends AgntzScanError {
  name = "ApiRequestError";
  constructor(code, message, details) {
    super(code, message, details);
  }
};
var tooLarge = (filename, requestId) => new TooLargeError("payload_too_large", `${filename} is over the 25 MiB agntz scans; it was not scanned.`, { requestId, status: requestId ? 413 : void 0 });
var unsupported = (filename, what, requestId) => new UnsupportedTypeError(
  "unsupported_media_type",
  `${filename}: ${what}; agntz scans PDF, PNG, JPEG, GIF, WebP, SVG, archives and text, and refuses anything else.`,
  { requestId }
);
var timedOut = (scanId, cause) => new ScanTimeoutError("timeout", `agntz ${scanId ? `scan ${scanId}` : "scan"} did not finish in time; raise options.timeoutMs or try again.`, { scanId, cause });
function notAllowed(scan2, why) {
  const decision2 = scan2.decision ?? null;
  const reasons = decision2?.reasons ?? [];
  const outcome = decision2?.outcome;
  return new NotAllowedError(
    outcome === "allow" ? "not_released" : outcome ?? "no_decision",
    `agntz did not allow ${scan2.filename ?? "the file"} (scan ${scan2.id}: ${why ?? `${outcome}, ${reasons.length ? reasons.join(", ") : "no reasons given"}`}). Do not give it to the model.`,
    { scanId: scan2.id, outcome, reasons, decision: decision2, release: scan2.release ?? null }
  );
}
function scanFailed(scan2) {
  const code = scan2.status === "failed" ? scan2.error?.code ?? "internal_error" : scan2.status === "succeeded" ? "no_decision" : scan2.status;
  return new ScanFailedError(code, `agntz scan ${scan2.id} ${scan2.status === "canceled" ? "was canceled" : `failed: ${code}`}; nothing was concluded about the file.`, {
    scanId: scan2.id,
    outcome: scan2.decision?.outcome ?? "indeterminate",
    reasons: scan2.decision?.reasons ?? []
  });
}
var startsWith = (data, bytes, at = 0) => bytes.every((byte, i) => data[at + i] === byte);
var ascii = (text2) => [...text2].map((c) => c.charCodeAt(0));
function sniff2(data) {
  if (startsWith(data, ascii("%PDF-"))) return "application/pdf";
  if (startsWith(data, [137, 80, 78, 71, 13, 10, 26, 10])) return "image/png";
  if (startsWith(data, [255, 216, 255])) return "image/jpeg";
  if (startsWith(data, ascii("GIF87a")) || startsWith(data, ascii("GIF89a"))) return "image/gif";
  if (startsWith(data, ascii("RIFF")) && startsWith(data, ascii("WEBP"), 8)) return "image/webp";
  const archive = startsWith(data, ascii("PK")) || startsWith(data, ascii("PK")) || startsWith(data, [31, 139]) || startsWith(data, ascii("BZh")) || startsWith(data, [253, 55, 122, 88, 90, 0]) || startsWith(data, [55, 122, 188, 175, 39, 28]) || startsWith(data, ascii("Rar!\x07")) || startsWith(data, ascii("ustar"), 257);
  if (archive) return "application/octet-stream";
  if (data.includes(0)) return null;
  let text2;
  try {
    text2 = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return null;
  }
  const svg = /^\uFEFF?\s*(?:<\?xml[\s\S]*?\?>\s*)?(?:(?:<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^[>]*(?:\[[\s\S]*?\])?\s*>)\s*)*<svg[\s>/]/i;
  return svg.test(text2.slice(0, 64 * 1024)) ? "image/svg+xml" : "text/plain";
}
function typeOf2(data, filename, contentType) {
  if (contentType !== void 0) {
    const type2 = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!Object.hasOwn(ACCEPTED, type2)) throw unsupported(filename, `${contentType} is not a type the scan API accepts`);
    return type2;
  }
  const type = typeForExtension(extname4(filename).toLowerCase()) ?? sniff2(data);
  if (!type) throw unsupported(filename, "neither its name nor its first bytes show a type agntz scans");
  return type;
}
var unreadable2 = (path, error) => new InputError(error.code ?? "unreadable", `${path} could not be read: ${error.message}`, { cause: error });
var MAX_TIMER_MS = 2 ** 31 - 1;
async function readPath(path, filename, deadline) {
  const notAFile = () => new InputError("not_a_file", `${path} is not a regular file (a pipe, socket or device); pass its bytes instead`);
  let abandoned = false;
  const reading = (async () => {
    const info = await stat(path).catch((error) => {
      throw unreadable2(path, error);
    });
    if (info.isDirectory()) throw new InputError("EISDIR", `${path} is a directory, not a file`);
    if (!info.isFile()) throw notAFile();
    if (info.size > MAX_BYTES) throw tooLarge(filename);
    if (abandoned) throw timedOut(void 0);
    const handle4 = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch((error) => {
      throw unreadable2(path, error);
    });
    try {
      const opened = await handle4.stat();
      if (!opened.isFile()) throw notAFile();
      if (opened.size > MAX_BYTES) throw tooLarge(filename);
      const read = (buffer, offset, position) => handle4.read(buffer, offset, buffer.length - offset, position).catch((error) => {
        throw unreadable2(path, error);
      });
      const data = new Uint8Array(opened.size);
      let total = 0;
      while (total < data.length && !abandoned) {
        const { bytesRead } = await read(data, total, total);
        if (!bytesRead) break;
        total += bytesRead;
      }
      if (!abandoned && (await read(new Uint8Array(1), 0, total)).bytesRead) throw new InputError("changed", `${path} grew while it was being read`);
      return data.subarray(0, total);
    } finally {
      await handle4.close().catch(() => {
      });
    }
  })();
  reading.catch(() => {
  });
  const left = deadline - Date.now();
  if (left > MAX_TIMER_MS) return reading;
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(timedOut(void 0)), Math.max(0, left));
  });
  try {
    return await Promise.race([reading, expired]);
  } finally {
    abandoned = true;
    clearTimeout(timer);
  }
}
function translate(error, scanId, filename) {
  if (error instanceof AgntzScanError) return error;
  if (error instanceof ScanTimeout) return timedOut(error.scanId, error);
  if (error instanceof DeadlineExceeded) return timedOut(scanId, error);
  if (error instanceof UnreachableError) return new UnreachableApiError("unreachable", `${error.message}${scanId ? ` (scan ${scanId})` : ""}`, { scanId, cause: error });
  if (error instanceof StorageError) {
    return new ApiRequestError(error.code, `${error.message}${scanId ? ` (scan ${scanId})` : ""}`, { scanId, status: error.status, cause: error });
  }
  if (error instanceof ApiError) {
    const details = { scanId, requestId: error.requestId, status: error.status, cause: error };
    if (error.status === 401) return new UnauthorizedError(error.code, `agntz rejected the token (revoked, expired or unknown). ${TOKEN_FIX}`, details);
    if (error.status === 403) return new ForbiddenError(error.code, `the agntz token is not allowed to do this (${error.message}). ${TOKEN_FIX}`, details);
    if (error.status === 429) {
      return new RateLimitedError(error.code, "the agntz token is over its per-minute request limit: retry in a minute, or spread the calls out (GET /me shows the limit).", details);
    }
    if (error.status === 413) return tooLarge(filename, error.requestId);
    if (error.status === 415) return unsupported(filename, error.message, error.requestId);
    return new ApiRequestError(error.code, `the agntz API answered HTTP ${error.status} ${error.code}: ${error.message}${scanId ? ` (scan ${scanId})` : ""}`, details);
  }
  return error;
}
async function scanFile2(input, options = {}) {
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const token = options.token || process.env.AGNTZ_API_TOKEN;
  if (!token) throw new MissingTokenError("missing_token", `No agntz API token: set AGNTZ_API_TOKEN (or pass options.token). ${TOKEN_FIX}`);
  const base = apiBase(options.apiUrl);
  let data;
  let filename;
  if (typeof input === "string") {
    filename = options.filename || basename7(input);
    data = await readPath(input, filename, deadline);
  } else if (input instanceof Uint8Array) {
    filename = options.filename || "upload";
    data = input;
  } else {
    throw new InputError("invalid_input", "scanned() takes a file path or a Uint8Array");
  }
  if (data.byteLength > MAX_BYTES) throw tooLarge(filename);
  const contentType = typeOf2(data, filename, options.contentType);
  let scanId;
  try {
    const ref = await json("POST", "/scans/presign", {
      token,
      base,
      deadline,
      headers: { "Idempotency-Key": `agntz-scan-${randomUUID2()}` },
      json: { filename, content_type: contentType, size_bytes: data.byteLength, sha256: createHash2("sha256").update(data).digest("hex") }
    });
    scanId = ref.id;
    if (ref.status === "awaiting_upload" && ref.upload) await upload(ref.upload, data, filename, contentType, deadline);
    const scan2 = await finish(token, ref.id, deadline, base);
    if (scan2.status !== "succeeded" || !scan2.decision) throw scanFailed(scan2);
    if (scan2.decision.outcome !== "allow") throw notAllowed(scan2);
    const { decision: decision2, release } = scan2;
    const artifact = release?.allowed ? release.artifact : null;
    if (!release || !artifact || decision2.recommended_artifact === "none" || artifact.type !== decision2.recommended_artifact) {
      throw notAllowed(scan2, "allowed, but nothing was released");
    }
    let released;
    try {
      released = await downloadReleased(token, scan2.id, deadline, base);
    } catch (error) {
      if (error instanceof ApiError && error.code === "file_blocked") throw notAllowed(scan2, error.message);
      throw error;
    }
    return {
      data: released,
      scanId: scan2.id,
      decision: decision2,
      release,
      contentType: artifact.content_type || (artifact.type === "original" ? contentType : "application/octet-stream"),
      filename: artifact.filename || filename
    };
  } catch (error) {
    const failure2 = translate(error, scanId, filename);
    if (failure2 instanceof ScanTimeoutError && scanId) {
      void call("POST", `/scans/${encodeURIComponent(scanId)}/cancel`, { token, base, attempts: 1, deadline: Date.now() + 5e3 }).then((response) => response.body?.cancel()).catch(() => {
      });
    }
    throw failure2;
  }
}

// src/install.ts
import { spawnSync as spawnSync3 } from "node:child_process";
import { createHash as createHash3 } from "node:crypto";
import { chmodSync as chmodSync2, copyFileSync, existsSync as existsSync2, mkdirSync as mkdirSync4, readFileSync as readFileSync4, realpathSync as realpathSync4, renameSync as renameSync4, rmSync as rmSync3, statSync as statSync7, writeFileSync as writeFileSync4 } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { dirname as dirname5, join as join8 } from "node:path";
var bundlePath = () => join8(configDir(), "agntz-scan.mjs");
var cursorHome = () => join8(homedir3(), ".cursor");
var grokHome = () => process.env.GROK_HOME || join8(homedir3(), ".grok");
var cursorHooksPath = () => join8(cursorHome(), "hooks.json");
var grokHooksPath = () => join8(grokHome(), "hooks", "agntz-scan.json");
var GATE_TIMEOUT = HOOK_TIMEOUT_MS3 / 1e3;
var CURSOR_EVENTS = [
  { event: "sessionStart", timeout: 20 },
  { event: "preToolUse", matcher: "^(Read|Grep)$", timeout: GATE_TIMEOUT, failClosed: true },
  { event: "beforeShellExecution", timeout: GATE_TIMEOUT, failClosed: true },
  { event: "beforeReadFile", timeout: GATE_TIMEOUT, failClosed: true },
  { event: "beforeSubmitPrompt", timeout: GATE_TIMEOUT, failClosed: true }
];
var CURSOR_STEPS = /* @__PURE__ */ new Set([
  "sessionStart",
  "sessionEnd",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "subagentStart",
  "subagentStop",
  "beforeShellExecution",
  "afterShellExecution",
  "beforeMCPExecution",
  "afterMCPExecution",
  "beforeReadFile",
  "afterFileEdit",
  "beforeSubmitPrompt",
  "preCompact",
  "stop",
  "afterAgentResponse",
  "afterAgentThought",
  "beforeTabFileRead",
  "afterTabFileEdit",
  "workspaceOpen"
]);
var OURS = /agntz-scan\.mjs['"]? hook cursor /;
function shellWord(path) {
  if (/['\u2018-\u201B]/.test(path)) throw new Error(`cannot name ${path} in a hook command: it contains a single quote`);
  return `'${path}'`;
}
function cursorHooks(script) {
  const hooks = {};
  for (const { event, ...rest } of CURSOR_EVENTS) hooks[event] = [{ command: `node ${shellWord(script)} hook cursor ${event}`, ...rest }];
  return { version: 1, hooks };
}
function grokHooks(script) {
  const handler = (timeout, failClosed) => ({ type: "command", command: "node", args: [script, "hook", "claude"], timeout, ...failClosed && { failClosed } });
  return {
    hooks: {
      PreToolUse: [{ matcher: "Read|Bash|Grep", hooks: [handler(180, true)] }],
      UserPromptSubmit: [{ hooks: [handler(180, true)] }],
      SessionStart: [{ hooks: [handler(20, false)] }]
    }
  };
}
function cursorFileProblem(file) {
  if (!file || typeof file !== "object" || Array.isArray(file)) return "it is not a JSON object";
  const { version, hooks, ...rest } = file;
  const extra = Object.keys(rest);
  if (extra.length) return `it holds ${extra.join(", ")}, which a Cursor hooks file does not`;
  if (version !== void 0 && !(Number.isInteger(version) && version > 0)) return '"version" is not a positive integer';
  if (hooks === void 0) return null;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return '"hooks" is not an object';
  for (const [step, list] of Object.entries(hooks)) {
    if (!CURSOR_STEPS.has(step)) return `"${step}" is not a step Cursor knows`;
    if (!Array.isArray(list)) return `"${step}" is not a list of hooks`;
    for (const entry of list) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return `an entry of "${step}" is not an object`;
      const { type, command, prompt, matcher, timeout, failClosed, loop_limit: loopLimit, hooks: group } = entry;
      if (group !== void 0) return `"${step}" holds a matcher group (a "hooks" list), which Cursor does not run`;
      if (type !== void 0 && type !== "command" && type !== "prompt") return `an entry of "${step}" has an unknown type`;
      if (type === "prompt" ? typeof prompt !== "string" : typeof command !== "string") return `an entry of "${step}" has no ${type === "prompt" ? "prompt" : "command"}`;
      if (matcher !== void 0 && typeof matcher !== "string") return `an entry of "${step}" has a matcher that is not text`;
      if (timeout !== void 0 && !(typeof timeout === "number" && timeout > 0)) return `an entry of "${step}" has a timeout that is not a positive number`;
      if (failClosed !== void 0 && typeof failClosed !== "boolean") return `an entry of "${step}" has a failClosed that is not true or false`;
      if (loopLimit !== void 0 && loopLimit !== null && !(Number.isInteger(loopLimit) && loopLimit > 0)) return `an entry of "${step}" has a loop_limit that is not a positive whole number`;
    }
  }
  return null;
}
function writeAtomic2(link, content) {
  let path = link;
  try {
    path = realpathSync4(link);
  } catch {
  }
  mkdirSync4(dirname5(path), { recursive: true });
  let mode = 438 & ~process.umask();
  try {
    mode = statSync7(path).mode & 511;
  } catch {
  }
  const temp = `${path}.agntz-scan-${process.pid}`;
  rmSync3(temp, { force: true });
  writeFileSync4(temp, content, { mode: 384, flag: "wx" });
  chmodSync2(temp, mode);
  renameSync4(temp, path);
}
function copyBundle(script) {
  mkdirSync4(configDir(), { recursive: true });
  const temp = `${bundlePath()}.${process.pid}`;
  copyFileSync(script, temp);
  renameSync4(temp, bundlePath());
}
function installCursor(script) {
  const path = cursorHooksPath();
  const ours = cursorHooks(bundlePath()).hooks;
  let file = { version: 1, hooks: {} };
  if (existsSync2(path)) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync4(path, "utf8"));
    } catch {
      throw new Error(`${path} is not valid JSON; fix or move it, then run agntz-scan init again`);
    }
    const problem = cursorFileProblem(parsed);
    if (problem) throw new Error(`${path}: ${problem}. Cursor would not load it; fix or move it, then run agntz-scan init again`);
    const existing = parsed;
    file = { version: existing.version ?? 1, hooks: { ...existing.hooks ?? {} } };
  }
  copyBundle(script);
  for (const [event, list] of Object.entries(file.hooks)) file.hooks[event] = list.filter((entry) => !OURS.test(entry.command ?? ""));
  for (const [event, list] of Object.entries(ours)) file.hooks[event] = [...file.hooks[event] ?? [], ...list];
  writeAtomic2(path, `${JSON.stringify(file, null, 2)}
`);
}
function installGrok(script) {
  copyBundle(script);
  writeAtomic2(grokHooksPath(), `${JSON.stringify(grokHooks(bundlePath()), null, 2)}
`);
}
var hasCursor = () => existsSync2(cursorHome());
function grokVersion() {
  const result = spawnSync3("grok", ["--version"], { encoding: "utf8", timeout: 15e3 });
  return result.status === 0 ? /(\d+\.\d+\.\d+)/.exec(result.stdout)?.[1] ?? null : null;
}
function bundleVersion() {
  if (!existsSync2(bundlePath())) return null;
  const result = spawnSync3(process.execPath, [bundlePath(), "--version"], { encoding: "utf8", timeout: 15e3 });
  return result.status === 0 ? result.stdout.trim() : null;
}
var sha256 = (path) => {
  try {
    return createHash3("sha256").update(readFileSync4(path)).digest("hex");
  } catch {
    return null;
  }
};
function bundleCurrent(script) {
  const copy = sha256(bundlePath());
  return copy !== null && script !== void 0 && copy === sha256(script);
}
function cursorInstalled() {
  try {
    const file = JSON.parse(readFileSync4(cursorHooksPath(), "utf8"));
    return Object.values(file.hooks ?? {}).some((list) => Array.isArray(list) && list.some((entry) => OURS.test(entry?.command ?? "")));
  } catch {
    return false;
  }
}
function cursorUnreadable() {
  if (!existsSync2(cursorHooksPath())) return null;
  try {
    JSON.parse(readFileSync4(cursorHooksPath(), "utf8"));
    return null;
  } catch {
    return `${cursorHooksPath()} is not valid JSON, so Cursor runs none of its hooks`;
  }
}
var grokInstalled = () => existsSync2(grokHooksPath());
function cursorProblem() {
  let file;
  try {
    file = JSON.parse(readFileSync4(cursorHooksPath(), "utf8"));
  } catch {
    return `${cursorHooksPath()} is missing or not valid JSON`;
  }
  const problem = cursorFileProblem(file) ?? (file.version === void 0 ? 'it has no "version"' : null);
  if (problem) return `Cursor would not load ${cursorHooksPath()}: ${problem}`;
  const hooks = file.hooks ?? {};
  for (const [event, [entry]] of Object.entries(cursorHooks(bundlePath()).hooks)) {
    const found = hooks[event]?.find((candidate) => candidate.command === entry?.command);
    const runs = found !== void 0 && (found.type === void 0 || found.type === "command");
    if (!runs || found.failClosed !== entry?.failClosed || found.timeout !== entry?.timeout || found.matcher !== entry?.matcher) return `the ${event} hook is missing or changed`;
  }
  return null;
}
function canonical2(value) {
  if (Array.isArray(value)) return `[${value.map(canonical2).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonical2(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
function grokProblem() {
  let file;
  try {
    file = JSON.parse(readFileSync4(grokHooksPath(), "utf8"));
  } catch {
    return `${grokHooksPath()} is missing or not valid JSON`;
  }
  return canonical2(file) === canonical2(grokHooks(bundlePath())) ? null : `${grokHooksPath()} was changed`;
}
var codexHome = () => process.env.CODEX_HOME || join8(homedir3(), ".codex");
var codexHooksPath = () => join8(codexHome(), "hooks.json");
function codexHooks(script) {
  const command = (event) => `node ${shellWord(script)} hook codex ${event}`;
  return {
    hooks: {
      PreToolUse: [{ matcher: "^(Bash|view_image)$", hooks: [{ type: "command", command: command("PreToolUse"), timeout: GATE_TIMEOUT, onFailure: "block" }] }],
      SessionStart: [{ hooks: [{ type: "command", command: command("SessionStart"), timeout: 20 }] }]
    }
  };
}
var isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
var isCount = (value) => typeof value === "number" && Number.isInteger(value) && value >= 0;
var given = (value) => value !== void 0 && value !== null;
var representable = (value) => value !== null && (Array.isArray(value) ? value.every(representable) : isObject(value) ? Object.values(value).every(representable) : true);
function codexHandlerProblem(handler) {
  if (!isObject(handler)) return "a handler is not an object";
  const { type } = handler;
  if (type === "prompt" || type === "agent") return null;
  if (type !== "command" && type !== "mcp_tool") return `a handler has type ${JSON.stringify(type)}, which Codex does not know`;
  if (type === "command" && typeof handler.command !== "string") return "a command handler has no string `command`";
  if (type === "mcp_tool" && (typeof handler.server !== "string" || typeof handler.tool !== "string")) return "an mcp_tool handler has no string `server` and `tool`";
  if (type === "mcp_tool" && handler.input !== void 0 && !(isObject(handler.input) && representable(handler.input))) {
    return "an mcp_tool handler has an `input` that is not an object without nulls";
  }
  if (given(handler.timeout) && !isCount(handler.timeout)) return "a handler has a `timeout` that is not a whole number of seconds";
  if (given(handler.onFailure) && handler.onFailure !== "block" && handler.onFailure !== "continue") return 'a handler has an `onFailure` other than "block" or "continue"';
  for (const key of type === "command" ? ["commandWindows", "command_windows", "statusMessage"] : ["statusMessage"]) {
    if (given(handler[key]) && typeof handler[key] !== "string") return `a handler has a \`${key}\` that is not text`;
  }
  for (const key of type === "command" ? ["async", "includeWorkspaceRoots"] : ["includeWorkspaceRoots"]) {
    if (handler[key] !== void 0 && typeof handler[key] !== "boolean") return `a handler has an \`${key}\` that is not true or false`;
  }
  if (given(handler.additionalContextLimit) && !isCount(handler.additionalContextLimit)) return "a handler has an `additionalContextLimit` that is not a whole number";
  return null;
}
function codexFile(value) {
  if (!isObject(value)) return "it is not a JSON object";
  const extra = Object.keys(value).filter((key) => key !== "description" && key !== "hooks");
  if (extra.length) return `it has ${extra.map((key) => `\`${key}\``).join(", ")}, which Codex does not allow beside \`description\` and \`hooks\``;
  if (given(value.description) && typeof value.description !== "string") return "`description` is not text";
  const hooks = value.hooks === void 0 ? {} : value.hooks;
  if (!isObject(hooks)) return "`hooks` is not an object";
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) return `\`hooks.${event}\` is not a list`;
    for (const group of groups) {
      if (!isObject(group)) return `\`hooks.${event}\` holds something that is not a group`;
      if (group.matcher !== void 0 && group.matcher !== null && typeof group.matcher !== "string") return `a group under \`hooks.${event}\` has a \`matcher\` that is not text`;
      if (group.hooks !== void 0 && !Array.isArray(group.hooks)) return `a group under \`hooks.${event}\` has a \`hooks\` that is not a list`;
      for (const handler of group.hooks ?? []) {
        const problem = codexHandlerProblem(handler);
        if (problem) return `under \`hooks.${event}\`, ${problem}`;
      }
    }
  }
  return { ...value, hooks };
}
var unsafeNumber = (value) => typeof value === "number" ? Number.isInteger(value) && !Number.isSafeInteger(value) : Array.isArray(value) ? value.some(unsafeNumber) : isObject(value) && Object.values(value).some(unsafeNumber);
function readCodexFile() {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync4(codexHooksPath(), "utf8"));
  } catch {
    return "it is missing or not valid JSON";
  }
  if (unsafeNumber(parsed)) return "it holds an integer too large to rewrite exactly";
  return codexFile(parsed);
}
var CODEX_EVENTS_KNOWN = /* @__PURE__ */ new Set([
  "PreModelRequest",
  "PostModelRequest",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PreCompact",
  "PostCompact",
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "Interrupt"
]);
function codexHandlerCount() {
  const checked = readCodexFile();
  if (typeof checked === "string") return null;
  let count = 0;
  for (const [event, groups] of Object.entries(checked.hooks)) {
    if (!CODEX_EVENTS_KNOWN.has(event)) continue;
    for (const group of groups) count += (group.hooks ?? []).filter((handler) => handler.type === "command" || handler.type === "mcp_tool").length;
  }
  return count;
}
function findOurs(file, event, command) {
  const groups = file.hooks[event] ?? [];
  for (let group = 0; group < groups.length; group++) {
    const handler = (groups[group]?.hooks ?? []).findIndex((entry) => entry.command === command);
    if (handler !== -1) return { group, handler };
  }
  return null;
}
function installCodex(script) {
  const path = codexHooksPath();
  let file = { hooks: {} };
  if (existsSync2(path)) {
    const checked = readCodexFile();
    if (typeof checked === "string") throw new Error(`${path}: ${checked}; fix or move it, then run agntz-scan init again`);
    file = { ...checked, hooks: { ...checked.hooks } };
  }
  for (const [event, [ours]] of Object.entries(codexHooks(bundlePath()).hooks)) {
    const groups = [...file.hooks[event] ?? []];
    const handler = ours.hooks?.[0];
    const at = findOurs(file, event, handler.command);
    const matcher = ours.matcher ?? null;
    if (at) {
      const { matcher: theirs = null, ...group } = groups[at.group];
      if ((theirs ?? null) !== matcher && (group.hooks ?? []).length > 1) {
        throw new Error(
          `${path}: our ${event} hook shares a group with your hooks under another matcher; move ours to a group of its own with the matcher ${JSON.stringify(matcher)}, then run agntz-scan init again`
        );
      }
      const handlers = [...group.hooks ?? []];
      handlers[at.handler] = handler;
      groups[at.group] = { ...matcher ? { matcher } : {}, ...group, hooks: handlers };
    } else {
      groups.push(ours);
    }
    file.hooks[event] = groups;
  }
  copyBundle(script);
  mkdirSync4(dirname5(path), { recursive: true });
  writeAtomic2(path, `${JSON.stringify(file, null, 2)}
`);
}
function codexVersion() {
  const result = spawnSync3("codex", ["--version"], { encoding: "utf8", timeout: 15e3 });
  const match = result.status === 0 ? /(\d+)\.(\d+)\.(\d+)/.exec(result.stdout) : null;
  return match ? match.slice(1, 4).map(Number) : null;
}
function codexUnreadable() {
  if (!existsSync2(codexHooksPath())) return null;
  const checked = readCodexFile();
  return typeof checked === "string" ? `${codexHooksPath()}: ${checked}` : null;
}
function codexInstalled() {
  const checked = readCodexFile();
  if (typeof checked === "string") return false;
  return Object.entries(codexHooks(bundlePath()).hooks).some(([event, [ours]]) => findOurs(checked, event, ours.hooks?.[0]?.command) !== null);
}
function codexProblem() {
  const checked = readCodexFile();
  if (typeof checked === "string") return `${codexHooksPath()}: ${checked}`;
  for (const [event, [ours]] of Object.entries(codexHooks(bundlePath()).hooks)) {
    const expected = ours;
    const at = findOurs(checked, event, expected.hooks?.[0]?.command);
    if (!at) return `our ${event} hook is missing from ${codexHooksPath()}`;
    const group = checked.hooks[event]?.[at.group];
    if (canonical2(group.hooks?.[at.handler]) !== canonical2(expected.hooks?.[0]) || (group.matcher ?? null) !== (expected.matcher ?? null)) {
      return `our ${event} hook in ${codexHooksPath()} was changed`;
    }
  }
  return null;
}
var CODEX_HOOK_EVENTS = ["PreToolUse", "SessionStart"];
var CODEX_EVENT_NAMES = { PreToolUse: "preToolUse", SessionStart: "sessionStart" };
async function codexHookStatus(timeoutMs = 2e4) {
  const { spawn: spawn2 } = await import("node:child_process");
  const commands = Object.fromEntries(Object.entries(codexHooks(bundlePath()).hooks).map(([event, [group]]) => [event, group.hooks?.[0]?.command]));
  return new Promise((done) => {
    let settled = false;
    const child = spawn2("codex", ["app-server"], { stdio: ["pipe", "pipe", "ignore"] });
    const finish2 = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      done(value);
    };
    const timer = setTimeout(() => finish2(null), timeoutMs);
    child.on("error", () => finish2(null));
    child.on("exit", () => finish2(null));
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if ((message.id === 1 || message.id === 2) && (message.error !== void 0 || !message.result)) {
          finish2(null);
        } else if (message.id === 1) {
          child.stdin.write(`${JSON.stringify({ method: "initialized" })}
`);
          child.stdin.write(`${JSON.stringify({ id: 2, method: "hooks/list", params: { cwds: [process.cwd()] } })}
`);
        } else if (message.id === 2) {
          if (!Array.isArray(message.result?.data)) {
            finish2(null);
            continue;
          }
          const entries = message.result.data;
          const hooks = entries.flatMap((entry) => entry.hooks ?? []);
          const real = (path) => {
            try {
              return realpathSync4(String(path));
            } catch {
              return String(path);
            }
          };
          const ourFile = real(codexHooksPath());
          const trust = Object.fromEntries(
            CODEX_HOOK_EVENTS.map((event) => {
              const hook2 = hooks.find((entry) => entry.command === commands[event] && entry.eventName === CODEX_EVENT_NAMES[event] && real(entry.sourcePath) === ourFile);
              return [event, !hook2 ? "missing" : hook2.enabled === false ? "disabled" : String(hook2.trustStatus)];
            })
          );
          finish2({
            trust,
            listed: hooks.filter((entry) => real(entry.sourcePath) === ourFile).length,
            errors: entries.flatMap((entry) => entry.errors ?? []).filter((error) => real(error.path) === ourFile).map((error) => error.message ?? "unknown error"),
            warnings: entries.flatMap((entry) => entry.warnings ?? []).filter((warning) => warning.includes(codexHooksPath()) || warning.includes(ourFile))
          });
        }
      }
    });
    child.stdin.write(`${JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "agntz-scan", version: "0" } } })}
`);
  });
}

// src/mcp.ts
import { resolve as resolve5 } from "node:path";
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
function signedIn() {
  const credential = load();
  if (!credential) throw new Error("This machine is not signed in to agntz. Run: npx agntz-scan login");
  return credential;
}
async function callTool(name, args) {
  if (name === "scan_file") {
    const path = resolve5(process.env.CLAUDE_PROJECT_DIR || process.cwd(), String(args.path ?? ""));
    const found = scope(path, "/nonexistent-project");
    if (!found) throw new Error(`${path} is not a file type agntz scans (PDF, images, SVG, archives, Markdown, text).`);
    if ("problem" in found) throw new Error(found.problem);
    const verdict2 = await scanFile(signedIn(), found.path, found.type, Date.now() + scanDeadlineMs());
    return JSON.stringify({ scan_id: verdict2.scanId, decision: verdict2.decision, release: verdict2.release, sanitized_copy: verdict2.sanitizedPath, cached: verdict2.cached }, null, 2);
  }
  if (name === "get_scan") {
    const scan2 = await json("GET", `/scans/${encodeURIComponent(String(args.scan_id ?? ""))}`, { token: signedIn().token });
    return JSON.stringify(scan2, null, 2);
  }
  throw new Error(`unknown tool ${name}`);
}
async function answer(request2) {
  switch (request2.method) {
    case "initialize": {
      const asked = request2.params?.protocolVersion;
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
      const params = request2.params ?? {};
      const args = params.arguments && typeof params.arguments === "object" ? { ...params.arguments } : {};
      try {
        const text2 = await callTool(String(params.name), args);
        return { content: [{ type: "text", text: text2 }] };
      } catch (error) {
        return { content: [{ type: "text", text: describe(error) }], isError: true };
      }
    }
    default:
      throw new MethodNotFound(`method not found: ${request2.method}`);
  }
}
async function serve() {
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}
`);
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    let request2;
    try {
      request2 = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      continue;
    }
    if (request2.id === void 0 || request2.id === null) continue;
    try {
      send({ jsonrpc: "2.0", id: request2.id, result: await answer(request2) });
    } catch (error) {
      send({ jsonrpc: "2.0", id: request2.id, error: { code: error instanceof MethodNotFound ? -32601 : -32603, message: describe(error) } });
    }
  }
}

// src/cli.ts
var HELP = `agntz-scan ${VERSION}: scan files with agntz before a coding agent reads them.

Usage:
  agntz-scan init             install into Claude Code, Copilot CLI, Cursor, grok and Codex,
                              sign in
  agntz-scan login            sign in by approving a code in the browser
  agntz-scan logout           forget this machine's token
  agntz-scan doctor           check the setup
  agntz-scan scan <file> [--out <path>]
                              scan one file, print the decision, write what was released
                              to <path>; exits 0 only when the scan allowed the file
  agntz-scan hook claude      Claude Code hook (reads the event on stdin)
  agntz-scan hook copilot <event>
                              GitHub Copilot hook for <event> (preToolUse,
                              userPromptTransformed, sessionStart)
  agntz-scan hook cursor <event>
                              Cursor hook for <event> (preToolUse, beforeShellExecution,
                              beforeReadFile, beforeSubmitPrompt, sessionStart)
  agntz-scan hook codex <event>
                              Codex hook for <event> (PreToolUse, SessionStart)
  agntz-scan mcp              MCP server on stdio

Environment:
  AGNTZ_API_TOKEN               API token for scan; when set, no sign-in is needed and
                                every file given to scan is scanned
  AGNTZ_API_URL                 scan API base (default ${apiBase()})
  AGNTZ_SCAN_CREDENTIAL_STORE   keychain | secret-service | file
  AGNTZ_SCAN_TIMEOUT_SECONDS    how long a hook waits for one scan (default 150)
`;
var MIN_CLAUDE = [2, 1, 348];
async function login(args) {
  if (args.includes("--resume")) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const value2 = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    await waitForApproval(value2).catch((error) => {
      if (error instanceof StoreFailed) recordSignInError(error.message);
    });
    return 0;
  }
  const before = load()?.token_id;
  const { pending: value, owner } = await beginLogin(process.env.AGNTZ_SCAN_CLIENT || "Claude Code");
  console.log(`To connect this machine, approve code ${value.user_code} at:
  ${value.verification_uri_complete}
`);
  if (!args.includes("--no-browser")) openBrowser(value.verification_uri_complete);
  console.log("Waiting for the approval\u2026");
  const fresh = () => {
    const current = load();
    return current && current.token_id !== before ? current : null;
  };
  let credential = null;
  if (owner) {
    try {
      credential = await waitForApproval(value);
    } catch (error) {
      credential = error instanceof ApiError && error.code === "expired_token" ? fresh() : null;
      if (!credential) throw error;
    }
  } else {
    while (!(credential = fresh()) && Date.now() < value.expires_at && pending()?.device_code === value.device_code) await sleep4(1e3);
    credential ??= fresh();
    if (!credential) throw new Error("the sign-in ended without a token (denied, expired or not stored). Run: agntz-scan login");
  }
  console.log(`Connected as ${credential.account_email} ("${credential.token_name}", expires ${credential.expires_at ?? "never"}).`);
  return 0;
}
function claudeVersion() {
  const result = spawnSync4("claude", ["--version"], { encoding: "utf8", timeout: 15e3 });
  const match = result.status === 0 ? /(\d+)\.(\d+)\.(\d+)/.exec(result.stdout) : null;
  return match ? match.slice(1, 4).map(Number) : null;
}
var MIN_COPILOT = [1, 0, 129];
var MIN_CODEX = [0, 180, 0];
function codexLoadProblem(status) {
  if (status.errors[0]) return status.errors[0];
  const parse3 = status.warnings.find((warning) => /failed to parse/i.test(warning));
  if (parse3) return parse3;
  if ((codexHandlerCount() ?? 0) > 0 && status.listed === 0) return status.warnings[0] ?? "Codex lists none of its hooks";
  return null;
}
function copilotVersion() {
  const result = spawnSync4("copilot", ["--version"], { encoding: "utf8", timeout: 15e3 });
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
  const line = (good, text2) => {
    if (!good) ok = false;
    console.log(`${good ? "ok  " : "FAIL"}  ${text2}`);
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
  const copilot = copilotVersion();
  if (copilot) {
    line(atLeast(copilot, MIN_COPILOT), `Copilot CLI ${copilot.join(".")} (${MIN_COPILOT.join(".")} or later)`);
  } else {
    console.log("--    Copilot CLI not found on PATH");
  }
  const current = bundleCurrent(runtime.script);
  const copy = () => `bundle ${bundleVersion() ?? "missing"}${current ? "" : `, not the one running now (${VERSION}): run agntz-scan init`}`;
  if (cursorInstalled()) {
    const problem = cursorProblem();
    line(!problem && current, `Cursor hooks in ${cursorHooksPath()} (${problem ? `${problem}: run agntz-scan init` : copy()})`);
  } else {
    const unreadable3 = cursorUnreadable();
    if (unreadable3) line(false, `Cursor hooks: ${unreadable3}; fix or move it, then run agntz-scan init`);
    else console.log(hasCursor() ? "--    Cursor found; its hooks are not installed (agntz-scan init installs them)" : "--    Cursor not found");
  }
  const grok = grokVersion();
  if (grokInstalled()) {
    const problem = grokProblem();
    line(!problem && current, `grok hooks in ${grokHooksPath()} (${problem ? `${problem}: run agntz-scan init` : copy()})`);
  } else {
    console.log(grok ? `--    grok ${grok} found; its hooks are not installed (agntz-scan init installs them)` : "--    grok not found on PATH");
  }
  const codex = codexVersion();
  if (codex) line(atLeast(codex, MIN_CODEX), `Codex ${codex.join(".")} (${MIN_CODEX.join(".")} or later)`);
  if (codexInstalled()) {
    const problem = codexProblem();
    line(!problem && current, `Codex hooks in ${codexHooksPath()} (${problem ? `${problem}: run agntz-scan init` : copy()})`);
    const status = codex ? await codexHookStatus() : null;
    if (!status) {
      line(false, "Codex could not be asked whether it runs them (codex app-server, hooks/list): open Codex and check /hooks");
    } else {
      const problem2 = codexLoadProblem(status);
      if (problem2) line(false, `Codex could not load its hooks: ${problem2}`);
      for (const warning of status.warnings) if (warning !== problem2) console.log(`--    Codex: ${warning}`);
      const off = Object.entries(status.trust).filter(([, trust]) => trust !== "trusted" && trust !== "managed");
      line(
        off.length === 0,
        off.length === 0 ? "Codex runs them (enabled and trusted)" : `Codex skips them until you turn them on and trust them: open Codex and review them in /hooks (${off.map(([event, trust]) => `${event} ${trust}`).join(", ")})`
      );
    }
  } else {
    const unreadable3 = codexUnreadable();
    if (unreadable3) line(false, `Codex loads none of its hooks: ${unreadable3}; fix or move it, then run agntz-scan init`);
    else console.log(codex ? `--    Codex found; its hooks are not installed (agntz-scan init installs them)` : "--    Codex not found on PATH");
  }
  return ok ? 0 : 1;
}
async function init() {
  const claude = claudeVersion();
  const copilot = copilotVersion();
  const cursor = hasCursor();
  const grok = grokVersion();
  const codex = codexVersion();
  if (!claude && !copilot && !cursor && !grok && !codex) {
    console.error("No supported coding agent found: Claude Code, Copilot CLI, Cursor, grok or Codex. Install one first, then run agntz-scan init again.");
    return 1;
  }
  let installed = 0;
  let failed = 0;
  let claudeInstalled = false;
  const clients = [];
  if (claude && !atLeast(claude, MIN_CLAUDE)) {
    console.error(`Claude Code ${claude.join(".")} is older than ${MIN_CLAUDE.join(".")}: skipped. Run claude update, then agntz-scan init again.`);
    failed++;
  } else if (claude) {
    const install = spawnSync4("claude", ["plugin", "install", "agntz-scan", "--marketplace", MARKETPLACE], { stdio: "inherit" });
    claudeInstalled = install.status === 0;
    claudeInstalled ? installed++ : failed++;
    if (claudeInstalled) clients.push("Claude Code");
  }
  if (copilot && !atLeast(copilot, MIN_COPILOT)) {
    console.error(`Copilot CLI ${copilot.join(".")} is older than ${MIN_COPILOT.join(".")}: skipped. Update it, then agntz-scan init again.`);
    failed++;
  } else if (copilot) {
    spawnSync4("copilot", ["plugin", "marketplace", "add", MARKETPLACE], { stdio: "inherit" });
    const install = spawnSync4("copilot", ["plugin", "install", "agntz-scan@agntz"], { stdio: "inherit" });
    install.status === 0 ? installed++ : failed++;
    if (install.status === 0) clients.push("GitHub Copilot");
  }
  if (codex && !atLeast(codex, MIN_CODEX)) {
    console.error(`Codex ${codex.join(".")} is older than ${MIN_CODEX.join(".")}: skipped. Run codex update, then agntz-scan init again.`);
    failed++;
  }
  const codexOk = Boolean(codex && atLeast(codex, MIN_CODEX));
  let codexRefusal = null;
  if (codexOk && existsSync3(codexHooksPath())) {
    const status = await codexHookStatus();
    const problem = status ? codexLoadProblem(status) : null;
    if (!status) codexRefusal = `Codex could not be asked whether it loads ${codexHooksPath()} (codex app-server); left as it is`;
    else if (problem) codexRefusal = `Codex cannot load ${codexHooksPath()}: ${problem}; fix or move it`;
  }
  const codexInstall = (script2) => {
    if (codexRefusal) throw new Error(`${codexRefusal}, then run agntz-scan init again`);
    installCodex(script2);
  };
  const script = runtime.script;
  for (const [found, name, install, path, note] of [
    [cursor, "Cursor", installCursor, cursorHooksPath(), ""],
    [Boolean(grok), "Grok Build", installGrok, grokHooksPath(), ""],
    [codexOk, "Codex", codexInstall, codexHooksPath(), ". Open Codex and trust them in /hooks: until then Codex skips them"]
  ]) {
    if (!found) continue;
    try {
      if (!script) throw new Error("cannot tell where this program is");
      install(script);
      console.log(`${name}: hooks installed in ${path}${note}`);
      clients.push(name);
      installed++;
    } catch (error) {
      console.error(`${name}: not installed: ${describe(error)}`);
      failed++;
    }
  }
  if (!installed) return 1;
  if (!load()) {
    if (!process.env.AGNTZ_SCAN_CLIENT && clients[0]) process.env.AGNTZ_SCAN_CLIENT = clients[0];
    await login([]);
  }
  const health = await doctor();
  return failed ? 1 : health;
}
async function hook(agent, name) {
  if (agent !== "claude" && !((agent === "copilot" || agent === "cursor" || agent === "codex") && name)) {
    console.error(`usage: agntz-scan hook claude | agntz-scan hook codex <event> | agntz-scan hook copilot <event> | agntz-scan hook cursor <event>`);
    return 2;
  }
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = Buffer.concat(chunks).toString("utf8");
  if (agent === "cursor") {
    const answer2 = await handleInput2(name, input);
    process.stdout.write(JSON.stringify(answer2.output));
    if (answer2.exit === 2) process.stderr.write(`${String(answer2.output.agent_message)}
`);
    return answer2.exit;
  }
  if (agent === "codex") {
    let output2;
    try {
      output2 = await handleCodex(name, JSON.parse(input));
    } catch (error) {
      process.stderr.write(`${error instanceof SyntaxError ? "agntz could not read this hook event" : describe(error)}
`);
      return 2;
    }
    if (output2) process.stdout.write(JSON.stringify(output2));
    return 0;
  }
  const output = agent === "claude" ? await handle(JSON.parse(input)) : await handleInput(name, input);
  if (output) process.stdout.write(JSON.stringify(output));
  return agent === "copilot" && output?.permissionDecision === "deny" ? 2 : 0;
}
async function scanWithToken(path, out) {
  try {
    const released = await scanFile2(path, { timeoutMs: scanDeadlineMs() });
    if (out) writeFileSync5(out, released.data);
    const { scanId, decision: decision2, release, contentType, filename } = released;
    console.log(JSON.stringify({ scanId, decision: decision2, release, contentType, filename, out: out ? resolve6(out) : null }, null, 2));
    return 0;
  } catch (error) {
    if (!(error instanceof NotAllowedError)) throw error;
    console.log(JSON.stringify({ scanId: error.scanId, decision: error.decision, release: error.release }, null, 2));
    return 1;
  }
}
async function scan(args) {
  const at = args.indexOf("--out");
  const out = at === -1 ? void 0 : args[at + 1];
  const rest = at === -1 ? args : args.filter((_, i) => i !== at && i !== at + 1);
  const file = rest[0];
  if (!file || rest.length > 1 || at !== -1 && !out) {
    console.error("usage: agntz-scan scan <file> [--out <path>]");
    return 2;
  }
  if (process.env.AGNTZ_API_TOKEN) return scanWithToken(resolve6(file), out);
  const credential = load();
  if (!credential) {
    console.error("Not signed in: run agntz-scan login, or set AGNTZ_API_TOKEN");
    return 1;
  }
  const path = resolve6(file);
  const found = scope(path, "/nonexistent-project");
  if (!found || "problem" in found) {
    console.error(`${path}: ${found ? found.problem : "not a file type agntz scans"}`);
    return 2;
  }
  const { released, ...verdict2 } = await scanFile(credential, found.path, found.type, Date.now() + scanDeadlineMs(), void 0, Boolean(out));
  console.log(JSON.stringify(verdict2, null, 2));
  const artifact = verdict2.release?.allowed ? verdict2.release.artifact?.type : void 0;
  if (verdict2.decision.outcome !== "allow" || !artifact || artifact !== verdict2.decision.recommended_artifact) return 1;
  if (artifact === "sanitized" && !verdict2.sanitizedPath) return 1;
  if (out) {
    if (!released) return 1;
    writeFileSync5(out, released);
  }
  return 0;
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
      return scan(args);
    case "hook":
      return hook(args[0], args[1]);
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
var fail = (error) => {
  console.error(`agntz-scan: ${describe(error)}`);
  process.exit(2);
};
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);
main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`agntz-scan: ${describe(error)}`);
    process.exitCode = 2;
  }
);
