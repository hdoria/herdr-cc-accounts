import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const POSIX_ONLY =
  process.platform === "win32"
    ? "its stand-ins for claude, ps and pgrep are POSIX shell scripts; test/windows.test.mjs covers Windows"
    : false;
const NO_MODES = process.platform === "win32" ? "Windows keeps no POSIX file modes" : false;

const { dirname, join } = path;

const MOD = join(import.meta.dirname, "..", "mods", "cc-accounts");
const BIN = join(MOD, "cc-accounts");
const CLI = pathToFileURL(join(MOD, "cli.js")).href;
const cli = await import(CLI);
const { confirmedByName } = cli;
const { nameProblem } = await import(pathToFileURL(join(MOD, "model.js")).href);
const lsAccounts = (text) => JSON.parse(text).accounts;

const DIRECTORIES = [
  "agents",
  "backups",
  "cache",
  "chrome",
  "file-history",
  "hooks",
  "paste-cache",
  "plans",
  "plugins",
  "projects",
  "session-env",
  "sessions",
  "shell-snapshots",
  "skills",
  "state",
  "tasks",
  "teams",
  "telemetry",
];
const FILES = [".last-cleanup", "CLAUDE.md", "history.jsonl", "mcp-needs-auth-cache.json", "settings.json"];
const PRIVATE = [
  ".credentials.json",
  ".claude.json",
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
  ".last-cleanup",
  "daemon.json",
];

const FAKE_STATE = {
  numStartups: 99,
  oauthAccount: { emailAddress: "main@example.com" },
  mcpServers: {
    github: { type: "stdio", command: "gh-mcp", args: ["--x"] },
    docs: { type: "http", url: "https://example.com/mcp" },
  },
  projects: {
    "/work/a": {
      mcpServers: { local: { command: "x" } },
      allowedTools: ["Bash(ls)"],
      hasTrustDialogAccepted: true,
      enabledMcpjsonServers: ["s1"],
      disabledMcpjsonServers: ["s2"],
      lastCost: 12.5,
      history: ["project secret"],
    },
    "/work/no-slice": { lastCost: 1 },
  },
};

let root;
let counter = 0;
let stubBin;

// A stand-in for macOS `security`, first on every CLI test's PATH so the real Keychain is never asked.
// CC_STUB_KEYCHAIN names a file with one service per line: those exist, everything else exits 44.
// CC_STUB_LOG, when set, receives every argument list.
// delete-generic-password removes the service from that file (44 when it is not there), and exits with
// CC_STUB_DELETE_FAIL instead when that is set. CC_STUB_WATCH names a folder: whether it still exists at the
// moment of a delete is written to the log, which is how a test sees the order of Keychain and folder.
// CC_STUB_DELETE_HANG names a file that receives the stub's pid, after which the stub waits forever instead of
// answering, so only a kill ends it. CC_STUB_DELETE_WRITE and CC_STUB_DELETE_MKDIR name a file and a folder the stub
// creates while it deletes, as a program that writes into the account would, and the stub still exits 0.
const SECURITY_STUB = `#!/bin/sh
[ -n "$CC_STUB_LOG" ] && printf '%s\\n' "$*" >> "$CC_STUB_LOG"
command="$1"
service=""
while [ $# -gt 0 ]; do
  [ "$1" = "-s" ] && service="$2"
  shift
done
if [ "$command" = "delete-generic-password" ]; then
  if [ -n "$CC_STUB_WATCH" ] && [ -n "$CC_STUB_LOG" ]; then
    if [ -e "$CC_STUB_WATCH" ]; then echo "folder present at delete" >> "$CC_STUB_LOG"; else echo "folder gone at delete" >> "$CC_STUB_LOG"; fi
  fi
  [ -n "$CC_STUB_DELETE_FAIL" ] && exit "$CC_STUB_DELETE_FAIL"
  if [ -n "$CC_STUB_DELETE_HANG" ]; then echo $$ > "$CC_STUB_DELETE_HANG"; exec tail -f /dev/null; fi
  [ -n "$CC_STUB_DELETE_WRITE" ] && echo late > "$CC_STUB_DELETE_WRITE"
  [ -n "$CC_STUB_DELETE_MKDIR" ] && mkdir -p "$CC_STUB_DELETE_MKDIR"
  if [ -n "$CC_STUB_KEYCHAIN" ] && grep -qxF -- "$service" "$CC_STUB_KEYCHAIN"; then
    grep -vxF -- "$service" "$CC_STUB_KEYCHAIN" > "$CC_STUB_KEYCHAIN.tmp"
    mv "$CC_STUB_KEYCHAIN.tmp" "$CC_STUB_KEYCHAIN"
    exit 0
  fi
  exit 44
fi
[ -n "$CC_STUB_KEYCHAIN" ] && grep -qxF -- "$service" "$CC_STUB_KEYCHAIN" && exit 0
exit 44
`;

// A stand-in for `pgrep`, so that \`remove\` never reads the environment of the real Claude processes of whoever runs
// the tests. The lists it answers come from CC_STUB_CLAUDE_PIDS (for -x claude) and CC_STUB_WRAPPER_PIDS (for -f);
// CC_STUB_PGREP_FAIL makes both fail. Every other call, such as -P <pid>, goes to the real pgrep.
// CC_STUB_COUNT names a file that counts the \`-x claude\` calls: from the call number CC_STUB_COUNT_AFTER (the
// second by default) on, the answer is CC_STUB_CLAUDE_PIDS_LATER, which is how a test starts a Claude after the
// first look and before the delete. The search for any process whose command line says "claude", the one that finds
// a Claude under node, bun or anything else, answers CC_STUB_NODE_PIDS; any other -f pattern finds nothing.
const PGREP_STUB = `#!/bin/sh
case " $* " in
  *" -x claude "*)
    list="$CC_STUB_CLAUDE_PIDS"
    if [ -n "$CC_STUB_COUNT" ]; then
      n=$(cat "$CC_STUB_COUNT" 2>/dev/null || echo 0)
      echo $((n + 1)) > "$CC_STUB_COUNT"
      [ "$n" -ge "\${CC_STUB_COUNT_AFTER:-1}" ] && list="$CC_STUB_CLAUDE_PIDS_LATER"
    fi ;;
  *"cc-accounts run"*) list="$CC_STUB_WRAPPER_PIDS" ;;
  *" -f -i claude "*) list="$CC_STUB_NODE_PIDS" ;;
  *" -f "*) list="" ;;
  *) exec /usr/bin/pgrep "$@" ;;
esac
[ -n "$CC_STUB_PGREP_FAIL" ] && exit 3
[ -n "$list" ] || exit 1
printf '%s\\n' $list
`;

const newHome = ({ state = FAKE_STATE, extras = [] } = {}) => {
  const home = join(root, `h${counter}`);
  counter += 1;
  const claude = join(home, ".claude");
  mkdirSync(claude, { recursive: true });
  for (const d of DIRECTORIES) {
    mkdirSync(join(claude, d), { recursive: true });
  }
  for (const f of [...FILES, ...extras]) {
    writeFileSync(join(claude, f), `content of ${f}\n`);
  }
  writeFileSync(join(claude, "skills", "a-skill.md"), "skill\n");
  if (state) {
    writeFileSync(join(home, ".claude.json"), JSON.stringify(state, null, 2));
  }
  return home;
};

const cc = (home, args, { env = {} } = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    env: { HOME: home, PATH: `${stubBin}:${process.env.PATH}`, ...env },
    encoding: "utf-8",
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

const tree = (dir, prefix = "") => {
  const map = {};
  for (const name of readdirSync(dir).toSorted()) {
    const full = join(dir, name);
    const key = `${prefix}${name}`;
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      map[key] = `L:${readlinkSync(full)}`;
    } else if (st.isDirectory()) {
      map[key] = "D";
      Object.assign(map, tree(full, `${key}/`));
    } else {
      map[key] = `F:${createHash("sha256").update(readFileSync(full)).digest("hex")}`;
    }
  }
  return map;
};

const sourceHash = (home) => ({
  claude: tree(join(home, ".claude")),
  state: createHash("sha256")
    .update(readFileSync(join(home, ".claude.json")))
    .digest("hex"),
});

const readState = (home, name) =>
  JSON.parse(readFileSync(join(home, ".claude-accounts", name, ".claude.json"), "utf-8"));

const fakeClaude = (home) => {
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  const file = join(bin, "claude");
  writeFileSync(file, `#!/bin/sh\necho "cfg=\${CLAUDE_CONFIG_DIR-EMPTY}"\necho "args=$*"\nexit "\${FAKE_EXIT:-0}"\n`);
  chmodSync(file, 0o755);
  return `${bin}:${process.env.PATH}`;
};

before(() => {
  root = mkdtempSync(join(tmpdir(), "cc-accounts-test-"));
  stubBin = join(root, "stub-bin");
  mkdirSync(stubBin);
  writeFileSync(join(stubBin, "security"), SECURITY_STUB, { mode: 0o755 });
  writeFileSync(join(stubBin, "pgrep"), PGREP_STUB, { mode: 0o755 });
});
after(() => rmSync(root, { recursive: true, force: true }));

describe("add and sync", () => {
  test("add then sync twice gives the same tree", () => {
    const home = newHome();
    const account = join(home, ".claude-accounts", "work");
    assert.equal(cc(home, ["add", "work"]).code, 0);
    const afterAdd = tree(account);
    const first = cc(home, ["sync", "work"]);
    const second = cc(home, ["sync", "work"]);
    assert.deepEqual(tree(account), afterAdd);
    assert.match(first.out, /nothing to change/u);
    assert.match(second.out, /nothing to change/u);
    assert.equal(cc(home, ["add", "work"]).code, 0);
    assert.deepEqual(tree(account), afterAdd);
  });

  test("links point to ~/.claude and only existing link and history entries become links", () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    const account = join(home, ".claude-accounts", "work");
    for (const name of [
      "agents",
      "hooks",
      "skills",
      "plugins",
      "CLAUDE.md",
      "settings.json",
      "projects",
      "plans",
      "file-history",
      "shell-snapshots",
      "history.jsonl",
    ]) {
      assert.equal(readlinkSync(join(account, name)), join(home, ".claude", name), name);
    }
    assert.equal(readFileSync(join(account, "skills", "a-skill.md"), "utf-8"), "skill\n");
  });

  test("a history entry missing in ~/.claude is not created and is reported", () => {
    const home = newHome();
    const r = cc(home, ["add", "work"]);
    assert.throws(() => lstatSync(join(home, ".claude-accounts", "work", "todos")));
    assert.throws(() => lstatSync(join(home, ".claude", "todos")));
    assert.match(r.out, /missing in ~\/\.claude.*todos/u);
  });

  test("nothing private becomes a link", () => {
    const home = newHome({ extras: [".credentials.json", ".claude.json", "daemon.json"] });
    mkdirSync(join(home, ".claude", "statsig"));
    mkdirSync(join(home, ".claude", "logs"));
    cc(home, ["add", "work"]);
    const account = join(home, ".claude-accounts", "work");
    const links = readdirSync(account).filter((name) => lstatSync(join(account, name)).isSymbolicLink());
    for (const name of PRIVATE) {
      const st = (() => {
        try {
          return lstatSync(join(account, name));
        } catch {
          return null;
        }
      })();
      assert.ok(!st?.isSymbolicLink(), `${name} became a link`);
    }
    for (const name of links) {
      assert.ok(!PRIVATE.includes(name), `${name} is private`);
    }
  });

  test("an entry of ~/.claude in no list is not linked and is reported as unclassified", () => {
    const home = newHome({ extras: ["something-new.json"] });
    const r = cc(home, ["add", "work"]);
    assert.throws(() => lstatSync(join(home, ".claude-accounts", "work", "something-new.json")));
    assert.match(r.out, /unclassified.*something-new\.json/u);
  });

  test("a .DS_Store in ~/.claude is private: not linked and not reported as unclassified", () => {
    const home = newHome({ extras: [".DS_Store"] });
    for (const args of [
      ["add", "work"],
      ["sync", "work"],
    ]) {
      const r = cc(home, args);
      assert.equal(r.code, 0, r.err);
      assert.doesNotMatch(r.out + r.err, /unclassified|DS_Store/u);
    }
    assert.throws(() => lstatSync(join(home, ".claude-accounts", "work", ".DS_Store")));
  });

  test("the fake ~/.claude and ~/.claude.json stay byte-for-byte identical", () => {
    const home = newHome();
    const snapshot = sourceHash(home);
    cc(home, ["add", "work"]);
    cc(home, ["add", "personal"]);
    cc(home, ["sync"]);
    cc(home, ["ls", "--json"]);
    assert.deepEqual(sourceHash(home), snapshot);
  });

  test("invalid names are refused and nothing is created", () => {
    const home = newHome();
    for (const name of ["Work", "a b", "../x", "a_b", "default", "-work", ""]) {
      assert.notEqual(cc(home, ["add", name]).code, 0, `"${name}" should be refused`);
    }
    assert.throws(() => readdirSync(join(home, ".claude-accounts")));
  });

  test("the CLI refuses the names the add form refuses, with the same words", () => {
    const home = newHome();
    for (const name of ["Work", "a b", "../x", "default", "-work", "a_b"]) {
      const expected = nameProblem(name, { reserved: ["default"] });
      assert.ok(expected, name);
      assert.equal(cc(home, ["add", name]).err.trim(), `cc-accounts: ${expected}`);
    }
  });

  test("a name may start with a digit and contain hyphens", () => {
    const home = newHome();
    assert.equal(cc(home, ["add", "2-work"]).code, 0);
  });
});

const syncWithHook = (home, hookSource) => {
  const script = `
    import { writeFileSync } from "node:fs";
    const { syncState } = await import(${JSON.stringify(CLI)});
    const file = ${JSON.stringify(join(home, ".claude-accounts", "work", ".claude.json"))};
    let calls = 0;
    try {
      syncState(${JSON.stringify(join(home, ".claude-accounts", "work"))}, { beforeCommit() { calls++; ${hookSource} } });
      console.log("ok " + calls);
    } catch (e) { console.log("error " + e.message); }
  `;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { HOME: home, PATH: process.env.PATH },
    encoding: "utf-8",
  }).stdout.trim();
};

describe("replicated state", () => {
  test("the replicated mcpServers equal the source", () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    assert.deepEqual(readState(home, "work").mcpServers, FAKE_STATE.mcpServers);
  });

  test("only the sliced project keys are copied", () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    const account = readState(home, "work");
    assert.deepEqual(account.projects, {
      "/work/a": {
        mcpServers: { local: { command: "x" } },
        allowedTools: ["Bash(ls)"],
        hasTrustDialogAccepted: true,
        enabledMcpjsonServers: ["s1"],
        disabledMcpjsonServers: ["s2"],
      },
    });
    assert.equal(account.numStartups, undefined);
    assert.equal(account.oauthAccount, undefined);
  });

  test("keys that exist only in the account are preserved, and mcpServers is a union", () => {
    const home = newHome();
    const dir = join(home, ".claude-accounts", "work");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, ".claude.json"),
      JSON.stringify({
        oauthAccount: { emailAddress: "work@example.com" },
        mcpServers: { only_here: { command: "y" } },
        projects: { "/work/a": { lastCost: 3, hasTrustDialogAccepted: true } },
      }),
    );
    cc(home, ["sync", "work"]);
    const account = readState(home, "work");
    assert.equal(account.oauthAccount.emailAddress, "work@example.com");
    assert.deepEqual(Object.keys(account.mcpServers).toSorted(), ["docs", "github", "only_here"]);
    assert.equal(account.projects["/work/a"].lastCost, 3);
    assert.deepEqual(account.projects["/work/a"].allowedTools, ["Bash(ls)"]);
  });

  test("allowedTools and the enabled and disabled server lists are a union, origin first, without duplicates", () => {
    const home = newHome({
      state: {
        projects: {
          "/work/a": {
            allowedTools: ["Bash(ls)", "Read"],
            enabledMcpjsonServers: ["s1"],
            disabledMcpjsonServers: ["s2"],
          },
        },
      },
    });
    const dir = join(home, ".claude-accounts", "work");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, ".claude.json"),
      JSON.stringify({
        projects: {
          "/work/a": {
            allowedTools: ["Read", "Edit"],
            enabledMcpjsonServers: ["s3"],
            disabledMcpjsonServers: [],
          },
        },
      }),
    );
    assert.equal(cc(home, ["sync", "work"]).code, 0);
    const project = readState(home, "work").projects["/work/a"];
    assert.deepEqual(project.allowedTools, ["Bash(ls)", "Read", "Edit"]);
    assert.deepEqual(project.enabledMcpjsonServers, ["s1", "s3"]);
    assert.deepEqual(project.disabledMcpjsonServers, ["s2"]);
    assert.match(cc(home, ["sync", "work"]).out, /nothing to change/u);
  });

  test("writes use mode 0600 and a stable file is not rewritten", { skip: NO_MODES }, () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    const file = join(home, ".claude-accounts", "work", ".claude.json");
    assert.equal(statSync(file).mode % 0o1000, 0o600);
    const inode = statSync(file).ino;
    cc(home, ["sync", "work"]);
    assert.equal(statSync(file).ino, inode);
  });

  test("invalid JSON in the account aborts sync without writing anything", () => {
    const home = newHome();
    const dir = join(home, ".claude-accounts", "work");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".claude.json"), "{ broken");
    const r = cc(home, ["sync", "work"]);
    assert.notEqual(r.code, 0);
    assert.equal(readFileSync(join(dir, ".claude.json"), "utf-8"), "{ broken");
    assert.deepEqual(readdirSync(dir), [".claude.json"]);
  });

  test("temporary files leave nothing behind, even with concurrent syncs", async () => {
    const home = newHome();
    mkdirSync(join(home, ".claude-accounts", "work"), { recursive: true });
    const runs = await Promise.all(Array.from({ length: 8 }, () => syncCollectingStderr(home)));
    for (const r of runs) {
      assert.equal(r.code, 0, r.err);
      assert.equal(r.err, "");
    }
    const dir = join(home, ".claude-accounts", "work");
    assert.ok(readdirSync(dir).every((name) => !name.endsWith(".tmp")));
    assert.deepEqual(readState(home, "work").mcpServers, FAKE_STATE.mcpServers);
    assert.equal(readlinkSync(join(dir, "skills")), join(home, ".claude", "skills"));
  });

  test("a change to the account file during the merge is merged again, not overwritten", () => {
    const home = newHome();
    const dir = join(home, ".claude-accounts", "work");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".claude.json"), "{}");
    const out = syncWithHook(
      home,
      `if (calls === 1) writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: "late@example.com" } }));`,
    );
    assert.equal(out, "ok 2");
    const account = readState(home, "work");
    assert.equal(account.oauthAccount.emailAddress, "late@example.com");
    assert.deepEqual(account.mcpServers, FAKE_STATE.mcpServers);
  });

  test("a file that keeps changing is left to the other writer and reported", () => {
    const home = newHome();
    const dir = join(home, ".claude-accounts", "work");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".claude.json"), "{}");
    const out = syncWithHook(home, `writeFileSync(file, JSON.stringify({ n: calls }));`);
    assert.match(out, /^error .*kept changing/u);
    assert.deepEqual(readState(home, "work"), { n: 2 });
  });
});

describe("shared settings warnings", () => {
  test("sync names the credential keys in the shared settings.json without printing values", () => {
    const home = newHome();
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({
        apiKeyHelper: "/bin/secret-helper-xyz",
        env: { ANTHROPIC_API_KEY: "sk-secret-111", ANTHROPIC_AUTH_TOKEN: "tok-secret-222", OTHER: "fine" },
      }),
    );
    cc(home, ["add", "work"]);
    const r = cc(home, ["sync"]);
    assert.match(
      r.out,
      /warning: shared settings\.json sets apiKeyHelper, env\.ANTHROPIC_API_KEY, env\.ANTHROPIC_AUTH_TOKEN/u,
    );
    assert.doesNotMatch(r.out + r.err, /secret/u);
  });

  test("no warning when the settings carry none of those keys", () => {
    const home = newHome();
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ model: "x", env: { OTHER: "1" } }));
    cc(home, ["add", "work"]);
    assert.doesNotMatch(cc(home, ["sync"]).out, /shared settings/u);
  });
});

const runSync = async (home) => {
  const child = spawn(process.execPath, [BIN, "sync", "work"], {
    env: { HOME: home, PATH: process.env.PATH },
    stdio: "ignore",
  });
  const [code] = await once(child, "exit");
  return code;
};

const syncCollectingStderr = async (home) => {
  const child = spawn(process.execPath, [BIN, "sync", "work"], {
    env: { HOME: home, PATH: process.env.PATH },
  });
  let err = "";
  child.stderr.on("data", (d) => {
    err += d;
  });
  const [code] = await once(child, "exit");
  return { code, err };
};

describe("link repair", () => {
  test("a link replaced by a file is repaired and the file is kept as .divergent-*", () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    const account = join(home, ".claude-accounts", "work");
    rmSync(join(account, "settings.json"));
    writeFileSync(join(account, "settings.json"), '{"model":"other"}\n');
    const r = cc(home, ["sync", "work"]);
    assert.equal(readlinkSync(join(account, "settings.json")), join(home, ".claude", "settings.json"));
    const kept = readdirSync(account).filter((name) => name.startsWith("settings.json.divergent-"));
    assert.equal(kept.length, 1);
    assert.equal(readFileSync(join(account, kept[0]), "utf-8"), '{"model":"other"}\n');
    assert.match(r.out, /repaired: settings\.json.*settings\.json\.divergent-/u);
    assert.match(cc(home, ["sync", "work"]).out, /nothing to change/u);
  });

  test("a regular folder in place of a link is kept too, nothing is deleted", () => {
    const home = newHome();
    const dir = join(home, ".claude-accounts", "work");
    mkdirSync(join(dir, "projects"), { recursive: true });
    writeFileSync(join(dir, "projects", "session.jsonl"), "data\n");
    cc(home, ["sync", "work"]);
    assert.equal(readlinkSync(join(dir, "projects")), join(home, ".claude", "projects"));
    const kept = readdirSync(dir).find((name) => name.startsWith("projects.divergent-"));
    assert.equal(readFileSync(join(dir, kept, "session.jsonl"), "utf-8"), "data\n");
  });

  test("parallel syncs repairing the same entries lose no replaced content and keep no stray link as divergent", async () => {
    const names = ["settings.json", "CLAUDE.md", "history.jsonl", "keybindings.json"];
    for (let round = 0; round < 30; round += 1) {
      const home = newHome({ extras: ["keybindings.json"] });
      cc(home, ["add", "work"]);
      const account = join(home, ".claude-accounts", "work");
      const replaced = new Map();
      for (const name of names) {
        rmSync(join(account, name));
        const content = `round ${round} ${name} unique content\n`;
        writeFileSync(join(account, name), content);
        replaced.set(name, content);
      }
      await Promise.all(Array.from({ length: 8 }, () => runSync(home)));
      const kept = readdirSync(account).filter((name) => name.includes(".divergent-"));
      for (const name of kept) {
        assert.equal(lstatSync(join(account, name)).isSymbolicLink(), false, `round ${round}: ${name} is only a link`);
      }
      for (const [name, content] of replaced) {
        const survivors = kept
          .filter((k) => k.startsWith(`${name}.divergent-`))
          .map((k) => readFileSync(join(account, k), "utf-8"));
        assert.deepEqual(survivors, [content], `round ${round}: content of ${name} was lost or duplicated`);
        assert.equal(readlinkSync(join(account, name)), join(home, ".claude", name));
      }
    }
  });

  test("concurrent runs on a fresh account never print a stack trace", async () => {
    for (let round = 0; round < 3; round += 1) {
      const home = newHome();
      mkdirSync(join(home, ".claude-accounts", "work"), { recursive: true });
      const runs = await Promise.all(Array.from({ length: 10 }, () => syncCollectingStderr(home)));
      for (const r of runs) {
        assert.equal(r.code, 0, r.err);
        assert.doesNotMatch(r.err, /EEXIST|ENOENT|\bat \w/u);
      }
      const account = join(home, ".claude-accounts", "work");
      assert.ok(readdirSync(account).every((name) => !name.includes(".divergent-")));
      assert.equal(readlinkSync(join(account, "agents")), join(home, ".claude", "agents"));
    }
  });
});

describe("unsafe account folders", () => {
  test("a missing root that would be created inside ~/.claude is refused before anything is created", () => {
    const home = newHome();
    rmSync(join(home, ".claude"), { recursive: true });
    symlinkSync(home, join(home, ".claude"));
    const r = cc(home, ["add", "work"]);
    assert.notEqual(r.code, 0);
    assert.match(r.err, /would be created inside ~\/\.claude/u);
    assert.ok(!existsSync(join(home, ".claude-accounts")));
  });

  test("a missing root next to an unrelated ~/.claude is created normally", () => {
    const home = newHome();
    assert.equal(cc(home, ["add", "work"]).code, 0);
    assert.ok(existsSync(join(home, ".claude-accounts", "work")));
  });

  for (const name of [".claude.json", ".credentials.json"]) {
    test(`a symbolic link at ${name} makes sync refuse and nothing is written through it`, () => {
      const home = newHome();
      const dir = join(home, ".claude-accounts", "work");
      mkdirSync(dir, { recursive: true });
      const outside = join(home, "outside.json");
      writeFileSync(outside, '{"untouched":true}\n');
      symlinkSync(outside, join(dir, name));
      const r = cc(home, ["sync", "work"]);
      assert.notEqual(r.code, 0);
      assert.match(r.err, new RegExp(`${name.replace(".", "\\.")} is a symbolic link`, "u"));
      assert.equal(readFileSync(outside, "utf-8"), '{"untouched":true}\n');
      assert.equal(lstatSync(join(dir, name)).isSymbolicLink(), true);
    });

    test(`run only warns about a symbolic link at ${name} and still opens claude`, { skip: POSIX_ONLY }, () => {
      const home = newHome();
      const dir = join(home, ".claude-accounts", "work");
      mkdirSync(dir, { recursive: true });
      const outside = join(home, "outside.json");
      writeFileSync(outside, '{"untouched":true}\n');
      symlinkSync(outside, join(dir, name));
      const r = cc(home, ["run", "work"], { env: { PATH: fakeClaude(home) } });
      assert.equal(r.code, 0);
      assert.match(r.err, /warning: .*symbolic link/u);
      assert.match(r.out, /cfg=/u);
      assert.equal(readFileSync(outside, "utf-8"), '{"untouched":true}\n');
    });
  }
});

describe("ls", () => {
  test("lists the default account and the accounts with email and folder", () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    cc(home, ["add", "personal"]);
    writeFileSync(
      join(home, ".claude-accounts", "personal", ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "me@example.com" } }),
    );
    const list = lsAccounts(cc(home, ["ls", "--json"]).out);
    assert.deepEqual(list, [
      { name: "default", dir: null, email: "main@example.com", signedIn: false, divergent: [] },
      {
        name: "personal",
        dir: join(home, ".claude-accounts", "personal"),
        email: "me@example.com",
        signedIn: false,
        divergent: [],
      },
      { name: "work", dir: join(home, ".claude-accounts", "work"), email: null, signedIn: false, divergent: [] },
    ]);
    assert.match(cc(home, ["ls"]).out, /personal\s+me@example\.com\s+not signed in/u);
  });

  test(
    "a folder that cannot be looked into is one unknown account, not an error for all of them",
    {
      skip: process.getuid?.() === 0 && "root can look into anything",
    },
    () => {
      const home = newHome();
      cc(home, ["add", "locked"]);
      cc(home, ["add", "open"]);
      writeFileSync(
        join(home, ".claude-accounts", "open", ".claude.json"),
        JSON.stringify({ oauthAccount: { emailAddress: "open@example.com" } }),
      );
      const locked = join(home, ".claude-accounts", "locked");
      chmodSync(locked, 0o000);
      try {
        const r = cc(home, ["ls", "--json"]);
        assert.equal(r.code, 0, r.err);
        assert.deepEqual(
          lsAccounts(r.out).map((a) => [a.name, a.email, a.divergent]),
          [
            ["default", "main@example.com", []],
            ["locked", null, []],
            ["open", "open@example.com", []],
          ],
        );
        assert.equal(cc(home, ["ls"]).code, 0);
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );

  test("a .claude.json that is a link is not read: its target's email is not the account's", () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    const target = join(home, "elsewhere.json");
    writeFileSync(target, JSON.stringify({ oauthAccount: { emailAddress: "other@example.com" } }));
    const state = join(home, ".claude-accounts", "work", ".claude.json");
    rmSync(state, { force: true });
    symlinkSync(target, state);
    assert.equal(lsAccounts(cc(home, ["ls", "--json"]).out).find((a) => a.name === "work").email, null);
    assert.doesNotMatch(cc(home, ["ls"]).out, /other@example\.com/u);
  });
});

const service = (dir) =>
  dir === null
    ? "Claude Code-credentials"
    : `Claude Code-credentials-${createHash("sha256").update(dir.normalize("NFC")).digest("hex").slice(0, 8)}`;

describe("demo", () => {
  const DEMO_NAMES = ["personal", "client", "work"];

  test("on lists sample accounts, off brings the real ones back, and nothing real is touched or asked", () => {
    const home = newHome();
    cc(home, ["add", "real-account"]);
    const snapshot = sourceHash(home);
    const log = join(home, "security.log");
    const env = { CC_STUB_LOG: log };

    const on = cc(home, ["demo", "on"], { env });
    assert.equal(on.code, 0, on.err);
    assert.ok(lstatSync(join(home, ".claude-accounts", ".demo")).isFile());

    const listing = JSON.parse(cc(home, ["ls", "--json"], { env }).out);
    assert.equal(listing.demo, true);
    assert.deepEqual(
      listing.accounts.map((a) => a.name),
      DEMO_NAMES,
    );
    assert.deepEqual(
      listing.accounts.map((a) => a.signedIn),
      [true, false, true],
    );
    assert.ok(listing.accounts.every((a) => a.email.endsWith("@example.com")));
    assert.equal(listing.accounts[0].dir, null);
    assert.ok(!JSON.stringify(listing).includes(home), "no path of the machine in the sample data");
    assert.match(cc(home, ["ls"], { env }).out, /^demo mode: .*\npersonal\s+personal@example\.com\s+signed in/u);
    assert.equal(existsSync(log), false, "the Keychain is not asked in demo mode");

    assert.equal(cc(home, ["demo", "on"]).code, 0, "a second `on` changes nothing");
    assert.equal(cc(home, ["demo", "off"]).code, 0);
    assert.equal(existsSync(join(home, ".claude-accounts", ".demo")), false);
    const real = JSON.parse(cc(home, ["ls", "--json"]).out);
    assert.equal(real.demo, false);
    assert.deepEqual(
      real.accounts.map((a) => a.name),
      ["default", "real-account"],
    );
    assert.deepEqual(sourceHash(home), snapshot);
    assert.equal(cc(home, ["demo", "off"]).code, 0, "`off` with no flag is fine");
  });

  test("on creates the accounts folder when it does not exist yet, and writes only the flag there", () => {
    const home = newHome();
    assert.equal(cc(home, ["demo", "on"]).code, 0);
    assert.deepEqual(readdirSync(join(home, ".claude-accounts")), [".demo"]);
  });

  test("anything but one of on or off is a usage error", () => {
    const home = newHome();
    for (const args of [["demo"], ["demo", "maybe"], ["demo", "on", "off"]]) {
      const r = cc(home, args);
      assert.equal(r.code, 2, args.join(" "));
      assert.match(r.err, /usage: cc-accounts demo on\|off/u);
    }
    assert.equal(existsSync(join(home, ".claude-accounts")), false);
  });

  test("the demo flag does not make an account of its own", () => {
    const home = newHome();
    cc(home, ["demo", "on"]);
    cc(home, ["demo", "off"]);
    cc(home, ["add", "work"]);
    assert.deepEqual(
      lsAccounts(cc(home, ["ls", "--json"]).out).map((a) => a.name),
      ["default", "work"],
    );
  });
});

const keychain = (...services) => {
  const file = join(root, `keychain${counter}`);
  counter += 1;
  writeFileSync(file, `${services.join("\n")}\n`);
  return file;
};

describe("signedIn", () => {
  const viaKeychain = { skip: process.platform !== "darwin" && "the Keychain is macOS only" };

  test("a Keychain item per account decides it, and only the exit code of a plain lookup is used", viaKeychain, () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    cc(home, ["add", "personal"]);
    const work = join(home, ".claude-accounts", "work");
    const log = join(root, `log${counter}`);
    counter += 1;
    const env = { USER: "tester", CC_STUB_LOG: log, CC_STUB_KEYCHAIN: keychain(service(null), service(work)) };
    const list = lsAccounts(cc(home, ["ls", "--json"], { env }).out);
    assert.deepEqual(
      list.map((a) => [a.name, a.signedIn]),
      [
        ["default", true],
        ["personal", false],
        ["work", true],
      ],
    );
    const calls = readFileSync(log, "utf-8").trim().split("\n");
    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.match(call, /^find-generic-password -s Claude Code-credentials(?:-[0-9a-f]{8})? -a tester$/u);
      assert.doesNotMatch(call, /(?:^| )-[wg]\b/u);
    }
    assert.match(cc(home, ["ls"], { env }).out, /default\s+main@example\.com\s+signed in/u);
  });

  test("the service name hashes the folder path in NFC, even when the path on disk is NFD", viaKeychain, () => {
    const home = join(root, `h${counter}-cafe\u0301`);
    counter += 1;
    mkdirSync(join(home, ".claude"), { recursive: true });
    cc(home, ["add", "work"]);
    const dir = join(home, ".claude-accounts", "work");
    assert.notEqual(dir, dir.normalize("NFC"));
    const env = { USER: "tester", CC_STUB_KEYCHAIN: keychain(service(dir.normalize("NFC"))) };
    assert.equal(lsAccounts(cc(home, ["ls", "--json"], { env }).out).find((a) => a.name === "work").signedIn, true);
    const raw = `Claude Code-credentials-${createHash("sha256").update(dir).digest("hex").slice(0, 8)}`;
    const other = { USER: "tester", CC_STUB_KEYCHAIN: keychain(raw) };
    assert.equal(
      lsAccounts(cc(home, ["ls", "--json"], { env: other }).out).find((a) => a.name === "work").signedIn,
      false,
    );
  });

  test("the item of another user name does not count", viaKeychain, () => {
    const home = newHome();
    const log = join(root, `log${counter}`);
    counter += 1;
    cc(home, ["ls", "--json"], { env: { USER: "somebody", CC_STUB_LOG: log, CC_STUB_KEYCHAIN: keychain() } });
    assert.match(readFileSync(log, "utf-8"), /-a somebody\n$/u);
  });

  test("a user name Claude would not accept becomes claude-code-user, as in the binary", viaKeychain, () => {
    const home = newHome();
    for (const [user, expected] of [
      ["tester.x_y-1", "tester.x_y-1"],
      ["john doe", "claude-code-user"],
      ["a;b", "claude-code-user"],
      ["josé", "claude-code-user"],
    ]) {
      const log = join(root, `log${counter}`);
      counter += 1;
      cc(home, ["ls", "--json"], { env: { USER: user, CC_STUB_LOG: log, CC_STUB_KEYCHAIN: keychain() } });
      assert.match(readFileSync(log, "utf-8"), new RegExp(`-a ${expected}\\n$`, "u"), user);
    }
    assert.equal(cli.keychainUser({ USER: "bad name" }), "claude-code-user");
    assert.equal(cli.keychainUser({ USER: "good" }), "good");
  });

  test("CLAUDE_SECURESTORAGE_CONFIG_DIR takes the place of the folder in the service name", viaKeychain, () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    const override = "/somewhere/else";
    const log = join(root, `log${counter}`);
    counter += 1;
    const env = {
      USER: "tester",
      CLAUDE_SECURESTORAGE_CONFIG_DIR: override,
      CC_STUB_LOG: log,
      CC_STUB_KEYCHAIN: keychain(service(override)),
    };
    const list = lsAccounts(cc(home, ["ls", "--json"], { env }).out);
    assert.deepEqual(
      list.map((a) => a.signedIn),
      [true, true],
    );
    for (const call of readFileSync(log, "utf-8").trim().split("\n")) {
      assert.ok(call.includes(service(override)), call);
    }
    assert.equal(cli.keychainService("/a/b", {}), service("/a/b"));
    assert.equal(cli.keychainService(null, {}), "Claude Code-credentials");
    assert.equal(cli.keychainService("/a/b", { CLAUDE_SECURESTORAGE_CONFIG_DIR: "" }), service("/a/b"));
  });

  test("on macOS a .credentials.json in the folder counts as a login too, with no Keychain item", viaKeychain, () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    writeFileSync(join(home, ".claude-accounts", "work", ".credentials.json"), "{}");
    const list = lsAccounts(cc(home, ["ls", "--json"], { env: { USER: "tester", CC_STUB_KEYCHAIN: keychain() } }).out);
    assert.deepEqual(
      list.map((a) => [a.name, a.signedIn]),
      [
        ["default", false],
        ["work", true],
      ],
    );
  });

  test(
    "off macOS the login is the .credentials.json file of the folder",
    { skip: process.platform === "darwin" && "macOS uses the Keychain" },
    () => {
      const home = newHome();
      cc(home, ["add", "work"]);
      writeFileSync(join(home, ".claude", ".credentials.json"), "{}");
      const list = lsAccounts(cc(home, ["ls", "--json"]).out);
      assert.deepEqual(
        list.map((a) => [a.name, a.signedIn]),
        [
          ["default", true],
          ["work", false],
        ],
      );
    },
  );
});

const withDefaultName = (content) => {
  const home = newHome();
  mkdirSync(join(home, ".claude-accounts"), { recursive: true });
  writeFileSync(join(home, ".claude-accounts", ".default-name"), content);
  return home;
};

describe("default account name", () => {
  test("a valid .default-name renames the implicit account in ls, run and add", { skip: POSIX_ONLY }, () => {
    const home = withDefaultName("main\n");
    cc(home, ["add", "work"]);
    assert.deepEqual(
      lsAccounts(cc(home, ["ls", "--json"]).out).map((a) => a.name),
      ["main", "work"],
    );
    const r = cc(home, ["run", "main"], { env: { PATH: fakeClaude(home), CLAUDE_CONFIG_DIR: "/anything" } });
    assert.match(r.out, /cfg=EMPTY/u);
    assert.equal(cc(home, ["run", "default"], { env: { PATH: fakeClaude(home) } }).code, 0);
    assert.notEqual(cc(home, ["add", "main"]).code, 0);
    assert.notEqual(cc(home, ["sync", "main"]).code, 0);
  });

  test("a missing file means default", () => {
    const home = newHome();
    assert.equal(lsAccounts(cc(home, ["ls", "--json"]).out)[0].name, "default");
  });

  test("an invalid name falls back to default", () => {
    for (const content of ["Main\n", "two\nlines\n", "a b", "", "-x", "../x"]) {
      const home = withDefaultName(content);
      assert.equal(lsAccounts(cc(home, ["ls", "--json"]).out)[0].name, "default", JSON.stringify(content));
    }
  });

  test("a name that collides with an existing account folder falls back to default", () => {
    const home = withDefaultName("work\n");
    mkdirSync(join(home, ".claude-accounts", "work"));
    assert.deepEqual(
      lsAccounts(cc(home, ["ls", "--json"]).out).map((a) => a.name),
      ["default", "work"],
    );
  });
});

describe("unsafe accounts root", () => {
  test("a symbolic link as ~/.claude-accounts is refused by every command", () => {
    const home = newHome();
    const elsewhere = join(home, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(home, ".claude-accounts"));
    for (const args of [["ls"], ["add", "work"], ["sync"], ["run", "default"], ["which", "1"]]) {
      const r = cc(home, args, { env: { PATH: fakeClaude(home) } });
      assert.notEqual(r.code, 0, args.join(" "));
      assert.match(r.err, /symbolic link/u, args.join(" "));
    }
    assert.deepEqual(readdirSync(elsewhere), []);
  });

  test("a ~/.claude that is really the home folder makes the root overlap and is refused", () => {
    const home = newHome({ state: FAKE_STATE });
    rmSync(join(home, ".claude"), { recursive: true });
    symlinkSync(home, join(home, ".claude"));
    mkdirSync(join(home, ".claude-accounts"));
    const r = cc(home, ["add", "work"]);
    assert.notEqual(r.code, 0);
    assert.match(r.err, /overlap/u);
    assert.deepEqual(readdirSync(join(home, ".claude-accounts")), []);
  });

  test("a ~/.claude that really lives inside the root is refused", () => {
    const home = newHome();
    const real = join(home, ".claude-accounts", "inner");
    mkdirSync(join(home, ".claude-accounts"));
    rmSync(join(home, ".claude"), { recursive: true });
    mkdirSync(real);
    symlinkSync(real, join(home, ".claude"));
    const r = cc(home, ["sync"]);
    assert.notEqual(r.code, 0);
    assert.match(r.err, /overlap/u);
  });

  test("help still works", () => {
    const home = newHome();
    symlinkSync(home, join(home, ".claude-accounts"));
    assert.equal(cc(home, ["--help"]).code, 0);
  });
});

describe("run", { skip: POSIX_ONLY }, () => {
  test("a named account runs with CLAUDE_CONFIG_DIR and relays args and the exit code", () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    const r = cc(home, ["run", "work", "--resume", "abc"], { env: { PATH: fakeClaude(home), FAKE_EXIT: "7" } });
    assert.equal(r.code, 7);
    assert.match(r.out, new RegExp(`cfg=${join(home, ".claude-accounts", "work")}\\n`, "u"));
    assert.match(r.out, /args=--resume abc/u);
  });

  test("the default account removes CLAUDE_CONFIG_DIR from the environment", () => {
    const home = newHome();
    const r = cc(home, ["run", "default"], { env: { PATH: fakeClaude(home), CLAUDE_CONFIG_DIR: "/anything" } });
    assert.equal(r.code, 0);
    assert.match(r.out, /cfg=EMPTY/u);
  });

  test("run syncs before opening and reports the repair", () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    const account = join(home, ".claude-accounts", "work");
    rmSync(join(account, "CLAUDE.md"));
    writeFileSync(join(account, "CLAUDE.md"), "replaced\n");
    const r = cc(home, ["run", "work"], { env: { PATH: fakeClaude(home) } });
    assert.equal(readlinkSync(join(account, "CLAUDE.md")), join(home, ".claude", "CLAUDE.md"));
    assert.match(r.err, /repaired: CLAUDE\.md/u);
  });

  test("a missing account fails without opening claude", () => {
    const home = newHome();
    const r = cc(home, ["run", "does-not-exist"], { env: { PATH: fakeClaude(home) } });
    assert.notEqual(r.code, 0);
    assert.doesNotMatch(r.out, /cfg=/u);
  });

  test("an invalid ~/.claude.json is a warning: claude still opens and links are applied", () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    writeFileSync(join(home, ".claude.json"), "{ broken");
    const account = join(home, ".claude-accounts", "work");
    rmSync(join(account, "agents"));
    const r = cc(home, ["run", "work"], { env: { PATH: fakeClaude(home) } });
    assert.equal(r.code, 0);
    assert.match(r.out, /cfg=/u);
    assert.match(r.err, /warning: ~\/\.claude\.json is not valid JSON/u);
    assert.equal(readlinkSync(join(account, "agents")), join(home, ".claude", "agents"));
    assert.notEqual(cc(home, ["sync", "work"]).code, 0);
  });

  test("an invalid account .claude.json is a warning for run and an abort for sync", () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    writeFileSync(join(home, ".claude-accounts", "work", ".claude.json"), "{ broken");
    const r = cc(home, ["run", "work"], { env: { PATH: fakeClaude(home) } });
    assert.equal(r.code, 0);
    assert.match(r.err, /warning: .*\.claude\.json is not valid JSON/u);
    assert.notEqual(cc(home, ["sync", "work"]).code, 0);
  });

  test("a sync that cannot write becomes a warning and claude still opens", { skip: process.getuid?.() === 0 }, () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    const account = join(home, ".claude-accounts", "work");
    rmSync(join(account, "agents"));
    chmodSync(account, 0o500);
    try {
      const r = cc(home, ["run", "work"], { env: { PATH: fakeClaude(home) } });
      assert.equal(r.code, 0);
      assert.match(r.out, /cfg=/u);
      assert.match(r.err, /warning: sync failed/u);
      assert.doesNotMatch(r.err, /\bat \w+.*\(/u);
    } finally {
      chmodSync(account, 0o700);
    }
  });
});

// One pid answers "<pid> <account>"; most tests care only about the account.
const which = (home, pid) => {
  const r = cc(home, ["which", String(pid)]);
  return { ...r, out: r.out.replace(new RegExp(`^${pid} `, "u"), "") };
};

describe("which", { skip: POSIX_ONLY }, () => {
  const alive = [];
  after(() => {
    for (const child of alive) {
      child.kill();
    }
  });

  // `env -i` gives the process exactly this environment. A node child would otherwise be handed
  // NODE_V8_COVERAGE by the parent when the suite runs under coverage.
  const process_ = async (env, extraArgs = []) => {
    const assignments = Object.entries(env).map(([key, value]) => `${key}=${value}`);
    const child = spawn(
      "/usr/bin/env",
      ["-i", ...assignments, process.execPath, "-e", "setTimeout(() => {}, 60000)", "--", ...extraArgs],
      { stdio: "ignore" },
    );
    alive.push(child);
    for (let i = 0; i < 100; i += 1) {
      const r = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(child.pid)], { encoding: "utf-8" });
      if (r.stdout.includes("setTimeout")) {
        break;
      }
      await sleep(20);
    }
    return child;
  };

  test("resolves the account from the process CLAUDE_CONFIG_DIR", async () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    const child = await process_({
      PATH: process.env.PATH,
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, ".claude-accounts", "work"),
    });
    assert.equal(which(home, child.pid).out.trim(), "work");
  });

  test("resolves a CLAUDE_CONFIG_DIR given through a symbolic link or a trailing slash", async () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    symlinkSync(join(home, ".claude-accounts", "work"), join(home, "alias"));
    for (const value of [join(home, "alias"), `${join(home, ".claude-accounts", "work")}/`]) {
      const child = await process_({ PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: value });
      assert.equal(which(home, child.pid).out.trim(), "work", value);
    }
  });

  test("without CLAUDE_CONFIG_DIR, or pointing at ~/.claude, the account is the default one", async () => {
    const home = newHome();
    const none = await process_({ PATH: process.env.PATH, HOME: home });
    const explicit = await process_({ PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") });
    assert.equal(which(home, none.pid).out.trim(), "default");
    assert.equal(which(home, explicit.pid).out.trim(), "default");
  });

  test("the default account shows its configured name", async () => {
    const home = newHome();
    mkdirSync(join(home, ".claude-accounts"));
    writeFileSync(join(home, ".claude-accounts", ".default-name"), "main\n");
    const child = await process_({ PATH: process.env.PATH, HOME: home });
    assert.equal(which(home, child.pid).out.trim(), "main");
  });

  test("a directory that is not a known account is unknown", async () => {
    const home = newHome();
    mkdirSync(join(home, "stranger"));
    const child = await process_({ PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, "stranger") });
    assert.equal(which(home, child.pid).out.trim(), "unknown");
  });

  test("when the environment cannot be read the answer is unknown, never default", async () => {
    const home = newHome();
    const child = await process_({});
    assert.equal(which(home, child.pid).out.trim(), "unknown");
  });

  test("no text from the environment ever reaches the output", async () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    const dir = join(home, ".claude-accounts", "work");
    const cases = [
      { "a-b": "SECRET", CLAUDE_CONFIG_DIR: dir, "x.y": "SECRET" },
      { CLAUDE_CONFIG_DIR: dir, "a-b": "SECRET", "x.y": "SECRET", "9z": "SECRET" },
      { "a-b": "SECRET", "x.y": "SECRET" },
      { CLAUDE_CONFIG_DIR: `${home}/missing q=SECRET`, "a-b": "SECRET" },
      { CLAUDE_CONFIG_DIR: `${dir}-SECRET`, "x.y": "SECRET" },
    ];
    for (const extra of cases) {
      const child = await process_({ PATH: process.env.PATH, HOME: home, ...extra });
      const r = which(home, child.pid);
      assert.doesNotMatch(r.out + r.err, /SECRET/u, JSON.stringify(Object.keys(extra)));
      assert.match(r.out.trim(), /^(?:work|default|unknown)$/u);
    }
  });

  test("a wrapper of another copy of the CLI is unknown: its arguments prove nothing", async () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    const child = await process_({ PATH: process.env.PATH, HOME: home }, ["/somewhere/cc-accounts", "run", "work"]);
    assert.equal(which(home, child.pid).out.trim(), "unknown");
  });

  test("the cc-accounts run wrapper and the claude it starts both resolve to the account", async () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    const bin = join(home, "bin");
    mkdirSync(bin);
    const pidFile = join(home, "claude.pid");
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh\necho $$ > "${pidFile}"\nexec "${process.execPath}" -e "setTimeout(() => {}, 60000)"\n`,
    );
    chmodSync(join(bin, "claude"), 0o755);
    const wrapper = spawn(process.execPath, [BIN, "run", "work"], {
      env: { HOME: home, PATH: `${bin}:${process.env.PATH}` },
      stdio: "ignore",
    });
    alive.push(wrapper);
    for (let i = 0; i < 150 && !existsSync(pidFile); i += 1) {
      await sleep(20);
    }
    const claudePid = readFileSync(pidFile, "utf-8").trim();
    for (let i = 0; i < 150; i += 1) {
      const r = spawnSync("ps", ["-ww", "-o", "command=", "-p", claudePid], { encoding: "utf-8" });
      if (r.stdout.includes("setTimeout")) {
        break;
      }
      await sleep(20);
    }
    try {
      assert.equal(which(home, wrapper.pid).out.trim(), "work");
      assert.equal(which(home, claudePid).out.trim(), "work");
    } finally {
      spawnSync("kill", [claudePid]);
    }
  });

  test("the wrapper is resolved when the script lives in a folder with spaces, also through a link", async () => {
    const home = newHome();
    const spaced = join(home, "dir with spaces", "my run bin");
    mkdirSync(spaced, { recursive: true });
    cpSync(BIN, join(spaced, "cc-accounts"));
    cpSync(join(MOD, "cli.js"), join(spaced, "cli.js"));
    cpSync(join(MOD, "model.js"), join(spaced, "model.js"));
    chmodSync(join(spaced, "cc-accounts"), 0o755);
    symlinkSync(join(spaced, "cc-accounts"), join(home, "linked cc-accounts"));
    const script = join(spaced, "cc-accounts");
    spawnSync(process.execPath, [script, "add", "work"], { env: { HOME: home, PATH: process.env.PATH } });
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" -e "setTimeout(() => {}, 60000)"\n`);
    chmodSync(join(bin, "claude"), 0o755);
    for (const launch of [script, join(home, "linked cc-accounts")]) {
      const wrapper = spawn(process.execPath, [launch, "run", "work"], {
        env: { HOME: home, PATH: `${bin}:${process.env.PATH}` },
        stdio: "ignore",
      });
      alive.push(wrapper);
      let answer = "";
      for (let i = 0; i < 150 && answer !== "work"; i += 1) {
        await sleep(20);
        answer = spawnSync(process.execPath, [script, "which", String(wrapper.pid)], {
          env: { HOME: home, PATH: process.env.PATH },
          encoding: "utf-8",
        })
          .stdout.trim()
          .replace(/^\d+ /u, "");
      }
      assert.equal(answer, "work", launch);
      wrapper.kill();
    }
  });

  test("more than one CLAUDE_CONFIG_DIR= in the environment is unknown", async () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    cc(home, ["add", "personal"]);
    const work = join(home, ".claude-accounts", "work");
    const personal = join(home, ".claude-accounts", "personal");
    const child = await process_({
      PATH: process.env.PATH,
      HOME: home,
      AAA: `SECRET CLAUDE_CONFIG_DIR=${personal}`,
      CLAUDE_CONFIG_DIR: work,
    });
    const r = which(home, child.pid);
    assert.equal(r.out.trim(), "unknown");
    assert.doesNotMatch(r.out + r.err, /SECRET/u);
  });

  test("a value that swallows the next variable never leaks it", async () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    const work = join(home, ".claude-accounts", "work");
    const child = await process_({ PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: `${work} Z=SECRET` });
    const r = which(home, child.pid);
    assert.doesNotMatch(r.out + r.err, /SECRET/u);
    assert.match(r.out.trim(), /^(?:work|unknown)$/u);
  });

  test("several pids answer in one call, one line each and in the order asked", async () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    cc(home, ["add", "personal"]);
    const dir = (name) => join(home, ".claude-accounts", name);
    const base = { PATH: process.env.PATH, HOME: home };
    const a = await process_({ ...base, CLAUDE_CONFIG_DIR: dir("work") });
    const b = await process_(base);
    const c = await process_({ ...base, CLAUDE_CONFIG_DIR: dir("personal") });
    const d = await process_({ ...base, CLAUDE_CONFIG_DIR: dir("work") });
    const r = cc(home, ["which", ...[c, a, b, d].map((x) => String(x.pid))]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, `${c.pid} personal\n${a.pid} work\n${b.pid} default\n${d.pid} work\n`);
  });

  test("a pid that is gone among several prints unknown, keeps the others and exits 1", async () => {
    const home = newHome();
    cc(home, ["add", "work"]);
    const live = await process_({
      PATH: process.env.PATH,
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, ".claude-accounts", "work"),
    });
    const r = cc(home, ["which", "99998", String(live.pid)]);
    assert.equal(r.code, 1);
    assert.equal(r.out, `99998 unknown\n${live.pid} work\n`);
    assert.match(r.err, /99998 not running/u);
  });

  test("which wants at least one numeric pid", () => {
    const home = newHome();
    for (const args of [["which"], ["which", "12", "x"], ["which", "1;2"]]) {
      assert.equal(cc(home, args).code, 2, args.join(" "));
    }
  });

  test("a pid that does not exist exits with code 1", () => {
    const home = newHome();
    assert.equal(which(home, 99_998).code, 1);
  });
});

describe("isRunWrapper", () => {
  test("a very long command line costs a fixed number of lookups, not one per pair of spaces", () => {
    const line = `node ${" run ".repeat(4000)}${" x".repeat(4000)}`;
    const started = Date.now();
    assert.equal(cli.isRunWrapper(line, BIN), false);
    assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
  });

  test("the script right after the interpreter is still recognized, with or without spaces in its path", () => {
    assert.equal(cli.isRunWrapper(`node ${BIN} run work`, BIN), true);
    assert.equal(cli.isRunWrapper(`node ${BIN} ls`, BIN), false);
    assert.equal(cli.isRunWrapper(`node --no-warnings ${BIN} run work --resume x`, BIN), true);
    assert.equal(cli.isRunWrapper("node /elsewhere/cc-accounts run work", BIN), false);
    assert.equal(
      cli.isRunWrapper(`node ${join(MOD, "cli.js")} run work`),
      true,
      "cli.js next to the entry is this copy",
    );
    assert.equal(cli.isRunWrapper(`node ${BIN} run work`), true, "so is the entry");
  });
});

// A home with `~/.claude`, an account `work` (links included) and a Keychain item for it.
const setup = ({ name = "work", item = true } = {}) => {
  const home = newHome();
  cc(home, ["add", name]);
  const dir = join(home, ".claude-accounts", name);
  const keychainFile = join(root, `keychain${counter}`);
  counter += 1;
  writeFileSync(keychainFile, item ? `${service(dir)}\n${service(null)}\n` : `${service(null)}\n`);
  const log = join(root, `log${counter}`);
  counter += 1;
  const env = { USER: "tester", CC_STUB_LOG: log, CC_STUB_KEYCHAIN: keychainFile, CC_STUB_WATCH: dir };
  const calls = () => (existsSync(log) ? readFileSync(log, "utf-8").trim().split("\n") : []);
  return {
    home,
    dir,
    keychain: keychainFile,
    calls,
    env,
    run: (args, extra = {}) => cc(home, args, { env: { ...env, ...extra } }),
  };
};

const refused = (r, pattern) => {
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.err, pattern);
};

// `removeAccount` run in this process, with the environment a subprocess would get; undefined removes a variable.
const inProcess = (t, extra, fn) => {
  const env = {
    HOME: t.home,
    PATH: `${stubBin}:${process.env.PATH}`,
    ...t.env,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: undefined,
    ...extra,
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        Reflect.deleteProperty(process.env, key);
      } else {
        process.env[key] = value;
      }
    }
  }
};

const sink = () => ({
  text: "",
  write(chunk) {
    this.text += chunk;
  },
});

const ownOf = (t) => lsAccounts(t.run(["ls", "--json"]).out).find((a) => a.name === "work").divergent;

// A script that waits, and a name for node, under a folder of the home.
const fixture = (t, ...segments) => {
  const script = join(t.home, ...segments);
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, "setTimeout(() => {}, 60000);\n");
  return script;
};

const interpreterNamed = (t, name) => {
  const file = join(t.home, "interpreters", name);
  mkdirSync(dirname(file), { recursive: true });
  symlinkSync(process.execPath, file);
  return file;
};

describe("remove", { skip: POSIX_ONLY }, () => {
  const viaKeychain = { skip: process.platform !== "darwin" && "the Keychain is macOS only" };
  const alive = [];
  after(() => {
    for (const child of alive) {
      child.kill();
    }
  });

  // A process whose environment is exactly `env`: `env -i` keeps the coverage variables of the parent out of it.
  const idle = async (env) => {
    const assignments = Object.entries(env).map(([key, value]) => `${key}=${value}`);
    const child = spawn("/usr/bin/env", ["-i", ...assignments, process.execPath, "-e", "setTimeout(() => {}, 60000)"], {
      stdio: "ignore",
    });
    alive.push(child);
    for (let i = 0; i < 100; i += 1) {
      const r = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(child.pid)], { encoding: "utf-8" });
      if (r.stdout.includes("setTimeout")) {
        break;
      }
      await sleep(20);
    }
    return child;
  };

  test("deletes the Keychain item and the folder, and the links are never followed", viaKeychain, () => {
    const t = setup();
    writeFileSync(join(t.home, ".claude", "skills", "kept.md"), "must survive\n");
    const snapshot = sourceHash(t.home);
    const r = t.run(["remove", "work", "--yes"]);
    assert.equal(r.code, 0, r.err);
    assert.match(
      r.out,
      /^removed account work\n {2}folder: ~\/\.claude-accounts\/work\n {2}keychain: item deleted\n$/u,
    );
    assert.equal(existsSync(t.dir), false);
    assert.deepEqual(sourceHash(t.home), snapshot, "~/.claude is byte for byte what it was");
    assert.equal(readFileSync(join(t.home, ".claude", "skills", "kept.md"), "utf-8"), "must survive\n");
    assert.equal(readFileSync(t.keychain, "utf-8"), `${service(null)}\n`, "only the account's item went");
  });

  test(
    "the only call to security is delete-generic-password -s <service> -a <user>, never -w or -g",
    viaKeychain,
    () => {
      const t = setup();
      assert.equal(t.run(["remove", "work", "--yes"]).code, 0);
      const calls = t.calls().filter((line) => !line.startsWith("folder "));
      assert.deepEqual(calls, [`delete-generic-password -s ${service(t.dir)} -a tester`]);
      assert.doesNotMatch(calls.join("\n"), /(?:^| )-[wg]\b/u);
    },
  );

  test("a user name Claude would not accept is the one the item was made for", viaKeychain, () => {
    const t = setup();
    t.run(["remove", "work", "--yes"], { USER: "bad user" });
    assert.match(t.calls()[0], / -a claude-code-user$/u);
  });

  test("the Keychain goes first: the folder is still there when it is asked", viaKeychain, () => {
    const t = setup();
    assert.equal(t.run(["remove", "work", "--yes"]).code, 0);
    assert.deepEqual(
      t.calls().filter((line) => line.startsWith("folder ")),
      ["folder present at delete"],
    );
    assert.equal(existsSync(t.dir), false);
  });

  test("a Keychain that fails keeps the folder and says so", viaKeychain, () => {
    const t = setup();
    const snapshot = tree(t.dir);
    const r = t.run(["remove", "work", "--yes"], { CC_STUB_DELETE_FAIL: "36" });
    refused(r, /could not delete the Keychain item \(security exited 36\); the folder was kept/u);
    assert.deepEqual(tree(t.dir), snapshot);
    assert.ok(readFileSync(t.keychain, "utf-8").includes(service(t.dir)));
  });

  test("an item that is not there is not an error", viaKeychain, () => {
    const t = setup({ item: false });
    const r = t.run(["remove", "work", "--yes"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /keychain: no item found/u);
    assert.equal(existsSync(t.dir), false);
  });

  test("with CLAUDE_SECURESTORAGE_CONFIG_DIR the item is shared: it stays and the person is told", viaKeychain, () => {
    const t = setup();
    const shared = join(t.home, "shared-store");
    writeFileSync(t.keychain, `${service(shared)}\n`);
    const r = t.run(["remove", "work", "--yes"], { CLAUDE_SECURESTORAGE_CONFIG_DIR: shared });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /keychain: not touched: CLAUDE_SECURESTORAGE_CONFIG_DIR is set/u);
    assert.deepEqual(t.calls(), []);
    assert.equal(readFileSync(t.keychain, "utf-8"), `${service(shared)}\n`);
    assert.equal(existsSync(t.dir), false);
  });

  test("refuses the default account, its display name, an invalid name and one that does not exist", () => {
    const t = setup();
    writeFileSync(join(t.home, ".claude-accounts", ".default-name"), "main\n");
    const snapshot = tree(join(t.home, ".claude-accounts"));
    for (const [name, pattern] of [
      ["default", /"default" is reserved/u],
      ["main", /"main" is reserved/u],
      ["Bad_Name", /invalid name/u],
      ["nobody", /account "nobody" does not exist/u],
    ]) {
      refused(t.run(["remove", name, "--yes"]), pattern);
    }
    refused(t.run(["remove"]), /usage: cc-accounts remove <name> \[--yes\]/u);
    refused(t.run(["remove", "work", "extra", "--yes"]), /usage: cc-accounts remove/u);
    refused(t.run(["remove", "work", "--force"]), /usage: cc-accounts remove/u);
    assert.deepEqual(tree(join(t.home, ".claude-accounts")), snapshot);
    assert.deepEqual(t.calls(), []);
  });

  test("without --yes and without a terminal it refuses and changes nothing", () => {
    const t = setup();
    const snapshot = tree(t.dir);
    refused(t.run(["remove", "work"]), /no terminal to confirm on; run again with --yes/u);
    assert.deepEqual(tree(t.dir), snapshot);
    assert.deepEqual(t.calls(), []);
  });

  test("the name typed at the prompt is the confirmation, and anything else is not", () => {
    const out = {
      text: "",
      write(chunk) {
        this.text += chunk;
      },
    };
    assert.equal(
      confirmedByName("work", () => " work \n", out),
      true,
    );
    assert.equal(
      confirmedByName("work", () => "yes", out),
      false,
    );
    assert.equal(
      confirmedByName("work", () => "", out),
      false,
    );
    assert.match(out.text, /Type the account name to confirm: /u);
  });

  test(
    "at a terminal the name is asked for and a wrong one removes nothing",
    {
      skip: !existsSync("/usr/bin/script"),
    },
    () => {
      const t = setup();
      // `script` gives the CLI a terminal; it wants plain pipes, so the shell feeds it the answer a moment later.
      const ask = (answer) => {
        const r = spawnSync(
          "/bin/sh",
          [
            "-c",
            '(sleep 1; printf "%s\\n" "$ANSWER"; sleep 1) | /usr/bin/script -q /dev/null "$NODE" "$BIN" remove work',
          ],
          {
            env: {
              HOME: t.home,
              PATH: `${stubBin}:${process.env.PATH}`,
              USER: "tester",
              ANSWER: answer,
              NODE: process.execPath,
              BIN,
            },
            encoding: "utf-8",
          },
        );
        return { code: r.status, out: r.stdout };
      };
      const wrong = ask("nope");
      assert.notEqual(wrong.code, 0, wrong.out);
      assert.match(wrong.out, /not confirmed; nothing was removed/u);
      assert.equal(existsSync(t.dir), true);
      const right = ask("work");
      assert.equal(right.code, 0, right.out);
      assert.equal(existsSync(t.dir), false);
    },
  );

  test("files kept aside by sync are listed, block the removal without --yes and are named when it goes ahead", () => {
    const t = setup();
    const kept = "settings.json.divergent-1700000000-4242-0a1b2c";
    writeFileSync(join(t.dir, kept), "mine\n");
    const listed = lsAccounts(t.run(["ls", "--json"]).out).find((a) => a.name === "work");
    assert.deepEqual(listed.divergent, [kept]);
    const r = t.run(["remove", "work"]);
    refused(r, /holds content of its own/u);
    assert.ok(r.err.includes(kept));
    assert.equal(existsSync(join(t.dir, kept)), true);
    const done = t.run(["remove", "work", "--yes"]);
    assert.equal(done.code, 0, done.err);
    assert.ok(done.out.includes(`deleted with it: ${kept}`));
    assert.equal(existsSync(t.dir), false);
  });

  test("an account whose CLAUDE_CONFIG_DIR a live process holds is refused, also through a link", async () => {
    const t = setup();
    symlinkSync(t.dir, join(t.home, "alias"));
    for (const value of [t.dir, join(t.home, "alias"), `${t.dir}/`]) {
      const child = await idle({ PATH: process.env.PATH, HOME: t.home, CLAUDE_CONFIG_DIR: value });
      const r = t.run(["remove", "work", "--yes"], { CC_STUB_CLAUDE_PIDS: String(child.pid) });
      refused(r, /account "work" is in use by a running Claude; close it first/u);
      assert.equal(existsSync(t.dir), true, value);
      child.kill();
    }
    assert.deepEqual(t.calls(), [], "the Keychain is not touched");
  });

  test("a live Claude in another account or in the default one does not stop the removal", async () => {
    const t = setup();
    cc(t.home, ["add", "other"]);
    const other = await idle({
      PATH: process.env.PATH,
      HOME: t.home,
      CLAUDE_CONFIG_DIR: join(t.home, ".claude-accounts", "other"),
    });
    const plain = await idle({ PATH: process.env.PATH, HOME: t.home });
    const r = t.run(["remove", "work", "--yes"], { CC_STUB_CLAUDE_PIDS: `${other.pid} ${plain.pid}` });
    assert.equal(r.code, 0, r.err);
    assert.equal(existsSync(t.dir), false);
    assert.equal(existsSync(join(t.home, ".claude-accounts", "other")), true);
  });

  test("the cc-accounts run wrapper counts through the claude it started", async () => {
    const t = setup();
    const bin = join(t.home, "bin");
    mkdirSync(bin);
    const pidFile = join(t.home, "claude.pid");
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh\necho $$ > "${pidFile}"\nexec "${process.execPath}" -e "setTimeout(() => {}, 60000)"\n`,
    );
    chmodSync(join(bin, "claude"), 0o755);
    const wrapper = spawn(process.execPath, [BIN, "run", "work"], {
      env: { HOME: t.home, PATH: `${bin}:${process.env.PATH}` },
      stdio: "ignore",
    });
    alive.push(wrapper);
    for (let i = 0; i < 150 && !existsSync(pidFile); i += 1) {
      await sleep(20);
    }
    const claudePid = readFileSync(pidFile, "utf-8").trim();
    for (let i = 0; i < 150; i += 1) {
      const r = spawnSync("ps", ["-ww", "-o", "command=", "-p", claudePid], { encoding: "utf-8" });
      if (r.stdout.includes("setTimeout")) {
        break;
      }
      await sleep(20);
    }
    try {
      const r = t.run(["remove", "work", "--yes"], { CC_STUB_WRAPPER_PIDS: String(wrapper.pid) });
      refused(r, /is in use by a running Claude/u);
      assert.equal(existsSync(t.dir), true);
    } finally {
      spawnSync("kill", [claudePid]);
    }
  });

  test("when it cannot be told whether the account is in use it refuses and explains", async () => {
    const t = setup();
    refused(
      t.run(["remove", "work", "--yes"], { CC_STUB_PGREP_FAIL: "1" }),
      /cannot tell .*running processes could not be listed/u,
    );
    const blurred = await idle({
      PATH: process.env.PATH,
      HOME: t.home,
      AAA: `SECRET CLAUDE_CONFIG_DIR=${t.home}`,
      CLAUDE_CONFIG_DIR: join(t.home, "elsewhere"),
    });
    const r = t.run(["remove", "work", "--yes"], { CC_STUB_CLAUDE_PIDS: String(blurred.pid) });
    refused(
      r,
      /cannot tell whether account "work" is in use \(the environment of a claude process could not be read\)/u,
    );
    assert.doesNotMatch(r.err, /SECRET/u);
    assert.equal(existsSync(t.dir), true);
    const stray = await idle({ PATH: process.env.PATH, HOME: t.home });
    const unrelated = t.run(["remove", "work", "--yes"], { CC_STUB_WRAPPER_PIDS: String(stray.pid) });
    assert.equal(unrelated.code, 0, "a process that only matched the search is not a wrapper");
  });

  test("a real entry where a shared link belongs is the account's own content: listed, and only --yes removes it", () => {
    const t = setup();
    const outside = join(t.home, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "keep\n");
    rmSync(join(t.dir, "projects"));
    mkdirSync(join(t.dir, "projects"));
    writeFileSync(join(t.dir, "projects", "session.jsonl"), "mine\n");
    rmSync(join(t.dir, "settings.json"));
    writeFileSync(join(t.dir, "settings.json"), "{}\n");
    rmSync(join(t.dir, "hooks"));
    symlinkSync(outside, join(t.dir, "hooks"));
    mkdirSync(join(t.dir, "agent-memory"));
    writeFileSync(join(t.dir, "notes.txt"), "mine\n");
    for (const quiet of ["cache", "sessions"]) {
      mkdirSync(join(t.dir, quiet), { recursive: true });
    }
    writeFileSync(join(t.dir, "daemon.json"), "{}\n");
    const mine = ["agent-memory", "hooks", "notes.txt", "projects", "settings.json"];
    assert.deepEqual(ownOf(t), mine);
    const r = t.run(["remove", "work"]);
    refused(r, /holds content of its own/u);
    for (const name of mine) {
      assert.ok(r.err.includes(name), name);
    }
    assert.equal(existsSync(join(t.dir, "projects", "session.jsonl")), true);
    assert.deepEqual(
      t.calls().filter((line) => line.startsWith("delete-")),
      [],
    );
    const done = t.run(["remove", "work", "--yes"]);
    assert.equal(done.code, 0, done.err);
    assert.ok(done.out.includes(`deleted with it: ${mine.join(", ")}`));
    assert.equal(existsSync(t.dir), false);
    assert.equal(readFileSync(join(outside, "keep.txt"), "utf-8"), "keep\n", "a link is removed, never followed");
  });

  test("a fresh account and the runtime state Claude writes into it are not content of its own", () => {
    const t = setup();
    for (const dir of ["cache", "sessions", "statsig", "telemetry"]) {
      mkdirSync(join(t.dir, dir), { recursive: true });
    }
    writeFileSync(join(t.dir, ".credentials.json"), "{}\n");
    writeFileSync(join(t.dir, ".last-cleanup"), "1\n");
    assert.deepEqual(ownOf(t), []);
    assert.equal(t.run(["remove", "work"]).code === 0, false, "still needs a terminal or --yes");
    assert.equal(t.run(["remove", "work", "--yes"]).code, 0);
  });

  test("a .DS_Store that Finder left in the account is not content of its own and asks nothing", () => {
    const t = setup();
    writeFileSync(join(t.dir, ".DS_Store"), "finder\n");
    assert.deepEqual(ownOf(t), []);
    const r = t.run(["remove", "work", "--yes", "--expect-own="]);
    assert.equal(r.code, 0, r.err);
    assert.doesNotMatch(r.out, /DS_Store/u);
    assert.equal(existsSync(t.dir), false);
  });

  test("the policy and remote settings files Claude Code writes, with any suffix, are not content of its own", () => {
    const t = setup();
    const written = [
      "policy-limits.json",
      "policy-limits.json.signature.json",
      "policy-limits.json.stamp.json",
      "remote-settings.json",
      "remote-settings.json.signature.json",
      "remote-settings.json.synced-at",
      "telemetry",
    ];
    for (const name of written) {
      writeFileSync(join(t.dir, name), "x\n");
    }
    writeFileSync(join(t.dir, "policy-notes.txt"), "mine\n");
    assert.deepEqual(ownOf(t), ["policy-notes.txt"]);
  });

  test("own content is listed by a printable name, one that cannot split the list or reach the terminal raw", () => {
    const dir = join(root, `own${counter}`);
    counter += 1;
    mkdirSync(dir);
    for (const name of ["a,b", "x\ny", "back\\slash", "caf\u00E9"]) {
      writeFileSync(join(dir, name), "");
    }
    assert.deepEqual(cli.ownContent(dir), ["a\\u{2c}b", "back\\u{5c}slash", "caf\\u{e9}", "x\\u{a}y"]);
  });

  test("a hidden entry Claude Code is not known to write is the account's own content", () => {
    const t = setup();
    writeFileSync(join(t.dir, ".secret-notes"), "mine\n");
    writeFileSync(join(t.dir, ".claude.json.divergent-1-2-abcdef"), "{}\n");
    assert.deepEqual(ownOf(t), [".claude.json.divergent-1-2-abcdef", ".secret-notes"]);
    const r = t.run(["remove", "work"]);
    refused(r, /holds content of its own/u);
    assert.ok(r.err.includes(".secret-notes"));
    assert.equal(existsSync(join(t.dir, ".secret-notes")), true);
    const done = t.run(["remove", "work", "--yes"]);
    assert.ok(done.out.includes("deleted with it: .claude.json.divergent-1-2-abcdef, .secret-notes"));
  });

  test("content written while the Keychain was being asked is refused, unlisted and kept", viaKeychain, () => {
    const t = setup();
    const late = join(t.dir, "nao-listado.txt");
    const lateFolder = join(t.dir, "pasta-nova");
    const r = t.run(["remove", "work", "--yes"], { CC_STUB_DELETE_WRITE: late, CC_STUB_DELETE_MKDIR: lateFolder });
    refused(
      r,
      /the content of "work" changed after it was checked; the Keychain step already ran \(item deleted\); the folder was kept/u,
    );
    assert.equal(readFileSync(late, "utf-8"), "late\n");
    assert.equal(existsSync(lateFolder), true);
    assert.equal(existsSync(join(t.dir, "skills")), true);
  });

  test(
    "a Claude that starts while the Keychain is being asked is found before the folder goes",
    viaKeychain,
    async () => {
      const t = setup();
      const child = await idle({ PATH: process.env.PATH, HOME: t.home, CLAUDE_CONFIG_DIR: t.dir });
      const countFile = join(root, `count${counter}`);
      counter += 1;
      const r = t.run(["remove", "work", "--yes"], {
        CC_STUB_COUNT: countFile,
        CC_STUB_COUNT_AFTER: "2",
        CC_STUB_CLAUDE_PIDS: "",
        CC_STUB_CLAUDE_PIDS_LATER: String(child.pid),
      });
      refused(
        r,
        /account "work" is in use by a running Claude; close it first; the Keychain step already ran \(item deleted\); the folder was kept/u,
      );
      assert.equal(existsSync(t.dir), true);
    },
  );

  test("content that changed after the name was typed is refused before the Keychain", () => {
    const t = setup();
    assert.throws(
      () =>
        inProcess(t, {}, () =>
          cli.removeAccount(
            "work",
            {},
            {
              out: sink(),
              hasTerminal: () => true,
              answer() {
                writeFileSync(join(t.dir, "typed-late.txt"), "mine\n");
                return "work";
              },
            },
          ),
        ),
      /the content of the account changed while waiting; nothing was removed/u,
    );
    assert.equal(existsSync(join(t.dir, "typed-late.txt")), true);
    assert.deepEqual(t.calls(), []);
  });

  describe(
    "a folder it cannot write to is found before the login is deleted",
    {
      skip: (process.getuid?.() === 0 && "root can write anywhere") || (process.platform !== "darwin" && "macOS only"),
    },
    () => {
      const locks = [
        ["the account folder", (t) => t.dir],
        ["a real folder inside it", (t) => join(t.dir, "cache")],
        ["the folder that holds the accounts", (t) => join(t.home, ".claude-accounts")],
      ];
      for (const [what, where] of locks) {
        test(what, () => {
          const t = setup();
          mkdirSync(join(t.dir, "cache"));
          writeFileSync(join(t.dir, "cache", "file"), "x\n");
          const dir = where(t);
          chmodSync(dir, 0o500);
          try {
            refused(t.run(["remove", "work", "--yes"]), /is not writable; nothing was removed/u);
            assert.deepEqual(t.calls(), [], "the Keychain is not touched");
            assert.ok(readFileSync(t.keychain, "utf-8").includes(service(t.dir)), "the login is still there");
            assert.equal(readFileSync(join(t.dir, "cache", "file"), "utf-8"), "x\n");
          } finally {
            chmodSync(dir, 0o700);
          }
          assert.equal(t.run(["remove", "work", "--yes"]).code, 0);
        });
      }
    },
  );

  // A real process: `exec` runs `interpreter args...` with exactly `env` as its environment.
  const running = async (t, { interpreter = process.execPath, args, env }) => {
    const assignments = Object.entries(env).map(([key, value]) => `${key}=${value}`);
    const child = spawn(
      "/usr/bin/env",
      ["-i", `PATH=${process.env.PATH}`, `HOME=${t.home}`, ...assignments, interpreter, ...args],
      {
        stdio: "ignore",
      },
    );
    alive.push(child);
    const marker = args.at(-1);
    for (let i = 0; i < 100; i += 1) {
      const r = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(child.pid)], { encoding: "utf-8" });
      if (r.stdout.includes(marker)) {
        break;
      }
      await sleep(20);
    }
    return child;
  };

  const FORMS = [
    ["node with the script", (t) => ({ args: [fixture(t, "npm", "bin", "claude")] })],
    [
      "node -r with a hook",
      (t) => {
        const hook = fixture(t, "hooks", "hook.js");
        return { args: ["-r", hook, fixture(t, "npm", "bin", "claude")] };
      },
    ],
    [
      "node --import",
      (t) => {
        const hook = fixture(t, "hooks", "x.mjs");
        return { args: ["--import", hook, fixture(t, "npm", "bin", "claude")] };
      },
    ],
    ["bun", (t) => ({ interpreter: interpreterNamed(t, "bun"), args: [fixture(t, "bun", "bin", "claude")] })],
    ["nodejs", (t) => ({ interpreter: interpreterNamed(t, "nodejs"), args: [fixture(t, "npm", "bin", "claude")] })],
    ["node22", (t) => ({ interpreter: interpreterNamed(t, "node22"), args: [fixture(t, "npm", "bin", "claude")] })],
    ["a path with a space", (t) => ({ args: [fixture(t, "my npm", "bin", "claude")] })],
    ["cli.mjs of claude-code", (t) => ({ args: [fixture(t, "lib", "claude-code", "cli.mjs")] })],
  ];

  for (const [form, build] of FORMS) {
    test(`a Claude started as "${form}" holds its account, and the command line is not echoed`, async () => {
      const t = setup();
      const spec = build(t);
      const child = await running(t, { ...spec, env: { CLAUDE_CONFIG_DIR: t.dir } });
      const r = t.run(["remove", "work", "--yes"], { CC_STUB_NODE_PIDS: String(child.pid) });
      refused(r, /^cc-accounts: account "work" is in use by a running Claude; close it first\n$/u);
      assert.equal(existsSync(t.dir), true);
      assert.deepEqual(t.calls(), []);
      child.kill();
    });

    test(`a Claude started as "${form}" in another account does not hold this one`, async () => {
      const t = setup();
      const other = join(t.home, ".claude-accounts", "other");
      mkdirSync(other, { recursive: true });
      const child = await running(t, { ...build(t), env: { CLAUDE_CONFIG_DIR: other } });
      const r = t.run(["remove", "work", "--yes"], { CC_STUB_NODE_PIDS: String(child.pid) });
      assert.equal(r.code, 0, r.err);
      child.kill();
    });

    test(`a Claude started as "${form}" whose environment cannot be read is never free`, async () => {
      const t = setup();
      const child = await running(t, { ...build(t), env: { CLAUDE_CONFIG_DIR: "relative/dir" } });
      const r = t.run(["remove", "work", "--yes"], { CC_STUB_NODE_PIDS: String(child.pid) });
      refused(
        r,
        /cannot tell whether account "work" is in use \(the environment of a claude process could not be read\)/u,
      );
      assert.equal(existsSync(t.dir), true);
      assert.doesNotMatch(r.err, /relative|claude\/|npm/u);
      child.kill();
    });
  }

  test("a process whose command line never says claude, with an unreadable environment, is not blamed", async () => {
    const t = setup();
    const child = await idle({ PATH: process.env.PATH, HOME: t.home, CLAUDE_CONFIG_DIR: "relative/dir" });
    const r = t.run(["remove", "work", "--yes"], { CC_STUB_NODE_PIDS: String(child.pid) });
    assert.equal(r.code, 0, r.err);
  });

  for (const name of ["zsh", "tmux", "chrome-native-host"]) {
    test(`a ${name} with claude in its command line and an unreadable environment does not block`, async () => {
      const t = setup();
      const child = await running(t, {
        interpreter: interpreterNamed(t, name),
        args: [fixture(t, "launcher", "claude")],
        env: { CLAUDE_CONFIG_DIR: "relative/dir" },
      });
      const r = t.run(["remove", "work", "--yes"], { CC_STUB_NODE_PIDS: String(child.pid) });
      assert.equal(r.code, 0, r.err);
      child.kill();
    });
  }

  test("a shell whose environment is readable and points to the account still holds it", async () => {
    const t = setup();
    const child = await running(t, {
      interpreter: interpreterNamed(t, "zsh"),
      args: [fixture(t, "launcher", "claude")],
      env: { CLAUDE_CONFIG_DIR: t.dir },
    });
    const r = t.run(["remove", "work", "--yes"], { CC_STUB_NODE_PIDS: String(child.pid) });
    refused(r, /account "work" is in use by a running Claude; close it first/u);
    child.kill();
  });

  test("a candidate of the claude search that points to the account holds it, whatever its command line says", async () => {
    const t = setup();
    const child = await idle({ PATH: process.env.PATH, HOME: t.home, CLAUDE_CONFIG_DIR: t.dir });
    const r = t.run(["remove", "work", "--yes"], { CC_STUB_NODE_PIDS: String(child.pid) });
    refused(r, /account "work" is in use by a running Claude; close it first/u);
  });

  test("more candidates than the limit is unknown, never free", () => {
    const t = setup();
    const pids = Array.from({ length: 201 }, (_, i) => i + 1).join(" ");
    const r = t.run(["remove", "work", "--yes"], { CC_STUB_NODE_PIDS: pids });
    refused(r, /cannot tell whether account "work" is in use \(too many candidate processes to check\)/u);
    assert.equal(existsSync(t.dir), true);
  });

  // A process whose command line is a `cc-accounts run <name>` of some copy, with no claude under it yet.
  const bareWrapper = async (t, entry, name) => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", entry, "run", name], {
      env: { HOME: t.home, PATH: process.env.PATH },
      stdio: "ignore",
    });
    alive.push(child);
    for (let i = 0; i < 100; i += 1) {
      const r = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(child.pid)], { encoding: "utf-8" });
      if (r.stdout.includes(` run ${name}`)) {
        break;
      }
      await sleep(20);
    }
    return child;
  };

  test("a wrapper of another copy that has no claude yet holds only the account it names", async () => {
    const t = setup();
    cc(t.home, ["add", "other"]);
    const wrapper = await bareWrapper(t, "/another/copy/cc-accounts", "work");
    const stubs = { CC_STUB_WRAPPER_PIDS: String(wrapper.pid) };
    refused(t.run(["remove", "work", "--yes"], stubs), /account "work" is in use by a running Claude; close it first/u);
    assert.equal(existsSync(t.dir), true);
    const done = t.run(["remove", "other", "--yes"], stubs);
    assert.equal(done.code, 0, done.err);
    assert.equal(existsSync(join(t.home, ".claude-accounts", "other")), false);
  });

  test("a wrapper of this copy, started through the entry, and one that names no account are told apart", async () => {
    const t = setup();
    cc(t.home, ["add", "other"]);
    const own = await bareWrapper(t, BIN, "work");
    refused(
      t.run(["remove", "work", "--yes"], { CC_STUB_WRAPPER_PIDS: String(own.pid) }),
      /account "work" is in use by a running Claude/u,
    );
    assert.equal(t.run(["remove", "other", "--yes"], { CC_STUB_WRAPPER_PIDS: String(own.pid) }).code, 0);
    const missing = await bareWrapper(t, "/another/copy/cc-accounts", "nobody");
    assert.equal(t.run(["remove", "work", "--yes"], { CC_STUB_WRAPPER_PIDS: String(missing.pid) }).code, 0);
  });

  test("a wrapper without a claude and with a name that cannot be read is unknown", async () => {
    const t = setup();
    const wrapper = await bareWrapper(t, "/another/copy/cc-accounts", "Not_A_Name");
    refused(
      t.run(["remove", "work", "--yes"], { CC_STUB_WRAPPER_PIDS: String(wrapper.pid) }),
      /cannot tell whether account "work" is in use \(a "cc-accounts run" wrapper has no claude to read yet\)/u,
    );
    assert.equal(existsSync(t.dir), true);
  });

  test("a CLAUDE_CONFIG_DIR that does not resolve to a folder is never read as free", async () => {
    const t = setup();
    for (const value of ["relative/dir", "~/.claude-accounts/work", join(t.home, "nowhere"), "."]) {
      const child = await idle({ PATH: process.env.PATH, HOME: t.home, CLAUDE_CONFIG_DIR: value });
      const r = t.run(["remove", "work", "--yes"], { CC_STUB_CLAUDE_PIDS: String(child.pid) });
      refused(
        r,
        /cannot tell whether account "work" is in use \(the environment of a claude process could not be read\)/u,
      );
      assert.equal(existsSync(t.dir), true, value);
      child.kill();
    }
    assert.deepEqual(t.calls(), []);
  });

  test("--expect-own must be exactly what the account holds: another list refuses, the same list goes ahead", () => {
    const t = setup();
    writeFileSync(join(t.dir, "notes.txt"), "mine\n");
    for (const args of [["--expect-own="], ["--expect-own=other.txt"], ["--expect-own", "notes.txt,more.txt"]]) {
      refused(
        t.run(["remove", "work", "--yes", ...args]),
        /the content of "work" is not what was listed:\n {2}notes\.txt/u,
      );
    }
    assert.equal(existsSync(join(t.dir, "notes.txt")), true);
    assert.deepEqual(t.calls(), []);
    const done = t.run(["remove", "work", "--yes", "--expect-own", "notes.txt"]);
    assert.equal(done.code, 0, done.err);
    assert.equal(existsSync(t.dir), false);
  });

  test("--expect-own= on an account that holds nothing of its own goes ahead, and a list there does not", () => {
    const t = setup();
    refused(t.run(["remove", "work", "--yes", "--expect-own=gone.txt"]), /is not what was listed\nCheck it/u);
    assert.equal(existsSync(t.dir), true);
    assert.equal(t.run(["remove", "work", "--yes", "--expect-own="]).code, 0);
  });

  test("--expect-own takes one list and needs a value", () => {
    const t = setup();
    refused(t.run(["remove", "work", "--yes", "--expect-own"]), /usage: cc-accounts remove/u);
    refused(t.run(["remove", "work", "--expect-own=a", "--expect-own=b"]), /usage: cc-accounts remove/u);
    assert.equal(existsSync(t.dir), true);
  });

  test("the processes are looked at again right before the Keychain is touched", async () => {
    const t = setup();
    const child = await idle({ PATH: process.env.PATH, HOME: t.home, CLAUDE_CONFIG_DIR: t.dir });
    const countFile = join(root, `count${counter}`);
    counter += 1;
    const r = t.run(["remove", "work", "--yes"], {
      CC_STUB_COUNT: countFile,
      CC_STUB_CLAUDE_PIDS: "",
      CC_STUB_CLAUDE_PIDS_LATER: String(child.pid),
    });
    refused(r, /account "work" is in use by a running Claude; close it first/u);
    assert.equal(existsSync(t.dir), true);
    assert.deepEqual(t.calls(), [], "the Keychain is not touched");
  });

  test(
    "a security that does not answer is stopped, the folder is kept and the item may still be there",
    viaKeychain,
    () => {
      const t = setup();
      const pidFile = join(root, `pid${counter}`);
      counter += 1;
      assert.throws(
        () =>
          inProcess(t, { CC_STUB_DELETE_HANG: pidFile }, () =>
            cli.removeAccount("work", { yes: true }, { out: sink(), keychainTimeoutMs: 300 }),
          ),
        /security did not answer within 0\.3 s and was stopped; the Keychain item may still be there; the folder was kept/u,
      );
      assert.equal(existsSync(t.dir), true);
      assert.ok(readFileSync(t.keychain, "utf-8").includes(service(t.dir)));
      assert.throws(
        () => process.kill(Number(readFileSync(pidFile, "utf-8")), 0),
        { code: "ESRCH" },
        "the child is gone",
      );
    },
  );

  test("a missing security keeps the folder and says so", viaKeychain, () => {
    const t = setup();
    const bin = join(root, `nosecurity${counter}`);
    counter += 1;
    mkdirSync(bin);
    symlinkSync("/bin/ps", join(bin, "ps"));
    symlinkSync(join(stubBin, "pgrep"), join(bin, "pgrep"));
    refused(
      t.run(["remove", "work", "--yes"], { PATH: bin }),
      /could not delete the Keychain item \(security is not on PATH\); the folder was kept/u,
    );
    assert.equal(existsSync(t.dir), true);
  });

  test(
    "a folder swapped for another after the checks is kept, and the person is told the Keychain step ran",
    viaKeychain,
    () => {
      const t = setup();
      const moved = `${t.dir}-moved`;
      assert.throws(
        () =>
          inProcess(t, {}, () =>
            cli.removeAccount(
              "work",
              { yes: true },
              {
                out: sink(),
                beforeFolderCheck() {
                  renameSync(t.dir, moved);
                  mkdirSync(t.dir);
                  writeFileSync(join(t.dir, "new.txt"), "new\n");
                },
              },
            ),
          ),
        /changed after it was checked .*; the folder was kept\. Keychain: item deleted/u,
      );
      assert.equal(readFileSync(join(t.dir, "new.txt"), "utf-8"), "new\n");
      assert.equal(existsSync(moved), true);
      assert.equal(readFileSync(t.keychain, "utf-8"), `${service(null)}\n`);
    },
  );

  test("a folder swapped for a link after the checks is never followed", viaKeychain, () => {
    const t = setup();
    const outside = join(t.home, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "keep\n");
    assert.throws(
      () =>
        inProcess(t, {}, () =>
          cli.removeAccount(
            "work",
            { yes: true },
            {
              out: sink(),
              beforeFolderCheck() {
                renameSync(t.dir, `${t.dir}-moved`);
                symlinkSync(outside, t.dir);
              },
            },
          ),
        ),
      /changed after it was checked .*not a plain folder.*the folder was kept/u,
    );
    assert.equal(readFileSync(join(outside, "keep.txt"), "utf-8"), "keep\n");
    assert.equal(lstatSync(t.dir).isSymbolicLink(), true);
  });

  test(
    "a folder that cannot be deleted after the Keychain is said plainly, and removing again finishes it",
    {
      skip: (process.getuid?.() === 0 && "root can delete anything") || (process.platform !== "darwin" && "macOS only"),
    },
    () => {
      const t = setup();
      const locked = join(t.dir, "cache");
      mkdirSync(locked);
      writeFileSync(join(locked, "file"), "x\n");
      try {
        assert.throws(
          () =>
            inProcess(t, {}, () =>
              cli.removeAccount(
                "work",
                { yes: true },
                { out: sink(), beforeFolderCheck: () => chmodSync(locked, 0o500) },
              ),
            ),
          /the folder of "work" could not be removed \(E[A-Z]+\); the Keychain step already ran \(item deleted\)\. Run "cc-accounts remove work --yes" again to finish/u,
        );
        assert.equal(existsSync(t.dir), true);
      } finally {
        chmodSync(locked, 0o700);
      }
      const again = t.run(["remove", "work", "--yes"]);
      assert.equal(again.code, 0, again.err);
      assert.match(again.out, /keychain: no item found/u);
      assert.equal(existsSync(t.dir), false);
    },
  );

  test("a link in place of the account folder is not an account and its target is never touched", () => {
    const t = setup();
    const outside = join(t.home, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "keep\n");
    symlinkSync(outside, join(t.home, ".claude-accounts", "evil"));
    refused(t.run(["remove", "evil", "--yes"]), /account "evil" does not exist/u);
    assert.equal(readFileSync(join(outside, "keep.txt"), "utf-8"), "keep\n");
    assert.equal(lstatSync(join(t.home, ".claude-accounts", "evil")).isSymbolicLink(), true);
  });

  test("removableFolder takes only a plain folder directly inside the real root", () => {
    const base = join(root, `rf${counter}`);
    counter += 1;
    const accountsRoot = join(base, "accounts");
    const outside = join(base, "outside");
    mkdirSync(join(accountsRoot, "work", "sub"), { recursive: true });
    mkdirSync(outside);
    symlinkSync(outside, join(accountsRoot, "evil"));
    symlinkSync(accountsRoot, join(base, "root-alias"));
    const real = join(realpathSync(accountsRoot), "work");
    assert.equal(cli.removableFolder(join(accountsRoot, "work"), accountsRoot), real);
    assert.equal(cli.removableFolder(join(base, "root-alias", "work"), join(base, "root-alias")), real);
    for (const dir of [
      join(accountsRoot, "evil"),
      join(accountsRoot, "work", "sub"),
      accountsRoot,
      outside,
      join(accountsRoot, "missing"),
      base,
    ]) {
      assert.throws(() => cli.removableFolder(dir, accountsRoot), /refusing to remove it/u, dir);
    }
    assert.throws(
      () => cli.removableFolder(join(accountsRoot, "work"), join(base, "missing")),
      /refusing to remove it/u,
    );
  });

  test("a second remove finds no account and the other accounts are left alone", () => {
    const t = setup();
    cc(t.home, ["add", "keep"]);
    const keep = tree(join(t.home, ".claude-accounts", "keep"));
    assert.equal(t.run(["remove", "work", "--yes"]).code, 0);
    refused(t.run(["remove", "work", "--yes"]), /does not exist/u);
    assert.deepEqual(tree(join(t.home, ".claude-accounts", "keep")), keep);
  });

  test("help lists the command", () => {
    assert.match(cc(newHome(), ["help"]).out, /cc-accounts remove <name> \[--yes\] \[--expect-own=<name,\.\.\.>\]/u);
  });
});
