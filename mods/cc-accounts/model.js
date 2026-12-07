// What the cc-accounts mod decides without touching Herdr: which panes run Claude, how accounts are grouped,
// which panes use which account and what a click on one does. main.js only draws and runs commands.

/**
 * @typedef {object} Account
 * @property {string} name The account or space name.
 * @property {string} [dir] The account's folder, absent for the default account.
 * @property {string | null} [email] The signed-in e-mail, if any.
 * @property {boolean} [signedIn] Whether the account holds a login.
 * @property {string[]} [divergent] The content of the folder that goes with it on removal.
 */

/**
 * @typedef {object} Terminal
 * @property {string} address The terminal address.
 * @property {{ name?: string, argv?: string[] | string | null, pid?: number } | null} [foreground] The foreground process, if any.
 */

/** @typedef {"working" | "blocked" | "done" | "idle"} PaneStatus */

/**
 * @typedef {object} Pane
 * @property {string} pane The pane id.
 * @property {string | null} terminal The terminal address, if any.
 * @property {string} tab The tab id.
 * @property {string} title The pane title.
 * @property {string | null} cwd The working directory, if any.
 * @property {PaneStatus | null} status The pane status, if any.
 */

/**
 * @typedef {object} Space
 * @property {string} id The space id.
 * @property {string} name The space name.
 * @property {string | null} machine The machine name when the space is on another computer.
 * @property {{ id: string, name: string }[]} tabs The tabs of the space.
 */

/**
 * @typedef {object} LayoutNode
 * @property {string} [id] The id.
 * @property {boolean} [hidden] Whether the node is hidden.
 * @property {string} [type] The kind of node: "row", "column", "stack" or "block".
 * @property {string} [active] The child a stack shows.
 * @property {{ px?: number }} [size] The size of the node.
 * @property {LayoutNode[]} [children] The child nodes.
 */

/**
 * @typedef {object} PaneItem
 * @property {string} terminal The terminal address, if any.
 * @property {string} pane The pane id.
 * @property {string} tab The tab id.
 * @property {string} space The space id.
 * @property {string} where The space and tab names.
 * @property {string} detail The folder or title of the pane.
 * @property {PaneStatus | null} status The pane status, if any.
 * @property {boolean} focused Whether the pane has focus.
 */

/**
 * @typedef {object} Session
 * @property {string} id The session id.
 * @property {string} cwd The working directory of the session.
 */

/**
 * @typedef {object} FocusedClaude
 * @property {number} pid The process id.
 * @property {string | null} cwd The working directory of the Claude, if known.
 */

/**
 * @typedef {object} View
 * @property {Account[]} accounts The accounts listed.
 * @property {Record<string, number>} counts The number of panes per account name.
 * @property {string | null} current The account in the focused pane, if any.
 * @property {Session | null} session The session of the focused Claude, if any.
 * @property {string | null} error The error to show, if any.
 * @property {Record<string, PaneItem[]>} panesOf The panes per account name.
 * @property {FocusedClaude | null} focus The focused Claude, if any.
 */

/**
 * @typedef {object} AccountStatus
 * @property {"in use" | "signed in" | "needs login"} key The state of the account.
 * @property {number} panes The number of panes.
 * @property {boolean} needsLogin Whether the account needs a login.
 * @property {string} label The text to show.
 */

/**
 * @typedef {object} Section
 * @property {AccountStatus["key"]} key The state this section lists.
 * @property {string} title The title of the section.
 * @property {string} color The theme color name.
 */

/** @typedef {Section & { items: Account[] }} AccountGroup */

export const ACCOUNT_NAME = /^[a-z0-9][a-z0-9-]*$/u;
export const DEFAULT_ACCOUNT = "default";
export const LOGIN_TASK = "/login";
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

// Why a name cannot become an account, or null when it can. The CLI and the add form both ask this one question:
// `reserved` names belong to the default account and `existing` ones are accounts already (the CLI's `add`
// accepts those and leaves them as they are, so only the form passes them).
/**
 * @param {string} name The account name.
 * @param {{ reserved?: string[], existing?: string[] }} [taken] The names that cannot be used.
 * @returns {string | null} The problem, or null when there is none.
 */
export const nameProblem = (name, { reserved = [], existing = [] } = {}) => {
  if (!ACCOUNT_NAME.test(name)) {
    return `invalid name "${name}": use lowercase letters, digits and hyphens, starting with a letter or digit`;
  }
  if (reserved.includes(name)) {
    return `"${name}" is reserved: it is the default account, in ~/.claude`;
  }
  if (existing.includes(name)) {
    return `"${name}" already exists`;
  }
  return null;
};

// The add form's check, against the accounts the last read listed. The default account is the one with no folder
// of its own, and it can carry a display name other than "default".
/**
 * @param {string} name The account name.
 * @param {Account[]} accounts The accounts the last read listed.
 */
export const newAccountProblem = (name, accounts) => {
  const shown = accounts.find((a) => a.dir === null)?.name;
  return nameProblem(name, {
    reserved: shown !== undefined && shown !== "" ? [DEFAULT_ACCOUNT, shown] : [DEFAULT_ACCOUNT],
    existing: accounts.map((a) => a.name),
  });
};

// The tab that logs an account in: Claude opens in it and /login is its first message.
/**
 * @param {string[]} cli The command that runs the CLI.
 * @param {string} name The account name.
 */
export const loginTab = (cli, name) => ({
  name: `${name} login`,
  argv: [...cli, "run", name],
  task: LOGIN_TASK,
  focus: true,
});

// What a failed `cc-accounts add` leaves on screen: its first line, short, without the program's own prefix.
/**
 * @param {string | null | undefined} text The text to read.
 * @param {string} fallback The text to use when there is none.
 */
export const failureText = (text, fallback) => {
  const line = (text ?? "")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  const bare = line?.replace(/^cc-accounts: /u, "");
  return bare !== undefined && bare !== "" ? clip(bare, 120) : fallback;
};

// Only an account with a folder of its own and no pane can be removed. The CLI checks the processes again.
/**
 * @param {Account} account The account.
 * @param {number} panes The number of panes.
 */
export const removable = (account, panes) => typeof account.dir === "string" && panes === 0;

// The account's own content that goes with its folder (files `sync` kept aside, real files or folders where a link
// belongs, anything unknown), as `ls --json` lists it in `divergent`.
/** @param {Account | undefined} account The account. */
export const divergentOf = (account) =>
  Array.isArray(account?.divergent) ? account.divergent.filter((name) => typeof name === "string") : [];

// `--expect-own` carries the list the person was shown; the CLI refuses when the folder holds anything else.
/**
 * @param {string} name The account name.
 * @param {string[]} shown The names of the account's own content that were shown.
 */
export const removeArgs = (name, shown) => ["remove", name, "--yes", `--expect-own=${shown.join(",")}`];

/**
 * @param {number} n The count.
 * @param {string} word The word to pluralize.
 */
export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

export const MOD_FOLDER = "mods/cc-accounts";

// The CLI sits in the mod's own folder, so installing the folder installs it. The PATH is the fallback for a
// copy kept under another name. Each candidate is the start of an argv: Windows cannot start a script by its
// path, so node runs it there, and the copy on the PATH is the .cmd beside it.
/**
 * @param {string} appHome The folder of Herdr's app data.
 * @param {boolean} [windows] Whether Herdr runs on Windows.
 * @returns {string[][]} The commands to try, in order.
 */
export const cliCandidates = (appHome, windows = false) =>
  windows
    ? [["node", `${appHome}/${MOD_FOLDER}/cc-accounts`], ["cc-accounts.cmd"]]
    : [[`${appHome}/${MOD_FOLDER}/cc-accounts`], ["cc-accounts"]];

// What `cc-accounts ls --json` answers: { demo, accounts }. An older CLI answered the bare list.
/**
 * @param {string} text The text to read.
 * @returns {{ demo: boolean, accounts: Account[] }} Whether it is demo mode, and the accounts.
 */
export const parseListing = (text) => {
  const value = JSON.parse(text);
  const list = Array.isArray(value) ? value : value?.accounts;
  if (!Array.isArray(list)) {
    throw new TypeError("cc-accounts ls answered something that is not a list of accounts");
  }
  return {
    demo: !Array.isArray(value) && value.demo === true,
    accounts: list.filter((a) => ACCOUNT_NAME.test(a?.name ?? "")),
  };
};

/** @param {string | null | undefined} value The path or name to read. */
const base = (value) => (value ?? "").split(/[\\/]/u).pop() ?? "";

// The program a path or name stands for, as Windows names it too: `C:\x\claude.exe` is `claude`.
/** @param {string | null | undefined} value The path or name to read. */
const programName = (value) => base(value).replace(/\.exe$/iu, "");

// A session's folder as Claude writes it: absolute, on macOS or with a drive letter on Windows.
/** @param {string} path The folder to check. */
export const absolutePath = (path) => path.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(path);

/**
 * @param {string[] | string | null | undefined} argv The argv as the terminal reports it.
 * @returns {string[]} The arguments as a list of strings.
 */
const argvList = (argv) => {
  if (Array.isArray(argv)) {
    return argv.map(String);
  }
  return argv === undefined || argv === null ? [] : [argv];
};

// The pid of the pane's foreground process when it is Claude itself or the `cc-accounts run` wrapper in front
// of it, else null. Only the executable's name counts, never an argument: `vim ~/.claude/settings.json`,
// `less claude.log` and `cc-accounts ls` are not Claude. Program and terminal names outlive a Claude that
// already exited, so only the foreground process is read.
/**
 * @param {Terminal | null | undefined} terminal The terminal to read.
 * @returns {number | null} The pid, or null.
 */
export const claudePid = (terminal) => {
  const fg = terminal?.foreground;
  if (!fg || fg.pid === undefined || !Number.isInteger(fg.pid)) {
    return null;
  }
  const argv = argvList(fg.argv);
  const claude = programName(fg.name) === "claude" || programName(argv[0]) === "claude";
  const wrapper = base(argv[1]) === "cc-accounts" && argv[2] === "run";
  return claude || wrapper ? fg.pid : null;
};

// "<pid> <account>" lines to an object of pid to account name; "unknown" and anything not listed is left out.
/**
 * @param {string | null | undefined} text The text to read.
 * @param {Account[]} accounts The accounts the last read listed.
 * @returns {Record<string, string>} The account name per pid.
 */
export const parseWhich = (text, accounts) => {
  const known = new Set(accounts.map((a) => a.name));
  /** @type {Record<string, string>} */
  const byPid = {};
  for (const line of (text ?? "").split("\n")) {
    const groups = /^(?<pid>\d+) (?<account>\S+)$/u.exec(line.trim())?.groups;
    if (groups && known.has(groups.account)) {
      byPid[groups.pid] = groups.account;
    }
  }
  return byPid;
};

/** @param {string | null | undefined} address The address of the terminal. */
export const localAddress = (address) => Boolean(address) && !String(address).includes("/");

// The three states. A pane running Claude in an account wins: the account is in use, with or without a login,
// and says so. Only `signedIn: true` counts as a login; an old CLI that omits the field does not claim it.
/**
 * @param {Account} account The account.
 * @param {number} [panes] The number of panes.
 * @returns {AccountStatus} The status of the account.
 */
export const accountStatus = (account, panes = 0) => {
  const needsLogin = account.signedIn !== true;
  if (panes > 0) {
    return {
      key: "in use",
      panes,
      needsLogin,
      label: needsLogin ? "in use · needs login" : `in use · ${plural(panes, "pane")}`,
    };
  }
  return needsLogin
    ? { key: "needs login", panes: 0, needsLogin, label: "needs login" }
    : { key: "signed in", panes: 0, needsLogin, label: "signed in" };
};

// Section order, title and the theme color of its label.
/** @type {Section[]} */
export const SECTIONS = [
  { key: "in use", title: "IN USE", color: "working" },
  { key: "signed in", title: "SIGNED IN", color: "muted" },
  { key: "needs login", title: "NEEDS LOGIN", color: "blocked" },
];

// Accounts grouped by state, empty sections left out. The focused pane's account leads its section and the
// CLI's order holds for the rest.
/**
 * @param {Account[]} accounts The accounts the last read listed.
 * @param {Record<string, number>} counts The number of panes per account name.
 * @param {string | null} current The name of the account in the focused pane, if any.
 * @returns {AccountGroup[]} The non-empty sections with their accounts.
 */
export const groupAccounts = (accounts, counts, current) =>
  SECTIONS.map((section) => {
    const members = accounts.filter((a) => accountStatus(a, counts[a.name] ?? 0).key === section.key);
    return {
      ...section,
      items: [...members.filter((a) => a.name === current), ...members.filter((a) => a.name !== current)],
    };
  }).filter((section) => section.items.length > 0);

/**
 * @param {Account[]} accounts The accounts the last read listed.
 * @param {Record<string, number>} counts The number of panes per account name.
 */
export const stats = (accounts, counts) => {
  const states = accounts.map((a) => accountStatus(a, counts[a.name] ?? 0));
  return {
    accounts: accounts.length,
    inUse: states.filter((s) => s.key === "in use").length,
    panes: accounts.reduce((sum, a) => sum + (counts[a.name] ?? 0), 0),
    needsLogin: states.filter((s) => s.needsLogin).length,
  };
};

/** @param {string | null | undefined} name The account name. */
export const initial = (name) => {
  const first = (name ?? "").codePointAt(0);
  return first === undefined ? "?" : String.fromCodePoint(first).toUpperCase();
};

// A stable theme color slot (ansi1..ansi6) per account name: FNV-1a of the name.
/** @param {string} name The account name. */
export const avatarSlot = (name) => {
  let h = 2_166_136_261;
  for (const ch of name) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 16_777_619) >>> 0;
  }
  return (h % 6) + 1;
};

export const ROW_HEIGHT = 50;
export const SECTION_HEIGHT = 26;
export const POPUP_CHROME = 44 + 16;
export const ADD_ROW_HEIGHT = 40;
export const ADD_POPUP_HEIGHT = 230;
export const MAX_POPUP_HEIGHT = 480;

// An overlay cannot resize after opening, so the height is computed up front. Past the cap the list scrolls.
/**
 * @param {{ items: unknown[] }[]} sections The sections of the list.
 * @param {string | null} error The error to show, if any.
 */
export const popupHeight = (sections, error) => {
  const rows = sections.reduce((n, s) => n + s.items.length, 0);
  const body =
    POPUP_CHROME +
    sections.length * SECTION_HEIGHT +
    rows * ROW_HEIGHT +
    ADD_ROW_HEIGHT +
    (error !== null && error !== "" ? 24 : 0);
  return Math.min(MAX_POPUP_HEIGHT, body);
};

/**
 * @param {LayoutNode | null | undefined} node The layout node to search.
 * @param {string} id The element id.
 * @returns {LayoutNode | null} The node, or null when absent.
 */
export const findNode = (node, id) => {
  if (node?.id === id) {
    return node;
  }
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) {
      return found;
    }
  }
  return null;
};

/**
 * @param {LayoutNode | null | undefined} node The layout node to search.
 * @param {string} id The element id.
 * @returns {LayoutNode[] | null} The nodes from the root down to the one with the id, or null when absent.
 */
const pathTo = (node, id) => {
  if (!node) {
    return null;
  }
  if (node.id === id) {
    return [node];
  }
  for (const child of node.children ?? []) {
    const found = pathTo(child, id);
    if (found) {
      return [node, ...found];
    }
  }
  return null;
};

// The node a row lays out for the block: the block itself, or the column it is wrapped in.
/**
 * @param {LayoutNode | null | undefined} root The layout.
 * @param {string} id The id of the block.
 * @returns {LayoutNode | null} The block or its nearest ancestor that is a row's child, or null when absent.
 */
export const rowSlot = (root, id) => {
  const path = pathTo(root, id);
  if (!path) {
    return null;
  }
  for (let i = path.length - 1; i > 0; i -= 1) {
    if (path[i - 1].type === "row") {
      return path[i];
    }
  }
  return null;
};

/**
 * @typedef {object} PanelSpot
 * @property {string} column The node that layout.show and layout.hide act on.
 * @property {string | null} stack The stack the panel is a child of, when it shares a place with other panels.
 * @property {boolean} shown Whether the panel is on screen.
 */

// The panel has a column of its own, or it is one child of a stack (next to Files and Changes), whose
// parent is shown and hidden. A layout with neither has no spot: the panel block then counts as shown.
/**
 * @param {LayoutNode | null | undefined} root The layout.
 * @param {string} columnId The id of the panel's own column.
 * @param {string} bodyId The id of the panel block.
 * @returns {PanelSpot | null} Where the panel is, or null when the layout has no place for it.
 */
export const panelSpot = (root, columnId, bodyId) => {
  const own = findNode(root, columnId);
  if (own) {
    return { column: columnId, stack: null, shown: own.hidden !== true };
  }
  const path = pathTo(root, bodyId);
  if (!path || path.length < 3) {
    return null;
  }
  const at = path.length - 2;
  const stack = path[at];
  const column = path[at - 1];
  if (stack.type !== "stack" || typeof stack.id !== "string" || typeof column.id !== "string") {
    return null;
  }
  // A stack that names no active child shows its first one.
  const active = stack.active ?? stack.children?.[0]?.id;
  const shown = !path.slice(0, -1).some((n) => n.hidden === true) && active === bodyId;
  return { column: column.id, stack: stack.id, shown };
};

// The key a read answers for: the focused pid and every Claude pid. A read is due when it changes or ages out.
/**
 * @param {number | null | undefined} focusPid The pid of the focused Claude, if any.
 * @param {Iterable<number>} pids The pids of the panes running Claude.
 */
export const readKey = (focusPid, pids) => {
  // A copy sorted in place: toSorted is ES2023 and the mod runs on ES2022.
  const sorted = [...pids];
  sorted.sort((a, b) => a - b);
  return `${focusPid ?? ""}|${sorted.join(",")}`;
};
/**
 * @param {{ key: string, at: number } | null | undefined} data The last shared read, if any.
 * @param {string} key The key of the last read.
 * @param {number} now The current time in milliseconds.
 * @param {number} maxAge The age in milliseconds after which a read is due.
 */
export const readDue = (data, key, now, maxAge) => !data || data.key !== key || now - data.at > maxAge;

/**
 * @param {string} text The text to read.
 * @param {number} max The longest length allowed.
 */
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

// The panes of this computer that run Claude, by account. A pane of another machine is left out: its
// processes cannot be resolved here, so its account is unknown. Each item carries what a click needs.
/**
 * @param {Space[]} spaces The spaces.
 * @returns {Map<string, { space: Space, tab: { id: string, name: string } }>} Each tab with its space, by tab id.
 */
const placesOf = (spaces) => {
  /** @type {Map<string, { space: Space, tab: { id: string, name: string } }>} */
  const places = new Map();
  for (const space of spaces) {
    for (const tab of space.tabs ?? []) {
      places.set(tab.id, { space, tab });
    }
  }
  return places;
};

/**
 * @param {object} state The state read from Herdr.
 * @param {Terminal[]} state.terminals The terminals.
 * @param {Pane[]} state.panes The panes.
 * @param {Space[]} state.spaces The spaces.
 * @param {Record<string, string>} state.byPid The account name per pid.
 * @param {{ pane?: string | null, terminal?: string | null } | null} state.focus The focused pane or terminal, if any.
 * @returns {Record<string, PaneItem[]>} The panes per account name.
 */
export const accountPanes = ({ terminals, panes, spaces, byPid, focus }) => {
  const places = placesOf(spaces);
  /** @type {Record<string, PaneItem[]>} */
  const byAccount = {};
  const seen = new Set();
  for (const t of terminals) {
    const pid = localAddress(t.address) ? claudePid(t) : null;
    const name = pid === null ? "" : (byPid[String(pid)] ?? "");
    if (name === "" || seen.has(pid)) {
      continue;
    }
    const pane = panes.find((p) => p.terminal === t.address);
    const place = pane ? places.get(pane.tab) : null;
    if (!pane || !place || (place.space.machine ?? "") !== "") {
      continue;
    }
    seen.add(pid);
    const folder = base(pane.cwd);
    (byAccount[name] ??= []).push({
      terminal: t.address,
      pane: pane.pane,
      tab: place.tab.id,
      space: place.space.id,
      where: `${place.space.name} › ${place.tab.name}`,
      detail: folder === undefined || folder === "" ? (pane.title ?? "") : folder,
      status: pane.status ?? null,
      focused: Boolean(focus && (focus.pane === pane.pane || focus.terminal === t.address)),
    });
  }
  return byAccount;
};

// Panes per account, counted from the same panes accountPanes lists, so the number always matches the list: a
// terminal that is in no pane, or in a space of another machine, is not counted.
/**
 * @param {Parameters<typeof accountPanes>[0]} state The state read from Herdr.
 * @returns {Record<string, number>} The number of panes per account name.
 */
export const countPanes = (state) =>
  Object.fromEntries(
    Object.entries(accountPanes({ ...state, focus: null })).map(([name, items]) => [name, items.length]),
  );

/** @param {PaneItem[]} items The pane items. */
export const paneTooltip = (items) =>
  items.map((i) => clip(`${i.where}${i.detail ? ` · ${i.detail}` : ""}`, 48)).join("\n");

// What a click on a pane item runs, in order: the space, its tab, then the pane itself.
/**
 * @param {PaneItem} item The pane item.
 * @returns {[string, Record<string, string>][]} The commands, in order.
 */
export const goToCommands = (item) => [
  ["space.select", { id: item.space }],
  ["tab.select", { id: item.tab }],
  ["pane.focus", item.pane ? { pane: item.pane } : { terminal: item.terminal }],
];

// Demo mode, for screenshots: the CLI lists sample accounts and the mod draws sample panes, so nothing of the
// real machine (spaces, folders, e-mails) reaches the screen. "work" is the account with the panes.
/** @type {{ id: string, where: string, detail: string, status: PaneStatus, focused: boolean }[]} */
const DEMO_PANES = [
  { id: "api", where: "api-server › claude", detail: "src", status: "working", focused: true },
  { id: "web", where: "web-app › claude", detail: "checkout", status: "blocked", focused: false },
];

/**
 * @param {Account[]} accounts The accounts the last read listed.
 * @returns {View} The demo view.
 */
export const demoView = (accounts) => {
  const items = DEMO_PANES.map(({ id, ...pane }) => ({
    terminal: `demo/${id}`,
    pane: `demo-pane-${id}`,
    tab: `demo-tab-${id}`,
    space: `demo-space-${id}`,
    ...pane,
  }));
  return {
    accounts,
    counts: { work: items.length },
    current: "work",
    session: { id: "00000000-0000-4000-8000-000000000000", cwd: "/home/demo/api-server" },
    error: null,
    panesOf: { work: items },
    focus: { pid: 0, cwd: "/home/demo/api-server" },
  };
};
