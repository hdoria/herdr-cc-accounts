// cc-accounts: Claude Code accounts side by side. Each account is its own CLAUDE_CONFIG_DIR under
// ~/.claude-accounts/<name>/; the default account is plain ~/.claude. The filesystem is the registry.
// Never writes to ~/.claude or ~/.claude.json and never reads a credential: it only asks whether a login exists.
// The `cc-accounts` file beside this one is the entry point and only calls `main`.

/** @import { Stats } from "node:fs" */

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, constants as osConstants, userInfo } from "node:os";
import nodePath from "node:path";
import { isatty } from "node:tty";

import { ACCOUNT_NAME, DEFAULT_ACCOUNT as DEFAULT, nameProblem } from "./model.js";

// What each entry of ~/.claude becomes inside an account. The single source of truth.
const SHARING = Object.freeze({
  // The user's own configuration: linked to ~/.claude.
  link: [
    "agents",
    "commands",
    "skills",
    "plugins",
    "hooks",
    "output-styles",
    "CLAUDE.md",
    "settings.json",
    "keybindings.json",
  ],
  // Also linked, so `--resume` finds a conversation started in any account.
  history: ["projects", "todos", "plans", "file-history", "shell-snapshots", "history.jsonl"],
  // Account or runtime state: never linked.
  private: {
    names: [
      ".credentials.json",
      ".claude.json",
      ".last-cleanup",
      ".DS_Store",
      "sessions",
      "session-env",
      "statsig",
      "telemetry",
      "logs",
      "debug",
      "ide",
      "cache",
      "backups",
      "chrome",
      "paste-cache",
      "state",
      "tasks",
      "teams",
      "mcp-needs-auth-cache.json",
      "active-time.json",
      "antproto.json",
      "api-dumps",
      "bridge-spawn",
      "ccr",
      "ccr-home-seed.json",
      "computer-use.lock",
      "downloads",
      "dump-prompts",
      "feedback",
      "feedback-bundles",
      "file-transfers",
      "gh-pr-status-cache.json",
      "hfi-auth.json",
      "image-cache",
      "jobs",
      "local",
      "local-settings",
      "loop.md",
      "mcp-discovery-cache",
      "mcp-skill-archives",
      "project-settings",
      "remote",
      "remote-control",
      "scratch",
      "seed-admin",
      "server-sessions.json",
      "server.lock",
      "shares",
      "startup-perf",
      "stats-cache.json",
      "storage-v2",
      "systemd",
      "traces",
      "uploads",
      "usage-data",
    ],
    prefixes: ["daemon", "agent-memory", "policy-limits.json", "remote-settings.json"],
  },
  // Copied from ~/.claude.json into <account>/.claude.json, merged.
  state: {
    top: ["mcpServers"],
    project: [
      "mcpServers",
      "allowedTools",
      "hasTrustDialogAccepted",
      "enabledMcpjsonServers",
      "disabledMcpjsonServers",
    ],
  },
  // Array keys inside `state` that merge as a union (source first) instead of being replaced.
  union: ["allowedTools", "enabledMcpjsonServers", "disabledMcpjsonServers"],
});

const UNKNOWN = "unknown";

/** @typedef {Record<string, unknown>} JsonObject */
/** @typedef {{ name: string, dir: string | null }} AccountRef */
/** @typedef {{ write(text: string): unknown }} Output */
/** @typedef {{ changes: string[], warnings: string[] }} SyncReport */

/**
 * @param {unknown} e - The caught value to inspect.
 * @param {string} code - The error code to compare with.
 */
const hasCode = (e, code) => e instanceof Error && "code" in e && e.code === code;

/** @param {unknown} e - The caught value. */
const messageOf = (e) => (e instanceof Error ? e.message : String(e));

class CliError extends Error {
  /**
   * @param {string} message - What the person is told.
   * @param {number} [exitCode] - The process exit code, 1 by default.
   */
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

const WINDOWS = process.platform === "win32";

// Windows sets USERPROFILE, not HOME; os.homedir() reads it there.
const home = () => {
  const h = process.env.HOME;
  if (h !== undefined && h !== "") {
    return h;
  }
  if (!WINDOWS) {
    throw new CliError("the HOME variable is not set");
  }
  return homedir();
};
const sourceDir = () => nodePath.join(home(), ".claude");
const sourceState = () => nodePath.join(home(), ".claude.json");
const accountsRoot = () => nodePath.join(home(), ".claude-accounts");
/** @param {string} path - An absolute path. */
const short = (path) => (path.startsWith(home()) ? `~${path.slice(home().length)}` : path);

/**
 * @param {unknown} v - The value to test.
 * @returns {v is JsonObject} Whether the value is a plain JSON object, not null and not an array.
 */
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * @param {string} path - The path to look at.
 * @returns {Stats | null} The stat of the entry without following a link, or null when it is missing.
 */
const lstatOrNull = (path) => {
  try {
    return lstatSync(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  }
};

// Another sync can move a link away between its lstat and this read.
/** @param {string} path - The link to read. */
const linkTargetOrNull = (path) => {
  try {
    return readlinkSync(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  }
};

/** @param {string} path - The path to resolve. */
const realpathOrNull = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

/** @param {string} name - The name of an entry of ~/.claude. */
const classify = (name) => {
  if (SHARING.link.includes(name)) {
    return "link";
  }
  if (SHARING.history.includes(name)) {
    return "history";
  }
  const { names, prefixes } = SHARING.private;
  if (names.includes(name) || prefixes.some((p) => name.startsWith(p))) {
    return "private";
  }
  return null;
};

/**
 * @param {string} child - The path that may sit inside the parent.
 * @param {string} parent - The folder it is compared against.
 * @returns {boolean} Whether the child is the parent or below it.
 */
const inside = (child, parent) => child === parent || child.startsWith(parent + nodePath.sep);

// A symlinked or ~/.claude-overlapping root would make links and writes land in the wrong place.
// A root that does not exist yet is judged by where it would land: the real parent plus its name.
const assertSafeRoot = () => {
  const root = accountsRoot();
  const stat = lstatOrNull(root);
  if (!stat) {
    const source = realpathOrNull(sourceDir());
    const parent = realpathOrNull(nodePath.dirname(root));
    if (source !== null && parent !== null && inside(nodePath.join(parent, nodePath.basename(root)), source)) {
      throw new CliError(`${short(root)} would be created inside ~/.claude; refusing to continue`);
    }
    return;
  }
  if (stat.isSymbolicLink()) {
    throw new CliError(`${short(root)} is a symbolic link; refusing to continue`);
  }
  if (!stat.isDirectory()) {
    throw new CliError(`${short(root)} is not a directory; refusing to continue`);
  }
  const source = realpathOrNull(sourceDir());
  if (source === null) {
    return;
  }
  const real = realpathSync(root);
  if (inside(real, source) || inside(source, real)) {
    throw new CliError(`${short(root)} and ~/.claude overlap on disk; refusing to continue`);
  }
};

// The display name of the implicit account (~/.claude). A missing, invalid or colliding file means "default".
const defaultName = () => {
  let text;
  try {
    text = readFileSync(nodePath.join(accountsRoot(), ".default-name"), "utf-8");
  } catch {
    return DEFAULT;
  }
  const name = text.replace(/\r?\n$/u, "");
  if (!ACCOUNT_NAME.test(name) || lstatOrNull(nodePath.join(accountsRoot(), name))) {
    return DEFAULT;
  }
  return name;
};

/** @param {string | undefined} name - The account name typed by the person. */
const validateName = (name) => {
  const problem = nameProblem(name ?? "", { reserved: [DEFAULT, defaultName()] });
  if (problem !== null) {
    throw new CliError(problem, 2);
  }
};

/** @returns {AccountRef[]} The default account first, then the others by name. */
const listAccounts = () => {
  const shown = defaultName();
  /** @type {import("node:fs").Dirent[]} */
  let entries = [];
  try {
    entries = readdirSync(accountsRoot(), { withFileTypes: true });
  } catch (error) {
    if (!hasCode(error, "ENOENT")) {
      throw error;
    }
  }
  const names = entries
    .filter((e) => e.isDirectory() && ACCOUNT_NAME.test(e.name) && e.name !== DEFAULT && e.name !== shown)
    .map((e) => e.name)
    .toSorted();
  return [{ name: shown, dir: null }, ...names.map((name) => ({ name, dir: nodePath.join(accountsRoot(), name) }))];
};

// Whether the account has a login, without reading it. On macOS Claude Code keeps the login in a generic
// Keychain item: the default account's is "Claude Code-credentials", the others' carry the first 8 hex digits of
// the sha256 of the config folder path (NFC) and the item's account is the user name. If
// CLAUDE_SECURESTORAGE_CONFIG_DIR is set it takes the place of the folder in that hash, for every account.
// The user name falls back to "claude-code-user" when it is not made of [a-zA-Z0-9._-], as Claude does.
// Only the exit code of `security find-generic-password` is used, never -w or -g, so the secret is not even
// requested. The login file <folder>/.credentials.json counts on macOS too, and is the only check elsewhere.
const KEYCHAIN_USER = /^[a-zA-Z0-9._-]+$/u;
const FALLBACK_USER = "claude-code-user";

/**
 * @param {string | null | undefined} dir - The account folder, or null for the default account.
 * @param {NodeJS.ProcessEnv} [env] - The environment to read.
 */
export const keychainService = (dir, env = process.env) => {
  const configured = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  const folder = configured === undefined || configured === "" ? dir : configured;
  if (folder === undefined || folder === null || folder === "") {
    return "Claude Code-credentials";
  }
  return `Claude Code-credentials-${createHash("sha256").update(folder.normalize("NFC")).digest("hex").slice(0, 8)}`;
};

/** @param {NodeJS.ProcessEnv} [env] - The environment to read. */
export const keychainUser = (env = process.env) => {
  const user = env.USER === undefined || env.USER === "" ? userInfo().username : env.USER;
  return KEYCHAIN_USER.test(user) ? user : FALLBACK_USER;
};

// A folder that cannot be looked into says nothing about the login file, so it counts as "no file" for that
// account only and the Keychain answers; it must not stop `ls` for every other account.
/** @param {string} path - The path of the login file. */
const hasLoginFile = (path) => {
  try {
    return lstatOrNull(path) !== null;
  } catch {
    return false;
  }
};

/** @param {{ dir: string | null }} account - The account to check; a null folder means the default one. */
const isSignedIn = ({ dir }) => {
  if (hasLoginFile(nodePath.join(dir ?? sourceDir(), ".credentials.json"))) {
    return true;
  }
  if (process.platform !== "darwin") {
    return false;
  }
  return (
    spawnSync("security", ["find-generic-password", "-s", keychainService(dir), "-a", keychainUser()], {
      stdio: "ignore",
    }).status === 0
  );
};

/** @param {string} name - The account name, or the display name of the default one. */
const resolveAccount = (name) => {
  const accounts = listAccounts();
  if (name === DEFAULT) {
    return accounts[0];
  }
  const account = accounts.find((a) => a.name === name);
  if (!account) {
    throw new CliError(`account "${name}" does not exist; create it with: cc-accounts add ${name}`);
  }
  return account;
};

/**
 * @param {string} path - The file to read.
 * @param {string} label - How the file is called in messages.
 * @returns {JsonObject | null} The parsed object, or null when the file does not exist.
 */
const readJsonObject = (path, label) => {
  let text;
  try {
    text = readFileSync(path, "utf-8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) {
      return null;
    }
    const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
    throw new CliError(`could not read ${label}: ${code ?? messageOf(error)}`);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new CliError(`${label} is not valid JSON; nothing was written`);
  }
  if (!isObject(value)) {
    throw new CliError(`${label} is not a JSON object; nothing was written`);
  }
  return value;
};

/**
 * @param {string} statePath - The path of a Claude state file.
 * @returns {string | null} The login email, or null when there is none.
 */
const emailOf = (statePath) => {
  try {
    return JSON.parse(readFileSync(statePath, "utf-8"))?.oauthAccount?.emailAddress ?? null;
  } catch {
    return null;
  }
};

// An account's own .claude.json is a plain file. A link there points at some other file (as `sync` also holds),
// whose email is not this account's, so it is not read.
/** @param {string} dir - The account folder. */
const accountEmail = (dir) => {
  const path = nodePath.join(dir, ".claude.json");
  try {
    if (lstatSync(path).isSymbolicLink()) {
      return null;
    }
  } catch {
    return null;
  }
  return emailOf(path);
};

// ---- state copied from ~/.claude.json ----

/**
 * @param {JsonObject} source - The object to copy from.
 * @param {string[]} keys - The keys to keep.
 */
const pick = (source, keys) => {
  /** @type {JsonObject} */
  const out = {};
  for (const key of keys) {
    if (Object.hasOwn(source, key)) {
      out[key] = source[key];
    }
  }
  return out;
};

/** @param {JsonObject} source - The parsed ~/.claude.json. */
const sharedState = (source) => {
  const out = pick(source, SHARING.state.top);
  if (isObject(source.projects)) {
    /** @type {Record<string, JsonObject>} */
    const projects = {};
    for (const [path, entry] of Object.entries(source.projects)) {
      if (!isObject(entry)) {
        continue;
      }
      const slice = pick(entry, SHARING.state.project);
      if (Object.keys(slice).length > 0) {
        projects[path] = slice;
      }
    }
    if (Object.keys(projects).length > 0) {
      out.projects = projects;
    }
  }
  return out;
};

// The source wins per key; what exists only in the account stays. Trust already granted is never lost.
// mcpServers is a union, so a server removed from the default account does not disappear from the others.
// allowedTools and the two server lists are unions too, source first, so nothing the account granted is lost.
/**
 * @param {string} key - The state key being merged.
 * @param {unknown} current - The value in the account.
 * @param {unknown} next - The value from ~/.claude.json.
 */
const mergeKey = (key, current, next) => {
  if (key === "mcpServers" && isObject(current) && isObject(next)) {
    return { ...current, ...next };
  }
  if (SHARING.union.includes(key) && Array.isArray(current) && Array.isArray(next)) {
    return unionOf(next, current);
  }
  if (key === "hasTrustDialogAccepted" && current === true) {
    return true;
  }
  return next;
};

/**
 * @param {unknown[]} first - The items that come first.
 * @param {unknown[]} second - The items that follow.
 */
const unionOf = (first, second) => {
  const seen = new Set();
  return [...first, ...second].filter((item) => {
    const id = JSON.stringify(item);
    const duplicate = seen.has(id);
    seen.add(id);
    return !duplicate;
  });
};

/**
 * @param {JsonObject} current - The account's own state.
 * @param {JsonObject} shared - The slice taken from ~/.claude.json.
 */
const mergeState = (current, shared) => {
  const out = { ...current };
  for (const [key, value] of Object.entries(shared)) {
    if (key !== "projects") {
      out[key] = mergeKey(key, current[key], value);
    } else if (current.projects === undefined || isObject(current.projects)) {
      /** @type {Record<string, unknown>} */
      const projects = { ...current.projects };
      for (const [path, slice] of isObject(value) ? Object.entries(value) : []) {
        if (!isObject(slice)) {
          continue;
        }
        const existing = projects[path];
        const own = isObject(existing) ? existing : {};
        const merged = { ...own };
        for (const [k, v] of Object.entries(slice)) {
          merged[k] = mergeKey(k, own[k], v);
        }
        projects[path] = merged;
      }
      out.projects = projects;
    }
  }
  return out;
};

// Windows refuses to replace a file another process has open at that moment (EPERM, EACCES or EBUSY), which
// lasts only as long as that process reads or writes it. So there the rename is tried again a few times.
const RENAME_TRIES = 10;
const RENAME_PAUSE_MS = 50;

/**
 * @param {string} from - The file to move.
 * @param {string} to - Where it goes.
 */
const renameReplacing = (from, to) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const busy = ["EPERM", "EACCES", "EBUSY"].some((code) => hasCode(error, code));
      if (!WINDOWS || !busy || attempt === RENAME_TRIES) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_PAUSE_MS);
    }
  }
};

/**
 * @param {string} target - The file to replace.
 * @param {string} content - The new content.
 */
const writeAtomic = (target, content) => {
  const temp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
    renameReplacing(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
};

/** @param {string} path - The file to describe. */
const fingerprint = (path) => {
  const stat = lstatOrNull(path);
  return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : "absent";
};

/**
 * @param {string} dir - The account folder.
 * @returns {{ warning?: string, content?: undefined } | { target: string, seen: string, content: string, warning?: undefined }} The file to write, or an empty object when nothing changes, or a warning.
 */
const planState = (dir) => {
  const source = readJsonObject(sourceState(), "~/.claude.json");
  if (!source) {
    return { warning: "~/.claude.json does not exist: state not replicated" };
  }
  const target = nodePath.join(dir, ".claude.json");
  const seen = fingerprint(target);
  const current = readJsonObject(target, short(target));
  const next = mergeState(current ?? {}, sharedState(source));
  const same = current ? JSON.stringify(next) === JSON.stringify(current) : Object.keys(next).length === 0;
  return same ? {} : { target, seen, content: `${JSON.stringify(next, null, 2)}\n` };
};

// Merges, then re-checks that the account file did not change meanwhile. If it did, merges once more
// instead of overwriting what the other writer just saved. An invalid JSON aborts before any write.
/**
 * @param {string} dir - The account folder.
 * @param {{ beforeCommit?: () => void }} [options] - Hooks for the tests.
 * @returns {{ changed: boolean, warning?: string }} Whether the file changed, and a warning when it could not be synced.
 */
export const syncState = (dir, { beforeCommit } = {}) => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const plan = planState(dir);
    if (plan.content === undefined) {
      return { changed: false, warning: plan.warning };
    }
    beforeCommit?.();
    if (fingerprint(plan.target) === plan.seen) {
      writeAtomic(plan.target, plan.content);
      return { changed: true };
    }
  }
  throw new CliError(`${short(nodePath.join(dir, ".claude.json"))} kept changing while syncing; run sync again`);
};

// ---- links ----

// Unique by construction (time, pid and 48 random bits), so two processes never pick the same name.
// A rename silently replaces a file at its destination, which is why the name must never repeat;
// the lstat only guards the astronomically unlikely clash and a leftover from an earlier run.
/** @param {string} path - The entry to move aside. */
const divergentName = (path) => {
  for (;;) {
    const candidate = `${path}.divergent-${Math.floor(Date.now() / 1000)}-${process.pid}-${randomBytes(3).toString("hex")}`;
    if (!lstatOrNull(candidate)) {
      return candidate;
    }
  }
};

/** @param {Stats} stat - The stat of the entry in the way. */
const describeIntruder = (stat) => {
  if (stat.isSymbolicLink()) {
    return "was a link to another target";
  }
  return stat.isDirectory() ? "was a regular folder" : "was a regular file";
};

/**
 * @param {Stats} a - The first stat.
 * @param {Stats} b - The second stat.
 */
const sameEntry = (a, b) => a.ino === b.ino && a.dev === b.dev;

// Concurrent syncs can create or move the same entry between our check and our write, so every
// failure of that kind re-reads the target instead of trusting the earlier look. Content that is
// moved aside is never overwritten (unique name) and never lost to a stale look: the entry is
// re-checked by inode right before the rename and by content right after it.
/**
 * @param {string} source - What the link points to.
 * @param {string} target - Where the link goes.
 * @param {string} name - The entry name, for messages.
 * @returns {string | null} A note about what was repaired or created, or null when nothing changed.
 */
const ensureLink = (source, target, name) => {
  /** @type {string | null} */
  let note = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const stat = lstatOrNull(target);
    if (stat?.isSymbolicLink() === true && linkTargetOrNull(target) === source) {
      return note;
    }
    if (stat) {
      const now = lstatOrNull(target);
      if (!now || !sameEntry(now, stat)) {
        continue;
      }
      const kept = divergentName(target);
      try {
        renameReplacing(target, kept);
      } catch (error) {
        if (hasCode(error, "ENOENT")) {
          continue;
        }
        throw error;
      }
      const moved = lstatOrNull(kept);
      if (moved?.isSymbolicLink() === true && linkTargetOrNull(kept) === source) {
        rmSync(kept, { force: true });
      } else {
        note = `repaired: ${name} ${describeIntruder(moved ?? stat)}; kept as ${nodePath.basename(kept)} and link recreated`;
      }
    }
    try {
      symlinkSync(source, target, linkType(source));
      return note ?? `link created: ${name}`;
    } catch (error) {
      if (WINDOWS && hasCode(error, "EPERM")) {
        throw new CliError(
          `could not link ${name}: Windows creates links to files only with Developer Mode on (Settings › System › For developers)`,
        );
      }
      if (!hasCode(error, "EEXIST") && !hasCode(error, "ENOENT")) {
        throw error;
      }
    }
  }
  throw new CliError(`could not link ${name}: the account folder is changing concurrently; run sync again`);
};

// A junction needs no privilege on Windows, but only a folder can be one; a link to a file needs Developer Mode.
/**
 * @param {string} source - What the link points to.
 * @returns {"junction" | "file" | null} The kind of link Windows needs, null elsewhere.
 */
const linkType = (source) => {
  if (!WINDOWS) {
    return null;
  }
  try {
    return statSync(source).isDirectory() ? "junction" : "file";
  } catch {
    return "file";
  }
};

/** @param {string} dir - The account folder. */
const applyLinks = (dir) => {
  const changes = [];
  for (const name of [...SHARING.link, ...SHARING.history]) {
    const source = nodePath.join(sourceDir(), name);
    if (!lstatOrNull(source)) {
      continue;
    }
    const change = ensureLink(source, nodePath.join(dir, name), name);
    if (change !== null) {
      changes.push(change);
    }
  }
  return changes;
};

// The shared settings.json applies to every account, including these credential-shaped keys.
const sharedCredentialSettings = () => {
  let settings;
  try {
    settings = JSON.parse(readFileSync(nodePath.join(sourceDir(), "settings.json"), "utf-8"));
  } catch {
    return [];
  }
  if (!isObject(settings)) {
    return [];
  }
  const found = [];
  if (Object.hasOwn(settings, "apiKeyHelper")) {
    found.push("apiKeyHelper");
  }
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
    if (isObject(settings.env) && Object.hasOwn(settings.env, key)) {
      found.push(`env.${key}`);
    }
  }
  return found;
};

// Observations about ~/.claude that hold for the whole run, not for one account.
const diagnoseSource = () => {
  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  let entries = [];
  try {
    entries = readdirSync(sourceDir());
  } catch (error) {
    if (!hasCode(error, "ENOENT")) {
      throw error;
    }
    return ["~/.claude does not exist: nothing to share"];
  }
  const missing = [...SHARING.link, ...SHARING.history].filter((n) => !entries.includes(n));
  if (missing.length > 0) {
    warnings.push(`skipped, missing in ~/.claude (not created): ${missing.join(", ")}`);
  }
  const unclassified = entries.filter((n) => classify(n) === null).toSorted();
  if (unclassified.length > 0) {
    warnings.push(`unclassified in ~/.claude, review the sharing table: ${unclassified.join(", ")}`);
  }
  const credentials = sharedCredentialSettings();
  if (credentials.length > 0) {
    warnings.push(
      `shared settings.json sets ${credentials.join(", ")}; it applies to every account, not only the default one`,
    );
  }
  return warnings;
};

// A link in place of an account's own file would make a write land somewhere else, so it is refused.
/** @param {string} dir - The account folder. */
const assertNoLinkedPrivateFiles = (dir) => {
  for (const name of [".claude.json", ".credentials.json"]) {
    if (lstatOrNull(nodePath.join(dir, name))?.isSymbolicLink() === true) {
      throw new CliError(`${short(nodePath.join(dir, name))} is a symbolic link; refusing to write through it`);
    }
  }
};

// Reapplies the sharing table to one account. Idempotent: returns only what changed.
// With `lenient`, a state problem becomes a warning and the links are still applied.
/**
 * @param {AccountRef} account - The account to sync.
 * @param {{ lenient?: boolean }} [options] - Whether a problem becomes a warning.
 * @returns {SyncReport} What changed and what to warn about.
 */
const syncAccount = (account, { lenient = false } = {}) => {
  if (account.dir === null) {
    throw new CliError(`"${account.name}" is ~/.claude itself: there is nothing to sync`, 2);
  }
  const changes = [];
  const warnings = [];
  try {
    assertNoLinkedPrivateFiles(account.dir);
    const result = syncState(account.dir);
    if (result.changed) {
      changes.push("state: mcpServers and project trust copied into .claude.json");
    }
    if (result.warning !== undefined) {
      warnings.push(result.warning);
    }
  } catch (error) {
    if (!lenient || !(error instanceof CliError)) {
      throw error;
    }
    warnings.push(error.message);
  }
  changes.push(...applyLinks(account.dir));
  return { changes, warnings };
};

/**
 * @param {string} name - The account name.
 * @param {SyncReport} syncReport - What the sync changed and warned about.
 * @param {Output} out - Where the text is written.
 */
const report = (name, { changes, warnings }, out) => {
  out.write(`${name}:\n`);
  for (const c of changes) {
    out.write(`  ${c}\n`);
  }
  for (const w of warnings) {
    out.write(`  warning: ${w}\n`);
  }
  if (changes.length === 0) {
    out.write("  nothing to change\n");
  }
};

// ---- commands ----

// The `divergent` field of `ls --json` is the account's own content (see ownContent), under the name the panel
// already reads. An unreadable folder lists nothing here, and `remove` then refuses by itself.
/** @param {string} dir - The account folder. */
const ownOrNone = (dir) => {
  try {
    return ownContent(dir);
  } catch {
    return [];
  }
};

/** @param {string[]} args - The arguments after the command name. */
const cmdLs = (args) => {
  const json = args.includes("--json");
  if (args.some((a) => a !== "--json")) {
    throw new CliError("usage: cc-accounts ls [--json]", 2);
  }
  const demo = isDemo();
  // The default account keeps its state in ~/.claude.json, the others inside their own folder.
  const accounts = demo
    ? DEMO_ACCOUNTS
    : listAccounts().map(({ name, dir }) => ({
        name,
        dir,
        email: dir === null ? emailOf(sourceState()) : accountEmail(dir),
        signedIn: isSignedIn({ dir }),
        divergent: dir === null ? [] : ownOrNone(dir),
      }));
  if (json) {
    process.stdout.write(`${JSON.stringify({ demo, accounts }, null, 2)}\n`);
    return;
  }
  if (demo) {
    process.stdout.write("demo mode: sample accounts, nothing is read from this machine\n");
  }
  const width = Math.max(...accounts.map((a) => a.name.length));
  for (const a of accounts) {
    const email = a.email ?? "(not logged in)";
    const status = a.signedIn ? "signed in" : "not signed in";
    process.stdout.write(
      `${a.name.padEnd(width)}  ${email.padEnd(32)}  ${status.padEnd(13)}  ${a.dir === null ? "~/.claude (default)" : short(a.dir)}\n`,
    );
  }
};

// Demo mode is a flag file. While it exists `ls` lists fixed sample accounts, so a screenshot shows no real data.
const demoFlag = () => nodePath.join(accountsRoot(), ".demo");
const isDemo = () => lstatOrNull(demoFlag()) !== null;

const DEMO_ACCOUNTS = Object.freeze([
  { name: "personal", dir: null, email: "personal@example.com", signedIn: true },
  { name: "client", dir: "~/.claude-accounts/client", email: "client@example.com", signedIn: false },
  { name: "work", dir: "~/.claude-accounts/work", email: "work@example.com", signedIn: true },
]);

/** @param {string[]} args - The arguments after the command name. */
const cmdDemo = (args) => {
  const [mode] = args;
  if (args.length !== 1 || (mode !== "on" && mode !== "off")) {
    throw new CliError("usage: cc-accounts demo on|off", 2);
  }
  if (mode === "off") {
    rmSync(demoFlag(), { force: true });
    process.stdout.write("demo mode off\n");
    return;
  }
  mkdirSync(accountsRoot(), { recursive: true, mode: 0o700 });
  assertSafeRoot();
  if (!isDemo()) {
    writeFileSync(demoFlag(), "", { mode: 0o600 });
  }
  process.stdout.write("demo mode on: ls lists sample accounts until you run: cc-accounts demo off\n");
};

/** @param {string[]} args - The arguments after the command name. */
const cmdAdd = (args) => {
  if (args.length !== 1) {
    throw new CliError("usage: cc-accounts add <name>", 2);
  }
  const [name] = args;
  validateName(name);
  const dir = nodePath.join(accountsRoot(), name);
  const existed = Boolean(lstatOrNull(dir));
  mkdirSync(accountsRoot(), { recursive: true, mode: 0o700 });
  assertSafeRoot();
  mkdirSync(dir, { mode: 0o700, recursive: true });
  process.stdout.write(
    existed ? `account ${name} already existed at ${short(dir)}\n` : `account ${name} created at ${short(dir)}\n`,
  );
  report(name, syncAccount(resolveAccount(name)), process.stdout);
  for (const w of diagnoseSource()) {
    process.stdout.write(`warning: ${w}\n`);
  }
  if (!existed) {
    process.stdout.write(`still to do: log in. Open a tab with "cc-accounts run ${name}" and use /login\n`);
  }
};

/** @param {string[]} args - The arguments after the command name. */
const cmdSync = (args) => {
  if (args.length > 1) {
    throw new CliError("usage: cc-accounts sync [<name>]", 2);
  }
  const targets = args[0] ? [resolveAccount(args[0])] : listAccounts().slice(1);
  if (targets.length === 0) {
    process.stdout.write("no account besides the default one; create one with: cc-accounts add <name>\n");
    return;
  }
  for (const account of targets) {
    report(account.name, syncAccount(account), process.stdout);
  }
  for (const w of diagnoseSource()) {
    process.stdout.write(`warning: ${w}\n`);
  }
};

/** @param {string[]} args - The arguments after the command name. */
const cmdRun = (args) => {
  const [name, ...rest] = args;
  if (!name) {
    throw new CliError("usage: cc-accounts run <name> [args...]", 2);
  }
  const account = resolveAccount(name);
  const env = { ...process.env };
  if (account.dir === null) {
    delete env.CLAUDE_CONFIG_DIR;
  } else {
    try {
      const { changes, warnings } = syncAccount(account, { lenient: true });
      for (const c of changes) {
        process.stderr.write(`cc-accounts ${name}: ${c}\n`);
      }
      for (const w of warnings) {
        process.stderr.write(`cc-accounts ${name}: warning: ${w}\n`);
      }
    } catch (error) {
      process.stderr.write(`cc-accounts ${name}: warning: sync failed (${messageOf(error)}); opening claude anyway\n`);
    }
    env.CLAUDE_CONFIG_DIR = account.dir;
  }
  // Node has no exec: the child inherits the terminal and this process only relays signals and the exit code.
  const child = spawn("claude", rest, { stdio: "inherit", env });
  if (WINDOWS) {
    process.on("SIGINT", () => {
      // The console hands ctrl-c to claude itself, and kill() on Windows ends a process outright, so relaying it
      // would end claude instead of interrupting it. This process only has to survive it.
    });
  }
  /** @type {NodeJS.Signals[]} */
  const relayed = WINDOWS ? ["SIGTERM", "SIGHUP"] : ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];
  for (const signal of relayed) {
    process.on(signal, () => {
      child.kill(signal);
    });
  }
  child.on("error", (e) => {
    process.stderr.write(
      hasCode(e, "ENOENT") ? "cc-accounts: the claude command is not on PATH\n" : `cc-accounts: ${e.message}\n`,
    );
    process.exit(hasCode(e, "ENOENT") ? 127 : 1);
  });
  child.on("exit", (code, signal) =>
    process.exit(code ?? 128 + (signal === null ? 0 : (osConstants.signals[signal] ?? 0))),
  );
};

/**
 * @param {string[]} args - The arguments for ps.
 * @returns {string | null} The output of ps without its final newline, or null when ps failed.
 */
const psLine = (args) => {
  const r = spawnSync("ps", args, { encoding: "utf-8" });
  return r.status === 0 ? r.stdout.replace(/\r?\n$/u, "") : null;
};

// Windows has no ps or pgrep: one query lists every process with its parent, executable and command line, and
// the questions of one command are answered from that list. Command lines lose their quotes, so a path with
// spaces reads as it does on macOS. A process of another user has no command line there, which reads as empty.
/** @typedef {Map<string, { parent: string, name: string, line: string }>} ProcessTable */

const PROCESS_QUERY =
  "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process | " +
  "Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress";
const PROCESS_TABLE_TIMEOUT_MS = 20_000;
// Node's default of 1 MiB is short of a busy desktop, where Chromium command lines alone can pass it.
const PROCESS_TABLE_MAX_BYTES = 32 * 1024 * 1024;

/**
 * @param {string} text - What the process query printed.
 * @returns {ProcessTable} The processes by pid.
 */
export const parseProcessTable = (text) => {
  // Windows PowerShell 5.1 can put a UTF-8 byte order mark ahead of redirected output.
  const value = JSON.parse(text.replace(/^﻿/u, ""));
  /** @type {ProcessTable} */
  const table = new Map();
  for (const row of Array.isArray(value) ? value : [value]) {
    if (!isObject(row) || !Number.isInteger(row.ProcessId)) {
      continue;
    }
    table.set(String(row.ProcessId), {
      parent: Number.isInteger(row.ParentProcessId) ? String(row.ParentProcessId) : "",
      name: typeof row.Name === "string" ? row.Name : "",
      line: typeof row.CommandLine === "string" ? row.CommandLine.replaceAll('"', "").trim() : "",
    });
  }
  return table;
};

/** @type {ProcessTable | null} */
let processes = null;

/** @returns {ProcessTable | null} A new list of the processes, or null when it could not be made. */
const listProcesses = () => {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PROCESS_QUERY], {
    encoding: "utf-8",
    timeout: PROCESS_TABLE_TIMEOUT_MS,
    maxBuffer: PROCESS_TABLE_MAX_BYTES,
    windowsHide: true,
  });
  if (hasCode(r.error, "ENOBUFS")) {
    process.stderr.write(`cc-accounts: the process list is larger than ${PROCESS_TABLE_MAX_BYTES} bytes\n`);
    return null;
  }
  if (r.error || r.status !== 0) {
    return null;
  }
  try {
    return parseProcessTable(r.stdout);
  } catch {
    return null;
  }
};

// Each question that must see the processes as they are now starts with this; the rest of it reads the same list.
const lookAtProcesses = () => {
  if (WINDOWS) {
    processes = listProcesses();
  }
};

/**
 * @param {string} pid - The process id.
 * @returns {string | null} The command line, or null when the process is not running.
 */
const commandLine = (pid) =>
  WINDOWS ? (processes?.get(pid)?.line ?? null) : psLine(["-ww", "-o", "command=", "-p", pid]);

/**
 * @param {string} pid - The process id.
 * @returns {string | null} The name of the executable, or null when it is not known.
 */
const executableName = (pid) =>
  WINDOWS ? (processes?.get(pid)?.name ?? null) : psLine(["-ww", "-o", "comm=", "-p", pid]);

/**
 * @param {string} pid - The process id.
 * @returns {string[] | null} The pids of its children, or null when they could not be listed.
 */
const childPids = (pid) => {
  if (!WINDOWS) {
    return pgrepPids(["-P", pid]);
  }
  if (processes === null) {
    return null;
  }
  return [...processes].filter(([, p]) => p.parent === pid).map(([child]) => child);
};

/**
 * @param {(p: { name: string, line: string }) => boolean} test - What the process must be.
 * @returns {string[] | null} The pids that pass, or null when the processes could not be listed.
 */
const pidsWhere = (test) => (processes === null ? null : [...processes].filter(([, p]) => test(p)).map(([pid]) => pid));

// Claude writes sessions/<pid>.json into the folder it runs in, which is how Windows tells the account: the
// environment of another process cannot be read there. Only a file whose pid matches counts, and a pid found in
// more than one folder (a file left by a Claude that died, its pid reused) is not told. Before the folder is
// trusted or the account logged in there is no such file yet, only sessions/<pid>.<hash>.key, which is never
// opened: its name alone places the process.
/**
 * @param {string} sessions - The sessions folder of an account.
 * @param {string} pid - The process id.
 */
const holdsSession = (sessions, pid) => {
  try {
    const value = JSON.parse(readFileSync(nodePath.join(sessions, `${pid}.json`), "utf-8"));
    if (isObject(value) && String(value.pid) === pid) {
      return true;
    }
  } catch {
    // no session file yet, or one that is not JSON
  }
  try {
    return readdirSync(sessions).some((name) => name.startsWith(`${pid}.`) && name.endsWith(".key"));
  } catch {
    return false;
  }
};

// A process Claude started (an MCP server, a hook) inherits its CLAUDE_CONFIG_DIR, as on macOS, but has no session
// file of its own: the nearest ancestor that has one tells its folder.
const MAX_ANCESTORS = 8;

/**
 * @param {string} pid - The process id.
 * @returns {string | null} The folder, empty for ~/.claude, or null when it cannot be told.
 */
const sessionConfigDir = (pid) => {
  const accounts = listAccounts();
  for (let at = pid, step = 0; at !== "" && step < MAX_ANCESTORS; at = processes?.get(at)?.parent ?? "", step += 1) {
    const found = accounts.filter(({ dir }) => holdsSession(nodePath.join(dir ?? sourceDir(), "sessions"), at));
    if (found.length > 1) {
      return null;
    }
    if (found.length === 1) {
      return found[0].dir ?? "";
    }
  }
  return null;
};

const knownAccounts = () => listAccounts().map((a) => ({ ...a, real: realpathOrNull(a.dir ?? sourceDir()) }));

// The process may be the `cc-accounts run <name>` wrapper, which sits in front of claude because Node
// cannot exec. It is recognized, never read: some stretch of the command line before " run " has to
// resolve on disk to this very script, so a path with spaces works and a name in the arguments proves nothing.
// Only a few places are tried (the first " run " markers, the first starts after an interpreter and its
// flags), so a long command line costs a fixed number of lookups, not one per pair of spaces.
const WRAPPER_MARKERS = 3;
const WRAPPER_STARTS = 4;

export const entryScript = () => realpathOrNull(process.argv[1] ?? "");

// This copy as a wrapper's argv can name it: the entry `cc-accounts` or the `cli.js` next to it, whichever the
// process that is asking was started through.
const ownScripts = () => [
  entryScript(),
  realpathOrNull(nodePath.join(import.meta.dirname, "cc-accounts")),
  realpathOrNull(import.meta.filename),
];

/**
 * @param {string} argvLine - The command line of the process.
 * @param {string | null | (string | null)[]} [self] - The path or paths of this script.
 */
export const isRunWrapper = (argvLine, self = ownScripts()) => {
  const own = [self].flat().filter((path) => path !== null);
  if (own.length === 0) {
    return false;
  }
  let at = argvLine.indexOf(" run ");
  for (let marker = 0; at !== -1 && marker < WRAPPER_MARKERS; marker += 1, at = argvLine.indexOf(" run ", at + 1)) {
    const head = argvLine.slice(0, at);
    let space = head.indexOf(" ");
    for (let start = 0; space !== -1 && start < WRAPPER_STARTS; start += 1, space = head.indexOf(" ", space + 1)) {
      const path = realpathOrNull(head.slice(space + 1));
      if (path !== null && own.includes(path)) {
        return true;
      }
    }
  }
  return false;
};

// A wrapper of some other copy of the CLI: its environment names no account either, so `default` would be a
// guess. Only the end of the path is looked at, which also catches a copy in a folder with spaces.
const OTHER_WRAPPER = /(?:^|[\s/\\])cc-accounts run(?:\s|$)/u;

// The account a wrapper that has no claude yet is about: the real folder of the name after `run`, "" when no such
// account exists (the wrapper then fails and starts nothing), null when the name cannot be read.
/** @param {string} line - The command line of the wrapper. */
const wrapperAccount = (line) => {
  const name =
    /(?:^|[\s/\\])cc-accounts run (?<name>\S+)/u.exec(line)?.groups?.name ??
    / run (?<name>\S+)/u.exec(line)?.groups?.name;
  if (name === undefined || !ACCOUNT_NAME.test(name)) {
    return null;
  }
  return knownAccounts().find((a) => a.name === name || (name === DEFAULT && a.dir === null))?.real ?? "";
};

// The wrapper's own environment says nothing: the account is set only in the environment of the claude it
// starts. So the answer comes from its children, and only when they all agree on a known account.
/**
 * @param {string} pid - The process id of the wrapper.
 * @param {ReturnType<typeof knownAccounts>} known - The known accounts with their real folders.
 * @returns {string} The account name, or unknown.
 */
const accountFromChildren = (pid, known) => {
  const children = childPids(pid) ?? [];
  const answers = new Set(
    children.map((child) => {
      const line = commandLine(child);
      return line === null ? UNKNOWN : accountFromEnvironment(child, line, known);
    }),
  );
  return answers.size === 1 && !answers.has(UNKNOWN) ? [...answers][0] : UNKNOWN;
};

// Separates argv from the environment by comparing `ps` with and without -E, and extracts only the value of
// CLAUDE_CONFIG_DIR: "" when it is not set, null when it cannot be told. Text from `ps` is never echoed.
// ps joins the variables with spaces, so a value can imitate a variable: a second CLAUDE_CONFIG_DIR= is
// unknown. A single one whose value is followed by what looks like another variable cannot be told from a
// value with spaces, and is read as the shorter one.
/**
 * @param {string} pid - The process id.
 * @param {string} argvLine - The command line of the process.
 * @returns {string | null} The CLAUDE_CONFIG_DIR of the process, empty when unset, or null when it cannot be told.
 */
const configDirOf = (pid, argvLine) => {
  if (WINDOWS) {
    return sessionConfigDir(pid);
  }
  const full = psLine(["-E", "-ww", "-o", "command=", "-p", pid]);
  if (full === null || !full.startsWith(argvLine)) {
    return null;
  }
  const environment = full.slice(argvLine.length);
  if (!/^\s+\S/u.test(environment)) {
    return null;
  }
  if ((environment.match(/(?:^|\s)CLAUDE_CONFIG_DIR=/gu) ?? []).length > 1) {
    return null;
  }
  return /(?:^|\s)CLAUDE_CONFIG_DIR=(?<value>.*?)(?=\s[^\s=]+=|$)/u.exec(environment)?.groups?.value ?? "";
};

// The result is matched against known accounts, so it is only ever a known account name or "unknown".
/**
 * @param {string} pid - The process id.
 * @param {string} argvLine - The command line of the process.
 * @param {ReturnType<typeof knownAccounts>} known - The known accounts with their real folders.
 * @returns {string} The account name, or unknown.
 */
const accountFromEnvironment = (pid, argvLine, known) => {
  const dir = configDirOf(pid, argvLine);
  if (dir === null) {
    return UNKNOWN;
  }
  if (dir === "") {
    return known[0].name;
  }
  const real = realpathOrNull(dir);
  if (real === null) {
    return UNKNOWN;
  }
  return known.find((a) => a.real === real)?.name ?? UNKNOWN;
};

// One line per pid, "<pid> <account|unknown>", so a caller with many panes asks once. A pid that is not
// running prints "unknown" and makes the exit code 1, after every line was printed.
/** @param {string[]} args - The arguments after the command name. */
const cmdWhich = (args) => {
  if (args.length === 0 || args.some((a) => !/^\d+$/u.test(a))) {
    throw new CliError("usage: cc-accounts which <pid> [<pid>...]", 2);
  }
  const known = knownAccounts();
  lookAtProcesses();
  const missing = [];
  for (const pid of args) {
    const argvLine = commandLine(pid);
    if (argvLine === null || argvLine.trim() === "") {
      missing.push(pid);
      process.stdout.write(`${pid} ${UNKNOWN}\n`);
      continue;
    }
    let name;
    if (isRunWrapper(argvLine)) {
      name = accountFromChildren(pid, known);
    } else if (OTHER_WRAPPER.test(argvLine)) {
      name = UNKNOWN;
    } else {
      name = accountFromEnvironment(pid, argvLine, known);
    }
    process.stdout.write(`${pid} ${name}\n`);
  }
  if (missing.length) {
    throw new CliError(`process ${missing.join(", ")} not running`);
  }
};

// The direct children of a process, one pid per line: the mod looks for a session file under each, since the
// pane's process can be the wrapper in front of claude. Only pids are printed.
/** @param {string[]} args - The arguments after the command name. */
const cmdChildren = (args) => {
  if (args.length !== 1 || !/^\d+$/u.test(args[0])) {
    throw new CliError("usage: cc-accounts children <pid>", 2);
  }
  lookAtProcesses();
  const children = childPids(args[0]);
  if (children === null) {
    throw new CliError("the running processes could not be listed");
  }
  for (const child of children) {
    process.stdout.write(`${child}\n`);
  }
};

// ---- remove ----

// The names `sync` gives to what it moves aside: <entry>.divergent-<seconds>-<pid>-<6 hex digits>.
const DIVERGENT_NAME = /^[A-Za-z0-9._-]+\.divergent-\d+-\d+-[0-9a-f]{6}$/u;
// `security` answers 44 (errSecItemNotFound) when the item is not there. 44 is the low byte of the OSStatus -25300.
const KEYCHAIN_NOT_FOUND = 44;
const KEYCHAIN_TIMEOUT_MS = 60_000;
const PROBE_TIMEOUT_MS = 5000;
const MAX_PROCESSES = 200;
const MAX_FOLDERS = 20_000;
const MAX_ANSWER_BYTES = 256;

// A name as it is shown and compared: whatever is not plain printable ASCII, a backslash or a comma becomes
// \u{hex}, so a name typed by someone else never reaches the terminal as it is and the list never splits wrongly.
/** @param {string} name - A folder entry name. */
const printable = (name) =>
  name.replaceAll(/[^\u0021-\u007E]|[\\,]/gu, (c) => `\\u{${c.codePointAt(0)?.toString(16)}}`);

// Runtime state that goes with the folder without a word: the table's private entries. `agent-memory` is the
// exception, memory that agents wrote and the person may want.
/** @param {string} name - A folder entry name. */
const discardable = (name) => classify(name) === "private" && !name.startsWith("agent-memory");

// Whether an entry that should be a link to ~/.claude is that link.
/**
 * @param {string} path - The path of the entry.
 * @param {string} name - The entry name in the sharing table.
 */
const isExpectedLink = (path, name) => {
  try {
    return lstatSync(path).isSymbolicLink() && readlinkSync(path) === nodePath.join(sourceDir(), name);
  } catch {
    return false;
  }
};

// The account's own content: what removal would delete that is neither runtime state nor the link the sharing
// table puts there. That is every `.divergent-*` file, every shared entry that is a real file or folder (or a
// link elsewhere) and anything the table does not know. Names come back printable and sorted.
/** @param {string} dir - The account folder. */
export const ownContent = (dir) =>
  readdirSync(dir)
    .filter((name) => {
      if (DIVERGENT_NAME.test(name)) {
        return true;
      }
      if (SHARING.link.includes(name) || SHARING.history.includes(name)) {
        return lstatOrNull(nodePath.join(dir, name)) !== null && !isExpectedLink(nodePath.join(dir, name), name);
      }
      return !discardable(name);
    })
    .map(printable)
    .toSorted();

// The account folder as it is on disk, only when it is a plain folder that sits directly inside the real accounts
// root. A link is never followed and the root itself never qualifies, so a swapped entry cannot aim the removal
// at ~/.claude or anywhere else.
/**
 * @param {string} dir - The account folder.
 * @param {string} root - The accounts root.
 */
export const removableFolder = (dir, root) => {
  const real = realpathOrNull(dir);
  const realRoot = realpathOrNull(root);
  if (
    lstatOrNull(dir)?.isDirectory() !== true ||
    real === null ||
    realRoot === null ||
    nodePath.dirname(real) !== realRoot
  ) {
    throw new CliError(`${short(dir)} is not a plain folder inside ${short(root)}; refusing to remove it`);
  }
  return real;
};

/**
 * @param {string[]} args - The arguments for pgrep.
 * @returns {string[] | null} the pids, or null when pgrep could not answer
 */
const pgrepPids = (args) => {
  const r = spawnSync("pgrep", args, { encoding: "utf-8", timeout: PROBE_TIMEOUT_MS });
  if (r.error || r.status === null || r.status > 1) {
    return null;
  }
  return r.status === 1 ? [] : r.stdout.split("\n").filter((line) => /^\d+$/u.test(line));
};

// A Claude does not have to be called `claude`: an npm install runs as `node <prefix>/bin/claude`, and `node -r`,
// `bun`, `nodejs`, `node22`, a path with a space or `cli.mjs` change what the command line looks like. So no form is
// recognized. `pgrep -f -i claude` takes every process of this user whose command line has the word in any case,
// and each one is read like the rest: its environment says whether it holds the account. Taking in a process too
// many can only turn "free" into "in use" or "unknown". What stays unseen is a Claude whose command line never says
// "claude" at all (a renamed copy, a launcher that loads it) and one whose environment `ps` does not show.
const CLAUDE_CANDIDATE = "claude";
const CLAUDE_WORD = /claude/iu;
// The executables a Claude can be: its own binary, or the runtime that loads it. Any other program (a shell, tmux,
// a binary of the system) that has "claude" in its command line only launched one, and that one is a process of
// its own, read on its own. So a program like that with an environment that cannot be read is not "unknown".
const CLAUDE_EXECUTABLE = /^(?:claude|node(?:js)?(?:\d[\d.]*)?|bun|deno)$/u;

// Whether the process runs as an executable that can be a Claude: the name of the program as the system keeps it,
// or the first word of its command line, without its folder. The name is lowercased here so the pattern needs
// no `i` flag, which together with `u` would also fold U+017F into "s".
/**
 * @param {string} pid - The process id to look at.
 * @param {string} line - Its command line.
 */
const mayBeClaude = (pid, line) => {
  const names = [executableName(pid), line.trim().split(/\s/u)[0]];
  return names.some(
    (name) =>
      name !== null &&
      CLAUDE_EXECUTABLE.test(
        nodePath
          .basename(name)
          .toLowerCase()
          .replace(/\.exe$/u, ""),
      ),
  );
};

/** @typedef {{ state: "free" | "busy" } | { state: "unknown", why: string }} AccountUse */
/** @typedef {{ claudes: string[] | null, wrappers: string[] | null, candidates: string[] | null }} Candidates */

/** @returns {Candidates} The processes to read, as pgrep finds them among this user's. */
const unixCandidates = () => {
  const owner = process.getuid ? ["-u", String(process.getuid())] : [];
  return {
    claudes: pgrepPids([...owner, "-x", "claude"]),
    wrappers: pgrepPids([...owner, "-f", "cc-accounts run"]),
    candidates: pgrepPids([...owner, "-f", "-i", CLAUDE_CANDIDATE]),
  };
};

// The Claude desktop app is also claude.exe, from its package or its own install folder. It never runs in an
// account folder, and with no session file of its own it would make every account read as "unknown".
const DESKTOP_APP = /\\(?:WindowsApps\\Claude_|AnthropicClaude\\)/iu;

// The same three searches over the process list. A process of another user shows no command line there, which
// leaves it out, as pgrep -u does on macOS.
/** @returns {Candidates} The processes to read. */
const windowsCandidates = () => {
  lookAtProcesses();
  return {
    claudes: pidsWhere(({ name, line }) => /^claude(?:\.exe)?$/iu.test(name) && line !== "" && !DESKTOP_APP.test(line)),
    wrappers: pidsWhere(({ line }) => line.includes("cc-accounts run")),
    candidates: pidsWhere(({ line }) => CLAUDE_WORD.test(line) && !DESKTOP_APP.test(line)),
  };
};

/** @type {AccountUse} */
const UNLISTED = { state: "unknown", why: "the running processes could not be listed" };

// Looks at each `cc-accounts run` wrapper: the children it already has are added to `certain`; a wrapper with no
// claude yet is judged by the name in its arguments. Answers only when that settles the whole question.
/**
 * @param {string[]} wrappers - The pids of the processes whose command line says `cc-accounts run`.
 * @param {string} real - The real path of the account folder being asked about.
 * @param {Set<string>} certain - The pids known to be a Claude, extended here with the wrappers' children.
 * @returns {AccountUse | null} The answer when a wrapper decides it, otherwise null.
 */
const checkWrappers = (wrappers, real, certain) => {
  for (const pid of wrappers) {
    const line = commandLine(pid);
    if (line === null || !(isRunWrapper(line) || OTHER_WRAPPER.test(line))) {
      continue;
    }
    const children = childPids(pid);
    if (children === null) {
      return UNLISTED;
    }
    if (children.length > 0) {
      for (const child of children) {
        certain.add(child);
      }
      continue;
    }
    // No claude yet: the name in its arguments says which account it is about, the same way for every copy.
    const wrapped = wrapperAccount(line);
    if (wrapped === null) {
      return { state: "unknown", why: 'a "cc-accounts run" wrapper has no claude to read yet' };
    }
    if (wrapped === real) {
      return { state: "busy" };
    }
  }
  return null;
};

// Reads the environment of every candidate. A process whose environment cannot be read blinds the answer when it
// is certainly a Claude, or when its command line says "claude" and its executable can be one.
/**
 * @param {Set<string>} pids - The processes to read.
 * @param {Set<string>} certain - The pids known to be a Claude.
 * @param {string} real - The real path of the account folder being asked about.
 * @returns {AccountUse} Busy when one runs in the folder, unknown when one could not be read, otherwise free.
 */
const readEnvironments = (pids, certain, real) => {
  let blind = false;
  for (const pid of pids) {
    const line = commandLine(pid);
    if (line === null || line.trim() === "") {
      continue;
    }
    const dir = configDirOf(pid, line);
    const unreadable = () => certain.has(pid) || (CLAUDE_WORD.test(line) && mayBeClaude(pid, line));
    if (dir === null) {
      blind ||= unreadable();
    } else if (dir !== "") {
      // A value that is relative, starts with "~" or does not resolve says where Claude looks only to the shell
      // that wrote it, so it is never "free".
      const where = nodePath.isAbsolute(dir) ? realpathOrNull(dir) : null;
      if (where === null) {
        blind ||= unreadable();
      } else if (where === real) {
        return { state: "busy" };
      }
    }
  }
  return blind ? { state: "unknown", why: "the environment of a claude process could not be read" } : { state: "free" };
};

// Whether a live process of this user runs in the account folder, read as `which` reads it: the environment of
// every process whose name or command line says "claude" and of the children of every `cc-accounts run` wrapper.
// Whatever cannot be read is "unknown", never "free".
/**
 * @param {string} real - The real path of the account folder.
 * @returns {AccountUse} Whether a running Claude uses the folder.
 */
const accountUse = (real) => {
  const { claudes, wrappers, candidates } = WINDOWS ? windowsCandidates() : unixCandidates();
  if (claudes === null || wrappers === null || candidates === null) {
    return UNLISTED;
  }
  if (candidates.length > MAX_PROCESSES) {
    return { state: "unknown", why: "too many candidate processes to check" };
  }
  // A process that is a Claude by name or by being a wrapper's child is never "free" when its environment is
  // unreadable. A candidate found only by its command line is the same when that line says "claude" and the
  // executable can be a Claude (see CLAUDE_EXECUTABLE).
  const certain = new Set(claudes);
  const decided = checkWrappers(wrappers, real, certain);
  if (decided !== null) {
    return decided;
  }
  const pids = new Set([...certain, ...candidates]);
  if (pids.size > MAX_PROCESSES) {
    return { state: "unknown", why: "too many claude processes to check" };
  }
  return readEnvironments(pids, certain, real);
};

/**
 * @param {import("node:child_process").SpawnSyncReturns<Buffer>} result - What `security` returned.
 * @returns {string} Why the Keychain step failed, in words.
 */
const securityFailure = (result) => {
  if (result.error !== undefined) {
    return hasCode(result.error, "ENOENT") ? "security is not on PATH" : "security could not run";
  }
  return result.signal === null ? `security exited ${result.status}` : `security was stopped by ${result.signal}`;
};

// Deletes the account's login item. Only `delete-generic-password -s <service> -a <user>` is run, with no output
// kept, so the secret is never requested. With CLAUDE_SECURESTORAGE_CONFIG_DIR set every account shares one item,
// which therefore stays. The folder is kept when the Keychain fails for any reason but "not found". A `security`
// that does not answer in time is killed, and then it is not known whether the item went.
/**
 * @param {string} dir - The account folder.
 * @param {number} timeoutMs - How long security may take, in milliseconds.
 * @returns {string} What happened to the Keychain item, in words.
 */
const deleteLogin = (dir, timeoutMs) => {
  if (process.platform !== "darwin") {
    return "none on this system (the login file goes with the folder)";
  }
  const sharedItem = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  if (sharedItem !== undefined && sharedItem !== "") {
    return "not touched: CLAUDE_SECURESTORAGE_CONFIG_DIR is set, so every account shares one item";
  }
  const r = spawnSync("security", ["delete-generic-password", "-s", keychainService(dir), "-a", keychainUser()], {
    stdio: "ignore",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  if (r.status === 0) {
    return "item deleted";
  }
  if (r.status === KEYCHAIN_NOT_FOUND) {
    return "no item found";
  }
  if (hasCode(r.error, "ETIMEDOUT")) {
    throw new CliError(
      `security did not answer within ${timeoutMs / 1000} s and was stopped; ` +
        "the Keychain item may still be there; the folder was kept",
    );
  }
  throw new CliError(`could not delete the Keychain item (${securityFailure(r)}); the folder was kept`);
};

// One line typed at the terminal, read a byte at a time so nothing is buffered past it.
const readAnswer = () => {
  const bytes = [];
  const one = Buffer.alloc(1);
  while (bytes.length < MAX_ANSWER_BYTES) {
    /** @type {number} */
    let n;
    try {
      n = readSync(0, one, 0, 1, null);
    } catch {
      break;
    }
    if (n === 0 || one[0] === 10) {
      break;
    }
    bytes.push(one[0]);
  }
  return Buffer.from(bytes).toString("utf-8");
};

/**
 * @param {string} name - The account name to type.
 * @param {() => string} answer - Reads one typed line.
 * @param {Output} out - Where the prompt is written.
 */
export const confirmedByName = (name, answer, out) => {
  out.write("Type the account name to confirm: ");
  return answer().trim() === name;
};

const REMOVE_USAGE = "usage: cc-accounts remove <name> [--yes] [--expect-own=<name,...>]";

/** @param {string} list - A comma separated list. */
const splitList = (list) => (list === "" ? [] : list.split(",").toSorted());

/**
 * @param {string[]} args - The arguments after remove.
 * @returns {{ name: string, yes: boolean, expectOwn: string[] | null }} The account name, whether --yes was given, and the content listed by --expect-own.
 */
const parseRemoveArgs = (args) => {
  let yes = false;
  /** @type {string[] | null} */
  let expectOwn = null;
  /** @type {string[]} */
  const rest = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--yes") {
      yes = true;
    } else if (arg === "--expect-own" || arg.startsWith("--expect-own=")) {
      if (arg === "--expect-own") {
        i += 1;
      }
      const value = arg === "--expect-own" ? args[i] : arg.slice("--expect-own=".length);
      if (value === undefined || expectOwn !== null) {
        throw new CliError(REMOVE_USAGE, 2);
      }
      expectOwn = splitList(value);
    } else {
      rest.push(arg);
    }
  }
  const [name] = rest;
  if (rest.length !== 1 || name.startsWith("-")) {
    throw new CliError(REMOVE_USAGE, 2);
  }
  return { name, yes, expectOwn };
};

/** @param {string} dir - The folder to identify. */
const identityOf = (dir) => {
  const stat = lstatSync(dir);
  return `${stat.dev}:${stat.ino}`;
};

/**
 * @param {string} name - The account being removed.
 * @returns {string} The folder of the account.
 */
const accountFolder = (name) => {
  const dir = listAccounts().find((a) => a.name === name)?.dir;
  if (dir === undefined || dir === null || dir === "") {
    throw new CliError(`account "${name}" does not exist`);
  }
  return dir;
};

/**
 * @param {string} name - The account being removed.
 * @param {string} dir - Its folder.
 * @param {string[]} own - Its own content, as listed now.
 * @param {{ yes: boolean, expectOwn: string[] | null }} confirmed - What the person already confirmed.
 */
const assertOwnContentConfirmed = (name, dir, own, { yes, expectOwn }) => {
  if (expectOwn !== null && expectOwn.join(",") !== own.join(",")) {
    throw new CliError(
      `the content of "${name}" is not what was listed${own.length > 0 ? `:\n  ${own.join("\n  ")}` : ""}\n` +
        "Check it and confirm again; nothing was removed",
    );
  }
  if (own.length > 0 && !yes) {
    throw new CliError(
      `${short(dir)} holds content of its own, deleted with it:\n  ${own.join("\n  ")}\n` +
        "Copy what you want to keep, then run again with --yes",
    );
  }
};

/**
 * @param {string} name - The account being removed.
 * @param {string} dir - Its folder.
 * @param {string[]} own - Its own content, as listed before the question.
 * @param {Output} out - Where the question is written.
 * @param {() => string} answer - Reads what the person typed.
 */
const askToRemove = (name, dir, own, out, answer) => {
  out.write(`This deletes ${short(dir)} and the account's login in the Keychain.\n`);
  if (!confirmedByName(name, answer, out)) {
    throw new CliError("not confirmed; nothing was removed");
  }
  if (ownContent(dir).join(",") !== own.join(",")) {
    throw new CliError("the content of the account changed while waiting; nothing was removed");
  }
};

/**
 * @param {string} dir - The folder that was checked.
 * @param {string} identity - Its identity when it was checked.
 * @param {string} keychain - What the Keychain step did, for the message.
 */
const recheckFolder = (dir, identity, keychain) => {
  try {
    assertSafeRoot();
    removableFolder(dir, accountsRoot());
    if (identityOf(dir) !== identity) {
      throw new CliError(`${short(dir)} is not the folder that was checked`);
    }
  } catch (error) {
    throw new CliError(
      `the account folder changed after it was checked (${messageOf(error)}); the folder was kept. ` +
        `Keychain: ${keychain}`,
    );
  }
};

/**
 * @param {string} name - The account being removed.
 * @param {string} dir - Its folder.
 * @param {string[]} own - Its own content, as listed when it was checked.
 * @param {string} real - The real path of the folder.
 * @param {string} keychain - What the Keychain step did, for the message.
 */
const recheckContent = (name, dir, own, real, keychain) => {
  try {
    if (ownContent(dir).join(",") !== own.join(",")) {
      throw new CliError(`the content of "${name}" changed after it was checked`);
    }
    assertNotInUse(name, real);
  } catch (error) {
    throw new CliError(`${messageOf(error)}; the Keychain step already ran (${keychain}); the folder was kept`);
  }
};

/**
 * @param {string} name - The account being removed.
 * @param {string} dir - Its folder.
 * @param {string} keychain - What the Keychain step did, for the message.
 */
const deleteFolder = (name, dir, keychain) => {
  try {
    rmSync(dir, { recursive: true });
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "unknown error";
    throw new CliError(
      `the folder of "${name}" could not be removed (${code}); the Keychain step already ran (${keychain}). ` +
        `Run "cc-accounts remove ${name} --yes" again to finish`,
    );
  }
};

// What the person confirmed: the account's own content (see ownContent) goes only with --yes, and with
// --expect-own it must be exactly the list the caller was shown. Hooks exist for the tests.
/**
 * @param {string} name - The account to remove.
 * @param {{ yes?: boolean, expectOwn?: string[] | null }} [options] - What the person already confirmed.
 * @param {{ out?: Output, answer?: () => string, hasTerminal?: () => boolean, keychainTimeoutMs?: number, beforeFolderCheck?: () => void }} [hooks] - Seams for the tests and the output stream.
 */
export const removeAccount = (name, { yes = false, expectOwn = null } = {}, hooks = {}) => {
  const {
    out = process.stdout,
    answer = readAnswer,
    hasTerminal = () => isatty(0) && isatty(1),
    keychainTimeoutMs = KEYCHAIN_TIMEOUT_MS,
  } = hooks;
  validateName(name);
  assertSafeRoot();
  const dir = accountFolder(name);
  const real = removableFolder(dir, accountsRoot());
  const identity = identityOf(dir);
  const own = ownContent(dir);
  assertOwnContentConfirmed(name, dir, own, { yes, expectOwn });
  assertDeletable(dir, accountsRoot());
  if (!yes && !hasTerminal()) {
    throw new CliError(`no terminal to confirm on; run again with --yes to remove "${name}"`);
  }
  assertNotInUse(name, real);
  if (!yes) {
    askToRemove(name, dir, own, out, answer);
  }
  assertNotInUse(name, real);
  const keychain = deleteLogin(dir, keychainTimeoutMs);
  hooks.beforeFolderCheck?.();
  recheckFolder(dir, identity, keychain);
  recheckContent(name, dir, own, real, keychain);
  deleteFolder(name, dir, keychain);
  out.write(`removed account ${name}\n  folder: ${short(dir)}\n  keychain: ${keychain}\n`);
  if (own.length > 0) {
    out.write(`  deleted with it: ${own.join(", ")}\n`);
  }
};

/**
 * @param {string} path - The folder or file to look at.
 * @returns {CliError} The error that says it cannot be written.
 */
const locked = (path) => new CliError(`${printable(short(path))} is not writable; nothing was removed`);

// Write and search (execute) permission together: the two flags are separate bits, so adding them is their union.
/** @param {string} path - The folder that must be writable. */
const writable = (path) => {
  try {
    accessSync(path, fsConstants.W_OK + fsConstants.X_OK);
  } catch {
    throw locked(path);
  }
};

// Deleting a folder needs write access to it, to each real folder inside it and to the folder that holds it.
// It is looked at before the Keychain is touched, because the login is gone for good once that step ran. Links
// are not followed (a link is removed, not entered), and a folder that cannot be listed is as good as locked.
/**
 * @param {string} dir - The account folder.
 * @param {string} root - The accounts root.
 */
const assertDeletable = (dir, root) => {
  writable(root);
  const pending = [dir];
  for (let seen = 0; pending.length > 0; seen += 1) {
    if (seen >= MAX_FOLDERS) {
      throw new CliError("too many folders to check; nothing was removed");
    }
    const path = pending.pop() ?? dir;
    writable(path);
    /** @type {import("node:fs").Dirent[]} */
    let entries;
    try {
      entries = readdirSync(path, { withFileTypes: true });
    } catch {
      throw locked(path);
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        pending.push(nodePath.join(path, entry.name));
      }
    }
  }
};

/**
 * @param {string} name - The account name.
 * @param {string} real - The real path of the account folder.
 */
const assertNotInUse = (name, real) => {
  const use = accountUse(real);
  if (use.state === "busy") {
    throw new CliError(`account "${name}" is in use by a running Claude; close it first`);
  }
  if (use.state === "unknown") {
    throw new CliError(`cannot tell whether account "${name}" is in use (${use.why}); nothing was removed`);
  }
};

/** @param {string[]} args - The arguments after the command name. */
const cmdRemove = (args) => {
  const { name, yes, expectOwn } = parseRemoveArgs(args);
  removeAccount(name, { yes, expectOwn });
};

const USAGE = `cc-accounts: Claude Code accounts side by side

usage:
  cc-accounts ls [--json]        list accounts: email, login status and folder
  cc-accounts add <name>         create an account and apply the sharing table
  cc-accounts sync [<name>]      reapply links and state (idempotent)
  cc-accounts remove <name> [--yes] [--expect-own=<name,...>]
                                 delete an account: its folder and its Keychain item
  cc-accounts run <name> [args]  open claude in an account (default uses ~/.claude)
  cc-accounts which <pid>...     print "<pid> <account>" per claude process, "unknown" if not known
  cc-accounts children <pid>     print the pids of the process's direct children, one per line
  cc-accounts demo on|off        list sample accounts instead of yours, for screenshots
`;

/** @type {Record<string, (args: string[]) => void>} */
const COMMANDS = {
  ls: cmdLs,
  add: cmdAdd,
  sync: cmdSync,
  remove: cmdRemove,
  run: cmdRun,
  which: cmdWhich,
  children: cmdChildren,
  demo: cmdDemo,
};

/** @param {string[]} argv - The command line arguments, without node and the script. */
const execute = (argv) => {
  const [command, ...args] = argv;
  if (command === undefined || command === "" || command === "-h" || command === "--help" || command === "help") {
    process.stdout.write(USAGE);
    return;
  }
  if (!Object.hasOwn(COMMANDS, command)) {
    throw new CliError(`unknown command "${command}"\n\n${USAGE}`, 2);
  }
  assertSafeRoot();
  COMMANDS[command](args);
};

/** @param {string[]} argv - The command line arguments, without node and the script. */
export const main = (argv) => {
  try {
    execute(argv);
  } catch (error) {
    process.stderr.write(`cc-accounts: ${messageOf(error)}\n`);
    process.exitCode = error instanceof CliError ? error.exitCode : 1;
  }
};
