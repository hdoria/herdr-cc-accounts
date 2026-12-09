import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";

const { join } = path;

const BIN = join(import.meta.dirname, "..", "mods", "cc-accounts", "cc-accounts");
const { parseProcessTable } = await import(
  pathToFileURL(join(import.meta.dirname, "..", "mods", "cc-accounts", "cli.js")).href
);
const WINDOWS_ONLY =
  process.platform === "win32" ? false : "it runs the Windows process list, junctions and claude.exe";
const IDLE = "setInterval(() => {}, 1000)";

const session = (dir, pid) => {
  mkdirSync(join(dir, "sessions"), { recursive: true });
  writeFileSync(join(dir, "sessions", `${pid}.json`), JSON.stringify({ pid }));
};

describe("the Windows process list", () => {
  test("rows become pid, parent, executable and a command line without quotes", () => {
    const text = JSON.stringify([
      {
        ProcessId: 41,
        ParentProcessId: 7,
        Name: "node.exe",
        CommandLine: '"C:\\Program Files\\node.exe" "C:\\a b\\cc-accounts" run work',
      },
      { ProcessId: 42, ParentProcessId: 41, Name: "claude.exe", CommandLine: null },
      { ProcessId: "x", Name: "bad.exe" },
    ]);
    assert.deepEqual(
      [...parseProcessTable(text)],
      [
        ["41", { parent: "7", name: "node.exe", line: "C:\\Program Files\\node.exe C:\\a b\\cc-accounts run work" }],
        ["42", { parent: "41", name: "claude.exe", line: "" }],
      ],
    );
  });

  test("a single process comes as one object, not a list", () => {
    assert.deepEqual(
      [...parseProcessTable('{"ProcessId":4,"ParentProcessId":0,"Name":"System","CommandLine":null}')],
      [["4", { parent: "0", name: "System", line: "" }]],
    );
  });

  test("a byte order mark before the list is not part of it", () => {
    assert.deepEqual(
      [...parseProcessTable('﻿[{"ProcessId":4,"ParentProcessId":0,"Name":"System","CommandLine":null}]')],
      [["4", { parent: "0", name: "System", line: "" }]],
    );
  });
});

describe("on Windows", { skip: WINDOWS_ONLY }, () => {
  /** @type {string} */
  let root;
  /** @type {string} */
  let stubBin;
  /** @type {import("node:child_process").ChildProcess[]} */
  const started = [];

  // A copy of node named claude.exe: spawn("claude") finds only an .exe on Windows, and node can stand in for it.
  before(() => {
    root = mkdtempSync(join(tmpdir(), "cc-accounts-win-"));
    stubBin = join(root, "bin");
    mkdirSync(stubBin);
    copyFileSync(process.execPath, join(stubBin, "claude.exe"));
  });

  after(() => {
    for (const child of started) {
      child.kill();
    }
    rmSync(root, { recursive: true, force: true });
  });

  const makeHome = () => {
    const home = mkdtempSync(join(root, "home-"));
    for (const dir of ["agents", "skills", "projects", "sessions"]) {
      mkdirSync(join(home, ".claude", dir), { recursive: true });
    }
    writeFileSync(join(home, ".claude", "agents", "an-agent.md"), "agent\n");
    writeFileSync(join(home, ".claude", "settings.json"), "{}\n");
    writeFileSync(join(home, ".claude.json"), "{}\n");
    // Every Claude already running on this machine is placed in this home's default account, so it does not
    // blind the questions the tests ask.
    const running = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-Command", "(Get-Process -Name claude -ErrorAction SilentlyContinue).Id"],
      { encoding: "utf-8" },
    );
    for (const pid of running.stdout.split(/\s+/u).filter((p) => /^\d+$/u.test(p))) {
      writeFileSync(join(home, ".claude", "sessions", `${pid}.json`), JSON.stringify({ pid: Number(pid) }));
    }
    return home;
  };

  const cc = (home, args) => {
    const r = spawnSync(process.execPath, [BIN, ...args], {
      env: { ...process.env, HOME: home, PATH: `${stubBin};${process.env.PATH}` },
      encoding: "utf-8",
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  const idle = (args = []) => {
    const child = spawn(process.execPath, ["-e", IDLE, ...args], { stdio: "ignore" });
    started.push(child);
    return child;
  };

  test("add links folders as junctions and files as links, and a second sync changes nothing", () => {
    const home = makeHome();
    assert.equal(cc(home, ["add", "work"]).code, 0);
    const dir = join(home, ".claude-accounts", "work");
    for (const name of ["agents", "skills", "projects", "settings.json"]) {
      assert.ok(lstatSync(join(dir, name)).isSymbolicLink(), name);
    }
    assert.equal(readFileSync(join(dir, "agents", "an-agent.md"), "utf-8"), "agent\n");
    const again = cc(home, ["sync", "work"]);
    assert.equal(again.code, 0, again.err);
    assert.match(again.out, /nothing to change/u);
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.includes(".divergent-")),
      [],
    );
  });

  test("run opens claude with the account's folder, relays the arguments and the exit code", () => {
    const home = makeHome();
    cc(home, ["add", "work"]);
    const r = cc(home, ["run", "work", "-e", "console.log(process.env.CLAUDE_CONFIG_DIR); process.exit(3)"]);
    assert.equal(r.code, 3, r.err);
    assert.equal(r.out.trim(), join(home, ".claude-accounts", "work"));
  });

  test("which places a process by the session file Claude writes in its account folder", () => {
    const home = makeHome();
    cc(home, ["add", "work"]);
    const inWork = idle();
    const inDefault = idle();
    const nowhere = idle();
    session(join(home, ".claude-accounts", "work"), inWork.pid);
    session(join(home, ".claude"), inDefault.pid);
    const r = cc(home, ["which", String(inWork.pid), String(inDefault.pid), String(nowhere.pid)]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, `${inWork.pid} work\n${inDefault.pid} default\n${nowhere.pid} unknown\n`);
  });

  test("before its session file, the name of the .key file Claude writes places the process", () => {
    const home = makeHome();
    cc(home, ["add", "work"]);
    const child = idle();
    mkdirSync(join(home, ".claude-accounts", "work", "sessions"), { recursive: true });
    writeFileSync(join(home, ".claude-accounts", "work", "sessions", `${child.pid}.0123abcd.key`), "");
    assert.equal(cc(home, ["which", String(child.pid)]).out, `${child.pid} work\n`);
  });

  test("a pid with a session file in two folders is unknown", () => {
    const home = makeHome();
    cc(home, ["add", "work"]);
    const child = idle();
    session(join(home, ".claude-accounts", "work"), child.pid);
    session(join(home, ".claude"), child.pid);
    assert.equal(cc(home, ["which", String(child.pid)]).out, `${child.pid} unknown\n`);
  });

  test("the wrapper resolves through the claude it started, and children lists that claude", async () => {
    const home = makeHome();
    cc(home, ["add", "work"]);
    const wrapper = spawn(process.execPath, [BIN, "run", "work", "-e", IDLE], {
      env: { ...process.env, HOME: home, PATH: `${stubBin};${process.env.PATH}` },
      stdio: "ignore",
    });
    started.push(wrapper);
    let children = [];
    for (let tries = 0; children.length === 0 && tries < 20; tries += 1) {
      children = cc(home, ["children", String(wrapper.pid)])
        .out.split(/\s+/u)
        .filter(Boolean);
    }
    assert.equal(children.length, 1);
    assert.equal(cc(home, ["which", String(wrapper.pid)]).out, `${wrapper.pid} unknown\n`);
    session(join(home, ".claude-accounts", "work"), Number(children[0]));
    assert.equal(cc(home, ["which", String(wrapper.pid)]).out, `${wrapper.pid} work\n`);
    wrapper.kill();
    await once(wrapper, "exit");
  });

  test("remove refuses an account a claude runs in, then deletes it and leaves ~/.claude alone", async () => {
    const home = makeHome();
    cc(home, ["add", "work"]);
    const claude = idle(["claude-stand-in"]);
    session(join(home, ".claude-accounts", "work"), claude.pid);
    const busy = cc(home, ["remove", "work", "--yes"]);
    assert.equal(busy.code, 1);
    assert.match(busy.err, /in use by a running Claude/u);
    claude.kill();
    await once(claude, "exit");
    rmSync(join(home, ".claude-accounts", "work", "sessions"), { recursive: true });
    const done = cc(home, ["remove", "work", "--yes"]);
    assert.equal(done.code, 0, done.err);
    assert.deepEqual(readdirSync(join(home, ".claude-accounts")), []);
    assert.equal(readFileSync(join(home, ".claude", "agents", "an-agent.md"), "utf-8"), "agent\n");
  });

  test("a process a claude started is placed in that claude's account", () => {
    const home = makeHome();
    cc(home, ["add", "work"]);
    const parent = spawn(
      process.execPath,
      [
        "-e",
        `require("child_process").spawn(process.execPath, ["-e", "${IDLE}", "claude-mcp"], { stdio: "ignore" }); ${IDLE}`,
      ],
      { stdio: "ignore" },
    );
    started.push(parent);
    let children = [];
    for (let tries = 0; children.length === 0 && tries < 20; tries += 1) {
      children = cc(home, ["children", String(parent.pid)])
        .out.split(/\s+/u)
        .filter(Boolean);
    }
    assert.equal(children.length, 1);
    session(join(home, ".claude-accounts", "work"), parent.pid);
    assert.equal(cc(home, ["which", children[0]]).out, `${children[0]} work\n`);
    spawnSync("taskkill", ["/pid", String(parent.pid), "/t", "/f"], { stdio: "ignore" });
  });
});
