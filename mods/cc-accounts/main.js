// Claude Code accounts: shows which Claude Code account the focused pane uses, and opens tabs or panes in another one.
// props().role "chip": the focused pane's account name; clicking opens the popup.
// props().role "toggle": a tab-bar button that shows or hides the layout's "cc-accounts-panel" node.
// props().role "panel": the side panel with the accounts, filled while it is shown.
// props().role "menu" (or none, as mod.open delivers it): the popup listing the accounts.
// props().role "add": the small popup the menu's "Add account…" opens, holding only the add form.
// The data comes from the `cc-accounts` CLI that sits in this mod's folder (the PATH is the fallback);
// the mod never reads credentials or writes files itself: `cc-accounts add` creates an account's folder and
// `cc-accounts remove` deletes one, with its Keychain item.
// One copy reads for all: the result and a short lock live in shared state, so the button, the panel, the
// chip and the popup show the same data and run `cc-accounts ls` once between them.

/** @import { Cx, Element } from "gpui-kit" */
/** @import { Account, AccountGroup, AccountStatus, FocusedClaude, PaneItem, Session, View as AccountsView } from "./model.js" */

import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { View, div, svg } from "gpui-kit";
import {
  exec,
  terminals,
  panes,
  spaces,
  focused,
  run,
  props,
  openOverlay,
  closeOverlay,
  checking,
  theme,
  settings,
  home,
  appHome,
  readTextFile,
  layout,
  shared,
  setShared,
  window,
} from "herdr";

import {
  ACCOUNT_NAME,
  ADD_POPUP_HEIGHT,
  absolutePath,
  ADD_ROW_HEIGHT,
  SESSION_ID,
  accountPanes,
  accountStatus,
  avatarSlot,
  claudePid,
  cliCandidates,
  countPanes,
  demoView,
  divergentOf,
  failureText,
  panelSpot,
  rowSlot,
  goToCommands,
  groupAccounts,
  initial,
  loginTab,
  newAccountProblem,
  paneTooltip,
  parseListing,
  parseWhich,
  plural,
  popupHeight,
  readDue,
  readKey,
  removable,
  removeArgs,
  stats,
  localAddress,
  ROW_HEIGHT,
} from "./model.js";

const REFRESH_MS = 30_000;
const LOCK_MS = 15_000;
const DATA_KEY = "cc-accounts.data";
const LOCK_KEY = "cc-accounts.lock";
const OPEN_KEY = "cc-accounts.open";
const PANEL_NODE = "cc-accounts-panel";
const BODY_NODE = "cc-accounts";
const TOGGLE_NODE = "cc-accounts-toggle";
// The toggle sits at the end of the tab bar: its slot is the button plus the bar's right padding.
const TOGGLE_PAD = 12;
const TOGGLE_MAX = 200;
// The tab bar centers its panel buttons in a strip this tall at the bottom of its row, not in the whole row.
const TAB_STRIP = 35;
const LIVE_ROLES = new Set(["chip", "toggle", "panel"]);
const POPUP_WIDTH = 340;
const TIP = "A running process keeps its account. Switching opens a new process.";
const DEMO_NOTE = "demo mode";
// `remove` may wait on the Keychain for up to a minute, twice the default of exec.
const REMOVE_TIMEOUT_MS = 120_000;

/** @typedef {Record<string, string>} Theme */

/**
 * @typedef {object} Props
 * @property {string} [role] Which part of the mod this copy draws.
 * @property {string} [form] "open" when a block starts with the add form open.
 * @property {string} [remove] The name of an account whose removal a block starts by asking.
 * @property {Account[]} [accounts] The accounts a popup was opened with.
 * @property {Record<string, number>} [counts] The panes per account a popup was opened with.
 * @property {string | null} [current] The account of the pane a popup was opened from.
 * @property {Session | null} [session] The session of the pane a popup was opened from.
 * @property {string | null} [error] The error a popup was opened with.
 * @property {string} [overlay] The id of the overlay this copy draws in.
 */

/**
 * @typedef {object} SharedRead
 * @property {Account[]} accounts The accounts the CLI listed.
 * @property {boolean} demo Whether the CLI is in demo mode.
 * @property {string[] | null} cli The command that answered the read.
 * @property {Record<string, string>} byPid The account name per pid.
 * @property {Session | null} session The session of the focused Claude, if any.
 * @property {number | null} focusPid The pid of the focused Claude, if any.
 * @property {string | null} error What went wrong, if anything.
 * @property {string} key The key the read answered for.
 * @property {number} at When the read ended, in milliseconds.
 */

/** @returns {Props} The props this copy of the mod was opened with. */
const viewProps = () => props() ?? {};

/** @returns {SharedRead | null | undefined} The last read, shared by every copy of the mod. */
const lastRead = () => shared(DATA_KEY);

// The command that answered the last read. A read saved by an older copy kept it as a string, which is not used.
/** @returns {string[] | null} The command, or null when there is none. */
const savedCli = () => {
  const cli = lastRead()?.cli;
  return Array.isArray(cli) ? cli : null;
};

const onWindows = () => window()?.platform === "windows";

/**
 * @param {string[]} cli The command that runs the CLI.
 * @param {string[]} args The arguments for the CLI.
 * @param {{ timeout?: number }} [options] The options of the call.
 */
const execCli = async (cli, args, options) => {
  const [program, ...rest] = cli;
  return await (options ? exec(program, [...rest, ...args], options) : exec(program, [...rest, ...args]));
};

/** @returns {boolean} Whether `herdr-app check` is running the mod instead of a person. */
const inCheck = () => checking() === true;

/**
 * Whether a text holds anything, as a type guard.
 * @param {string | null | undefined} text The text to look at.
 * @returns {text is string} True for a string that is not empty.
 */
const present = (text) => typeof text === "string" && text !== "";

/** @typedef {{ input: import("gpui-base").InputState, busy: boolean, error: string | null }} AddForm */
/** @typedef {{ name: string, divergent: string[], busy: boolean, error: string | null }} Removal */

/** @param {unknown} e The value that was thrown. */
const errorMessage = (e) => (typeof e === "object" && e !== null && "message" in e ? String(e.message) : String(e));

/** @param {string} text The text the CLI failed with. */
const pathMessage = (text) =>
  /ENOENT|not found|127|cannot find|os error 2/iu.test(text) ? "cc-accounts is not on PATH" : text;

// Runs the CLI, trying the copy in this mod's folder first. `known` is the one that worked on the last read.
/**
 * @param {string[]} args The arguments for the CLI.
 * @param {string[] | null} known The command that worked last time, if any.
 * @param {{ timeout?: number }} [options] The options of the call.
 * @returns {Promise<{ cli: string[], result: import("herdr").ExecResult }>} The command that worked and its result.
 */
const cliExec = async (args, known, options) => {
  /** @param {string[]} cli The CLI to run. */
  const attempt = async (cli) => ({ cli, result: await execCli(cli, args, options) });
  return await firstThatWorks(known ? [known] : cliCandidates(appHome(), onWindows()), attempt);
};

// Tries the candidates one at a time, in order, and stops at the first that works. They run in sequence on purpose:
// each one is a CLI call that may write (add, remove), so a later one only runs when the one before it failed.
/**
 * @template C, T
 * @param {C[]} candidates The candidates, in the order to try them.
 * @param {(candidate: C) => Promise<T>} attempt The call to make with one candidate.
 * @param {unknown} [failure] The error of the candidate tried before, thrown when none is left.
 * @returns {Promise<T>} The result of the first candidate that works.
 */
const firstThatWorks = async (candidates, attempt, failure) => {
  const [first, ...rest] = candidates;
  if (first === undefined) {
    throw failure;
  }
  try {
    return await attempt(first);
  } catch (error) {
    return await firstThatWorks(rest, attempt, error);
  }
};

/**
 * @param {unknown} _e The event, which is not read.
 * @param {Cx} cx The Herdr context.
 */
const stop = (_e, cx) => cx.stop_propagation();

// Work started from render: cx.spawn runs its body up to the first await at once, and shared state must not
// change while a view renders, so the work starts after the render ends.
/**
 * @param {Cx} cx The Herdr context.
 * @param {(cx: Cx) => Promise<void>} fn The work to run once the view is idle.
 */
const later = (cx, fn) =>
  cx.spawn(async (spawned) => {
    await spawned.sleep(0);
    await fn(spawned);
  });

const sizes = () => {
  const base = Number(settings()?.ui_font_size) || 13;
  return { title: base + 1, body: base + 0.5, secondary: base - 0.5, label: base - 1, number: base + 4 };
};

// ---- Parts shared by the button, the panel, the chip and the popup ----

/**
 * @param {string} name The icon file name.
 * @param {number} size The size in pixels.
 * @param {string} color The theme color name.
 */
const icon = (name, size, color) => svg(`mods/cc-accounts/icons/${name}.svg`).size(size).flex_none().text_color(color);

// A round avatar with the account's initial, in a color the name picks among the theme's ansi1..ansi6.
/**
 * @param {Theme} t The theme colors.
 * @param {string} name The account name.
 * @param {number} size The size in pixels.
 */
const avatar = (t, name, size) =>
  div()
    .size(size)
    .flex_none()
    .rounded_full()
    .bg(t[`ansi${avatarSlot(name)}`])
    .flex()
    .items_center()
    .justify_center()
    .text_size(Math.round(size * 0.58))
    .font_bold()
    .text_color(t.background)
    .child(initial(name));

/** @param {string} color The theme color name. */
const dot = (color) => div().size(8).flex_none().rounded_full().bg(color);

/**
 * @param {Theme} t The theme colors.
 * @param {string} id The element id.
 * @param {string} name The account name.
 * @param {string} tip The tooltip text.
 * @param {(event: unknown, cx: Cx) => void} onClick Called when the element is clicked.
 */
const iconButton = (t, id, name, tip, onClick) =>
  h_flex()
    .id(id)
    .size(24)
    .flex_none()
    .items_center()
    .justify_center()
    .rounded(6)
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .active((s) => s.bg(t.selected))
    .tooltip(tip)
    .on_mouse_down("left", stop)
    .on_click(onClick)
    .child(icon(name, 14, t.muted));

// A labelled button: the form's Create and Cancel, the panel footer's Add account and a removal's Remove.
/**
 * @param {Theme} t The theme colors.
 * @param {string} id The element id.
 * @param {string} label The visible label.
 * @param {"primary" | "plain" | "danger"} kind The button style.
 * @param {(event: unknown, cx: Cx) => void} onClick Called when the element is clicked.
 */
const textButton = (t, id, label, kind, onClick) => {
  const solid = kind !== "plain";
  const fill = { primary: t.foreground, danger: t.blocked, plain: t.raised }[kind];
  const edge = kind === "plain" ? t.border : fill;
  const hover = { primary: t.muted, danger: t.ansi1, plain: t.hover }[kind];
  return h_flex()
    .id(id)
    .h(28)
    .px(12)
    .flex_none()
    .items_center()
    .justify_center()
    .rounded(6)
    .border(1)
    .border_color(edge)
    .bg(fill)
    .text_color(solid ? t.background : t.foreground)
    .text_size(sizes().label + 1)
    .font_medium()
    .cursor_pointer()
    .hover((s) => s.bg(hover))
    .on_mouse_down("left", stop)
    .on_click(onClick)
    .child(label);
};

/**
 * @param {Theme} t The theme colors.
 * @param {AccountGroup} section The section to draw.
 */
const sectionLabel = (t, section) =>
  div()
    .flex_none()
    .px(10)
    .pt(12)
    .pb(4)
    .text_size(sizes().label - 1)
    .font_semibold()
    .text_color(t[section.color])
    .child(`${section.title} · ${section.items.length}`);

// The title row of the panel and the popup: icon, title, a context chip, an add button (when onAdd is given) and a
// close button.
/**
 * @param {Theme} t The theme colors.
 * @param {string} chip The text of the chip.
 * @param {(event: unknown, cx: Cx) => void} onClose Called when the popup closes.
 * @param {((event: unknown, cx: Cx) => void) | null} [onAdd] Called when the add row is clicked, or null for none.
 */
const header = (t, chip, onClose, onAdd = null) => {
  const s = sizes();
  return h_flex()
    .h(44)
    .flex_none()
    .pl(14)
    .pr(8)
    .gap(8)
    .items_center()
    .child(icon("users", 18, t.foreground))
    .child(div().flex_none().text_size(s.title).font_semibold().child("Claude accounts"))
    .child(
      div()
        .min_w(0)
        .truncate()
        .px(8)
        .py(2)
        .rounded(10)
        .bg(t.selected)
        .text_size(s.label)
        .text_color(t.muted)
        .child(chip),
    )
    .child(div().flex_1())
    .when(onAdd !== null, (row) => row.child(iconButton(t, "add-account-header", "plus", "Add account", onAdd)))
    .child(
      h_flex()
        .id("close")
        .size(24)
        .flex_none()
        .justify_center()
        .items_center()
        .rounded(6)
        .cursor_pointer()
        .hover((x) => x.bg(t.hover))
        .on_mouse_down("left", stop)
        .on_click(onClose)
        .child(icon("close", 14, t.muted)),
    );
};

// The numbers: one card each, the figure large and its label below. Needs login only when there is one.
/**
 * @param {Theme} t The theme colors.
 * @param {ReturnType<typeof stats>} st The numbers to show.
 */
const statStrip = (t, st) => {
  const s = sizes();
  /** @type {[string, number, string | null][]} */
  const cells = [
    ["Accounts", st.accounts, null],
    ["In use", st.inUse, null],
    ["Panes", st.panes, null],
  ];
  if (st.needsLogin > 0) {
    cells.push(["Needs login", st.needsLogin, t.blocked]);
  }
  return h_flex()
    .flex_none()
    .rounded(10)
    .overflow_hidden()
    .border_1()
    .border_color(t.border)
    .bg(t.chrome)
    .children(
      cells.map(([label, n, color], i) =>
        v_flex()
          .id(`stat-${i}`)
          .flex_1()
          .min_w(0)
          .h(58)
          .gap(3)
          .items_center()
          .justify_center()
          .when(i > 0, (el) => el.border_l(1).border_color(t.border))
          .child(
            div()
              .text_size(s.number)
              .font_semibold()
              .text_color(color ?? (n ? t.foreground : t.muted))
              .child(String(n)),
          )
          .child(
            div()
              .text_size(s.label)
              .text_color(color ?? t.muted)
              .child(label),
          ),
      ),
    );
};

/** @param {AccountsView} v The view being drawn. */
const chipText = (v) => (present(v.current) ? `this pane · ${v.current}` : "no Claude here");

// Where the panel is: its own column, or one child of a stack it shares with other panels.
const spot = () => panelSpot(layout(), PANEL_NODE, BODY_NODE);

// The panel's visibility lives in the layout. A panel block with no such place (another layout) counts as shown.
const panelHidden = () => {
  const at = spot();
  return at !== null && !at.shown;
};

const hidePanel = () => {
  run("layout.hide", { id: spot()?.column ?? PANEL_NODE });
};

// Fits the toggle's slot in the layout to the button, so it sits next to the tab bar's own panel buttons.
/** @param {number} width The button's width, in window px. */
const fitToggle = (width) => {
  if (inCheck() || width <= 0) {
    return;
  }
  const slot = rowSlot(layout(), TOGGLE_NODE);
  if (slot === null || typeof slot.id !== "string") {
    return;
  }
  const px = Math.ceil(width / (Number(settings().zoom) || 1)) + TOGGLE_PAD;
  if (Math.abs((slot.size?.px ?? 0) - px) <= 1) {
    return;
  }
  run("layout.resize", { id: slot.id, px });
};

// The pids of every local pane whose foreground process is Claude, each once.
/** @returns {number[]} The pids of the panes running Claude. */
const claudePids = () => [
  ...new Set(
    terminals()
      .filter((t) => localAddress(t.address))
      .map(claudePid)
      .filter((pid) => pid !== null),
  ),
];

// Whoever takes the lock reads; the others see the lock and leave. A lock older than LOCK_MS belongs to a copy
// that closed mid-read.
/** @returns {boolean} True when this copy took the lock. */
const claim = () => {
  /** @type {{ at: number } | null | undefined} */
  const lock = shared(LOCK_KEY);
  if (lock && Date.now() - lock.at < LOCK_MS) {
    return false;
  }
  setShared(LOCK_KEY, { at: Date.now() });
  return true;
};

/**
 * @param {string} path The file to read.
 * @returns {Promise<string | null>} The text, or null when the file cannot be read.
 */
const readOrNull = async (path) => {
  try {
    return await readTextFile(path);
  } catch {
    return null;
  }
};

// Windows has no pgrep, so the CLI lists the children there.
/**
 * @param {number} pid The process id.
 * @param {string[]} cli The command that runs the CLI.
 */
const childrenOf = async (pid, cli) =>
  await (onWindows() ? execCli(cli, ["children", String(pid)]) : exec("pgrep", ["-P", String(pid)])).catch(() => ({
    stdout: "",
  }));

// Claude writes sessions/<pid>.json inside its own account folder. The pane's pid may be the
// `cc-accounts run` wrapper in front of claude, so its direct children are tried too.
/**
 * @param {FocusedClaude} focus The focused Claude, if any.
 * @param {Account[]} accounts The accounts the last read listed.
 * @param {string | null} current The name of the account in the focused pane, if any.
 * @param {string[]} cli The command that runs the CLI.
 * @returns {Promise<Session | null>} The session, or null when there is none.
 */
const findSession = async (focus, accounts, current, cli) => {
  const account = accounts.find((a) => a.name === current);
  if (!account) {
    return null;
  }
  const dir = account.dir ?? `${home()}/.claude`;
  const children = await childrenOf(focus.pid, cli);
  const candidates = [
    focus.pid,
    ...children.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^\d+$/u.test(l)),
  ];
  // The files are independent and few, so they are read together; the first valid one, in order, wins.
  const texts = await Promise.all(candidates.map(async (pid) => await readOrNull(`${dir}/sessions/${pid}.json`)));
  for (const text of texts) {
    if (!present(text)) {
      continue;
    }
    try {
      const { sessionId, cwd } = JSON.parse(text);
      if (SESSION_ID.test(sessionId ?? "") && typeof cwd === "string" && absolutePath(cwd)) {
        return { id: sessionId, cwd };
      }
    } catch {
      // a session file that is not JSON is skipped
    }
  }
  return null;
};

const closePopup = () => {
  const { overlay } = viewProps();
  if (overlay !== undefined && overlay !== null) {
    closeOverlay(overlay);
  }
};

// The command that opens Claude in an account: the CLI that answered the last read, else the one in the mod's folder.
const cliCommand = () => savedCli() ?? cliCandidates(appHome(), onWindows())[0];

/**
 * @param {AccountsView} v The view being drawn.
 * @returns {string} The text of the chip.
 */
const chipLabel = (v) => {
  if (present(v.error)) {
    return "?";
  }
  return v.focus ? (v.current ?? "...") : "no Claude";
};

/**
 * @param {AccountsView} v The view being drawn.
 * @returns {string} The tooltip of the toggle button.
 */
const toggleTip = (v) => {
  if (present(v.error)) {
    return v.error;
  }
  const account = present(v.current) ? v.accounts.find((a) => a.name === v.current) : null;
  return account
    ? `${account.name}: ${accountStatus(account, v.counts[account.name] ?? 0).label}`
    : "Claude Code accounts";
};

/**
 * @param {Theme} t The theme colors.
 * @param {AccountsView} v The view being drawn.
 * @returns {Element} The element to draw.
 */
const errorLine = (t, v) => div().flex_none().px(14).py(4).text_size(sizes().label).text_color(t.ansi1).child(v.error);

// What a view shows before any read has landed: what its props carry.
/**
 * @param {Props} p The props this copy of the mod was opened with.
 * @param {FocusedClaude | null} focus The focused Claude, if any.
 * @returns {AccountsView} The view being drawn.
 */
const viewFromProps = (p, focus) => ({
  accounts: p.accounts ?? [],
  counts: p.counts ?? {},
  current: p.current ?? null,
  session: p.session ?? null,
  error: p.error ?? null,
  panesOf: {},
  focus,
});

// The popup cannot grow to hold a form, and the panel may not be in the layout, so "Add account…" swaps the list
// for a small popup of its own that holds only the form.
/** @param {AccountsView} v The view being drawn. */
const openAddPopup = (v) => {
  closePopup();
  openOverlay({
    mod: "cc-accounts",
    kind: "popup",
    width: POPUP_WIDTH,
    height: ADD_POPUP_HEIGHT,
    props: {
      role: "add",
      accounts: v.accounts,
      current: v.current,
      session: v.session,
      counts: v.counts,
      error: v.error,
    },
  });
};

// The last item of the popup's list.
/**
 * @param {Theme} t The theme colors.
 * @param {AccountsView} v The view being drawn.
 * @returns {Element} The element to draw.
 */
const addRow = (t, v) =>
  h_flex()
    .id("add-account-row")
    .min_h(ADD_ROW_HEIGHT - 8)
    .mx(8)
    .mt(4)
    .px(10)
    .gap(10)
    .items_center()
    .rounded(8)
    .cursor_pointer()
    .hover((x) => x.bg(t.hover))
    .on_mouse_down("left", stop)
    .on_click(() => {
      openAddPopup(v);
    })
    .child(icon("plus", 14, t.muted))
    .child(div().text_size(sizes().body).text_color(t.foreground).child("Add account…"));

export default class ClaudeCodeAccounts extends View {
  /**
   * @param {unknown} _props The props, unused.
   * @param {Cx} cx The Herdr context.
   */
  init(_props, cx) {
    const p = viewProps();
    /** @type {string} */
    this.role = p.role ?? "menu";
    /** @type {Record<string, boolean>} */
    this.open = this.loadOpen();
    /** @type {AddForm | null} */
    this.form = null;
    /** @type {Removal | null} */
    this.removal = null;
    this.formHandle = cx.focus_handle();
    // The add popup is the form alone; a block can also start with the form open (props.form is "open").
    if (this.role === "add" || p.form === "open") {
      this.openForm(cx);
    }
    // A block can also start with the removal of one account asked for (props.remove is its name).
    if (typeof p.remove === "string") {
      this.askRemove(
        p.remove,
        p.accounts?.find((a) => a.name === p.remove),
      );
    }
    // herdr-app check runs init for real: no exec or timer may start there.
    if (inCheck()) {
      return;
    }
    if (LIVE_ROLES.has(this.role)) {
      /** @param {Cx} ticked The Herdr context. */
      const tick = async (ticked) => {
        await this.timerRead(ticked);
      };
      cx.timer.every(REFRESH_MS, tick);
    }
  }

  // ---- What the mod knows right now ----

  // The focused terminal when it runs Claude locally: the accounts and the CLI live on this computer.
  /** @returns {FocusedClaude | null} The focused Claude, or null. */
  focus() {
    const f = focused();
    const address = f?.terminal ?? f?.agent;
    if (!localAddress(address)) {
      return null;
    }
    const t = terminals().find((x) => x.address === address);
    const pid = t === undefined ? null : claudePid(t);
    return pid === null ? null : { pid, cwd: f.cwd ?? null };
  }

  // Everything a role draws, from shared state (or from props when no read has landed: a popup's first
  // frame, and the fixed props of herdr-app check). props.current and props.session only come from the popup,
  // which freezes what the pane it was opened from had.
  /** @returns {AccountsView} The view being drawn. */
  view() {
    const p = viewProps();
    const d = lastRead();
    const focus = this.focus();
    if (!d) {
      return viewFromProps(p, focus);
    }
    if (d.demo) {
      return demoView(d.accounts ?? []);
    }
    const byPid = d.byPid ?? {};
    const panesOf =
      this.role === "panel" || this.role === "menu"
        ? accountPanes({ terminals: terminals(), panes: panes(), spaces: spaces(), byPid, focus: focused() })
        : {};
    return {
      accounts: d.accounts ?? [],
      counts: countPanes({ terminals: terminals(), panes: panes(), spaces: spaces(), byPid, focus: null }),
      current: p.current ?? (focus === null ? null : (byPid[String(focus.pid)] ?? null)),
      session: p.session ?? (focus !== null && d.focusPid === focus.pid ? d.session : null),
      error: d.error ?? null,
      panesOf,
      focus,
    };
  }

  // ---- Reading: one copy at a time ----

  // Starts a read when the focus or the Claude panes changed, or the data aged out. A panel that is hidden
  // runs no command; the button's copy keeps the data fresh.
  /** @param {Cx} cx The Herdr context. */
  sync(cx) {
    const focus = this.focus();
    if (inCheck() || (this.role === "panel" && panelHidden())) {
      return focus;
    }
    if (readDue(lastRead(), readKey(focus?.pid, claudePids()), Date.now(), REFRESH_MS)) {
      void later(cx, async (readCx) => {
        await this.read(readCx, REFRESH_MS);
      });
    }
    return focus;
  }

  /** @param {Cx} cx The Herdr context. */
  async timerRead(cx) {
    if (inCheck() || (this.role === "panel" && panelHidden())) {
      return;
    }
    await this.read(cx, REFRESH_MS / 2);
  }

  // Reads the accounts, the Claude panes' accounts and the focused pane's session.
  /**
   * @param {Cx} _cx The Herdr context, unused.
   * @param {number} maxAge The age in milliseconds after which a read is due.
   */
  async read(_cx, maxAge) {
    if (inCheck()) {
      return;
    }
    const focus = this.focus();
    const pids = claudePids();
    const key = readKey(focus?.pid, pids);
    const before = lastRead();
    if (!readDue(before, key, Date.now(), maxAge) || !claim()) {
      return;
    }
    /** @type {Account[]} */
    let accounts;
    /** @type {boolean} */
    let demo;
    let cli = savedCli();
    /** @type {Record<string, string>} */
    let byPid = {};
    let session = null;
    let error = null;
    try {
      // `ls` runs on every read that is due, so a new account or the demo flag shows at the next read.
      const ls = await cliExec(["ls", "--json"], cli);
      if (ls.result.code !== 0) {
        const detail = ls.result.stderr.trim();
        throw new Error(detail === "" ? "cc-accounts ls failed" : detail);
      }
      ({ accounts, demo } = parseListing(ls.result.stdout));
      ({ cli } = ls);
      // In demo mode the panes of this computer are neither asked about nor shown.
      if (!demo) {
        // One call resolves every Claude pane. It exits 1 when a pid vanished meanwhile; its other lines still count.
        const ask = focus && !pids.includes(focus.pid) ? [...pids, focus.pid] : pids;
        if (ask.length > 0) {
          const which = await execCli(cli, ["which", ...ask.map(String)]);
          byPid = parseWhich(which.stdout, accounts);
        }
        if (focus) {
          session = await findSession(focus, accounts, byPid[String(focus.pid)] ?? null, cli);
        }
      }
    } catch (error_) {
      accounts = [];
      demo = false;
      cli = null;
      error = pathMessage(errorMessage(error_));
    }
    setShared(DATA_KEY, {
      accounts,
      demo,
      cli,
      byPid,
      session,
      focusPid: focus?.pid ?? null,
      error,
      key,
      at: Date.now(),
    });
    setShared(LOCK_KEY, null);
  }

  // ---- Actions ----

  // Demo accounts and panes are samples: clicking them does nothing.
  demo() {
    return lastRead()?.demo === true;
  }

  /** @param {string} name The account name. */
  newTab(name) {
    if (!ACCOUNT_NAME.test(name) || this.demo()) {
      return;
    }
    closePopup();
    run("tab.new", { argv: [...cliCommand(), "run", name] });
  }

  // The focused pane keeps running in its own account. --fork-session gives the copy its own session id,
  // so two live Claude processes never write to the same conversation.
  /**
   * @param {string} name The account name.
   * @param {Session | null} session The session of the focused Claude, if any.
   */
  continueHere(name, session) {
    if (!ACCOUNT_NAME.test(name) || !session || !SESSION_ID.test(session.id) || this.demo()) {
      return;
    }
    closePopup();
    run("terminal.open", {
      place: "right",
      folder: session.cwd,
      argv: [...cliCommand(), "run", name, "--resume", session.id, "--fork-session"],
    });
  }

  // A new tab in the account whose first message is /login. Whether Herdr delivers that message when the program
  // is the `cc-accounts run` wrapper is not verified, so the button's tooltip still tells the user to run /login.
  /** @param {string} name The account name. */
  logIn(name) {
    if (!ACCOUNT_NAME.test(name) || this.demo()) {
      return;
    }
    closePopup();
    run("tab.new", loginTab(cliCommand(), name));
  }

  // ---- The add form: a name, checked as it is typed; Create runs `cc-accounts add` and then opens the login tab ----

  // Opens the form (a second click only moves the keyboard back to it). InputState needs a live host call, so it is
  // made here and in init, never in render. The input is drawn on the next frame, so focus is asked again a moment later.
  /** @param {Cx} cx The Herdr context. */
  openForm(cx) {
    if (this.form) {
      this.form.input.focus();
      return;
    }
    const input = InputState.new({ placeholder: "account-name", value: "" });
    /** @type {AddForm} */
    const form = { input, busy: false, error: null };
    this.form = form;
    input.on("change", (_e, changed) => {
      form.error = null;
      changed.notify();
    });
    input.on("submit", (_e, submitted) => {
      this.submit(submitted);
    });
    input.focus();
    if (!inCheck()) {
      cx.timer.after(300, () => (this.form === form ? input.focus() : undefined));
    }
    cx.notify();
  }

  // Cancel, Esc, and a finished Create. In the add popup the form is the whole window, so it closes with it.
  /** @param {Cx} cx The Herdr context. */
  closeForm(cx) {
    this.form = null;
    if (this.role === "add") {
      closePopup();
    }
    cx.notify();
  }

  // What is wrong with the name now typed, against the accounts on screen; null while the box is empty.
  /** @param {AccountsView} v The view being drawn. */
  formProblem(v) {
    const name = this.form?.input.value().trim() ?? "";
    return name === "" ? null : newAccountProblem(name, v.accounts);
  }

  /** @param {Cx} cx The Herdr context. */
  submit(cx) {
    const { form } = this;
    if (!form || form.busy) {
      return;
    }
    const name = form.input.value().trim();
    const problem = name === "" ? "type a name first" : newAccountProblem(name, this.view().accounts);
    if (problem !== null || this.demo()) {
      form.error = problem ?? DEMO_NOTE;
      cx.notify();
      return;
    }
    form.busy = true;
    form.error = null;
    cx.notify();
    void cx.spawn(async (spawned) => {
      await this.create(form, name, spawned);
    });
  }

  // `cc-accounts add`, then the login tab, a fresh read of the list and the end of the form. A failure stays in the
  // form, short, so the name can be corrected.
  /**
   * @param {AddForm} form The add form.
   * @param {string} name The account name.
   * @param {Cx} cx The Herdr context.
   */
  async create(form, name, cx) {
    try {
      const { cli, result } = await cliExec(["add", name], savedCli());
      if (result.code !== 0) {
        form.error = failureText(result.stderr === "" ? result.stdout : result.stderr, "cc-accounts add failed");
        return;
      }
      run("tab.new", loginTab(cli, name));
      await this.refresh(cx);
      if (this.form === form) {
        this.closeForm(cx);
      }
    } catch (error) {
      form.error = pathMessage(errorMessage(error));
    } finally {
      form.busy = false;
      cx.notify();
    }
  }

  // A read that ignores the age of the last one, so a new account is on the list when the form closes.
  /** @param {Cx} cx The Herdr context. */
  async refresh(cx) {
    const data = lastRead();
    if (data) {
      setShared(DATA_KEY, { ...data, at: 0 });
    }
    await this.read(cx, REFRESH_MS);
  }

  // ---- Removing an account: the trash icon asks inside the row, Remove runs `cc-accounts remove <name> --yes` ----

  // The content that would go with the folder is what is on screen now; Remove checks it again before it runs.
  /**
   * @param {string} name The account name.
   * @param {Account | undefined} account The account.
   */
  askRemove(name, account) {
    this.removal = { name, divergent: divergentOf(account), busy: false, error: null };
  }

  /** @param {Cx} cx The Herdr context. */
  cancelRemove(cx) {
    this.removal = null;
    cx.notify();
  }

  /** @param {Cx} cx The Herdr context. */
  submitRemove(cx) {
    const { removal } = this;
    if (!removal || removal.busy) {
      return;
    }
    if (this.demo()) {
      removal.error = DEMO_NOTE;
      cx.notify();
      return;
    }
    removal.busy = true;
    removal.error = null;
    cx.notify();
    void cx.spawn(async (spawned) => {
      await this.remove(removal, spawned);
    });
  }

  // Reads the list again first: if the content that would be deleted is not what the person was shown, the
  // list is updated and the person confirms again. The read may not happen when another copy holds the lock, so
  // the CLI gets the list the person saw and refuses on any difference. Then it removes the Keychain item and
  // the folder.
  /**
   * @param {Removal} removal The removal being asked about.
   * @param {Cx} cx The Herdr context.
   */
  async remove(removal, cx) {
    try {
      await this.refresh(cx);
      if (this.demo()) {
        removal.error = DEMO_NOTE;
        return;
      }
      const v = this.view();
      if (present(v.error)) {
        removal.error = v.error;
        return;
      }
      const now = v.accounts.find((a) => a.name === removal.name);
      const files = divergentOf(now);
      if (!now || !removable(now, v.counts[now.name] ?? 0)) {
        removal.error = "this account is gone or in use now";
        return;
      }
      if (files.join("\n") !== removal.divergent.join("\n")) {
        removal.divergent = files;
        removal.error = "The files changed. Check the list and confirm again.";
        return;
      }
      const { result } = await cliExec(removeArgs(removal.name, removal.divergent), savedCli(), {
        timeout: REMOVE_TIMEOUT_MS,
      });
      if (result.code !== 0) {
        removal.error = failureText(result.stderr === "" ? result.stdout : result.stderr, "cc-accounts remove failed");
        return;
      }
      await this.refresh(cx);
      if (this.removal === removal) {
        this.removal = null;
      }
    } catch (error) {
      removal.error = pathMessage(errorMessage(error));
    } finally {
      removal.busy = false;
      cx.notify();
    }
  }

  togglePanel() {
    const at = spot();
    if (at === null || at.stack === null) {
      run("layout.toggle", { id: PANEL_NODE });
      return;
    }
    if (at.shown) {
      run("layout.hide", { id: at.column });
      return;
    }
    run("layout.select", { stack: at.stack, child: BODY_NODE });
    run("layout.show", { id: at.column });
  }

  // Takes the user to a pane: its space, then its tab, then the pane.
  /** @param {PaneItem} item The pane item. */
  goTo(item) {
    if (this.demo()) {
      return;
    }
    for (const [command, args] of goToCommands(item)) {
      run(command, args);
    }
  }

  /** @param {AccountsView} v The view being drawn. */
  openPopup(v) {
    const sections = groupAccounts(v.accounts, v.counts, v.current);
    openOverlay({
      mod: "cc-accounts",
      kind: "popup",
      width: POPUP_WIDTH,
      height: popupHeight(sections, v.error),
      props: {
        role: "menu",
        accounts: v.accounts,
        current: v.current,
        session: v.session,
        counts: v.counts,
        error: v.error,
      },
    });
  }

  // ---- Which accounts show their panes: saved per account, the focused pane's account starts open ----

  loadOpen() {
    try {
      const value = JSON.parse(localStorage.getItem(OPEN_KEY) ?? "null");
      return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  }

  /**
   * @param {string} name The account name.
   * @param {boolean} here Whether the account is the one in the focused pane.
   */
  isOpen(name, here) {
    return Object.hasOwn(this.open, name) ? this.open[name] : here;
  }

  /**
   * @param {string} name The account name.
   * @param {boolean} here Whether the account is the one in the focused pane.
   * @param {Cx} cx The Herdr context.
   */
  toggleOpen(name, here, cx) {
    this.open = { ...this.open, [name]: !this.isOpen(name, here) };
    try {
      localStorage.setItem(OPEN_KEY, JSON.stringify(this.open));
    } catch {
      // the choice then lasts until the view closes
    }
    cx.notify();
  }

  // ---- Drawing ----

  /**
   * @param {Cx} cx The Herdr context.
   * @returns {Element} The element to draw.
   */
  toggle(cx) {
    this.sync(cx);
    const v = this.view();
    const t = theme();
    const on = spot()?.shown === true;
    const name = present(v.current) && !present(v.error) ? v.current : null;
    return h_flex()
      .size_full()
      .pr(TOGGLE_PAD)
      .items_end()
      .bg(t.chrome)
      .child(
        h_flex()
          .h(TAB_STRIP)
          .flex_none()
          .items_center()
          .child(
            h_flex()
              .id("cc-accounts-toggle")
              .h(28)
              .px(9)
              .gap(6)
              .flex_none()
              .max_w(TOGGLE_MAX)
              .items_center()
              .rounded(7)
              .text_size(12.5)
              .when(on, (el) => el.bg(t.selected))
              .text_color(on ? t.foreground : t.muted)
              .hover((s) => s.bg(t.hover))
              .cursor_pointer()
              .on_size_change(({ width }) => {
                fitToggle(width);
              })
              .on_mouse_down("left", stop)
              .on_click(() => {
                this.togglePanel();
              })
              .tooltip(toggleTip(v))
              .child(name === null ? icon("users", 16, on ? t.foreground : t.muted) : avatar(t, name, 16))
              .child(
                div()
                  .min_w(0)
                  .truncate()
                  .child(name ?? "Accounts"),
              ),
          ),
      );
  }

  /**
   * @param {Cx} cx The Herdr context.
   * @returns {Element} The element to draw.
   */
  chip(cx) {
    this.sync(cx);
    const v = this.view();
    const t = theme();
    const label = chipLabel(v);
    return h_flex()
      .id("accounts-chip")
      .h(26)
      .flex_none()
      .items_center()
      .gap(6)
      .pl(3)
      .pr(10)
      .rounded(13)
      .bg(t.surface)
      .border(1)
      .border_color(t.border)
      .cursor_pointer()
      .hover((h) => h.bg(t.hover))
      .tooltip(v.error ?? "Claude Code accounts")
      .on_click(() => {
        this.openPopup(v);
      })
      .child(avatar(t, label, 20))
      .child(
        div()
          .text_size(13)
          .font_semibold()
          .text_color(v.focus ? t.foreground : t.muted)
          .child(label),
      )
      .child(icon("chevron-down", 12, t.muted));
  }

  // One account: avatar, name over email, the pane count, a check on the focused pane's account and the actions.
  // expandable: the panel, where the count opens the list of panes. The popup shows that list as the count's tooltip.
  /**
   * @param {Theme} t The theme colors.
   * @param {Account} a The account.
   * @param {AccountsView} v The view being drawn.
   * @param {boolean} expandable Whether the row can list its panes.
   * @returns {Element} The element to draw.
   */
  accountRow(t, a, v, expandable) {
    const s = sizes();
    const here = a.name === v.current;
    const st = accountStatus(a, v.counts[a.name] ?? 0);
    const items = v.panesOf[a.name] ?? [];
    const open = expandable && items.length > 0 && this.isOpen(a.name, here);
    const sub =
      st.key === "in use" && st.needsLogin
        ? div().truncate().text_size(s.label).text_color(t.blocked).child(st.label)
        : div()
            .truncate()
            .text_size(s.label)
            .text_color(t.muted)
            .child(a.email ?? "not logged in");
    const count = st.panes > 0 ? this.paneCount(t, a, st, items, expandable, open, here) : div().w(64).flex_none();
    const row = h_flex()
      .id(`row-${a.name}`)
      .min_h(ROW_HEIGHT - 4)
      .mx(8)
      .px(10)
      .py(6)
      .gap(10)
      .items_center()
      .rounded(8)
      .bg(here ? t.selected : t.background)
      .hover((x) => x.bg(here ? t.selected : t.hover))
      .child(avatar(t, a.name, 24))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(1)
          .child(div().truncate().text_size(s.body).font_medium().text_color(t.foreground).child(a.name))
          .child(sub),
      )
      .child(count)
      .child(
        div()
          .w(14)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .children(here ? [icon("check", 14, t.foreground)] : []),
      )
      .child(
        h_flex()
          .flex_none()
          .gap(2)
          .children(this.actions(t, a, st, here, v, expandable)),
      );
    const removal = expandable && this.removal?.name === a.name ? this.removal : null;
    return v_flex()
      .id(`account-${a.name}`)
      .flex_none()
      .mb(4)
      .child(row)
      .when(removal !== null, (el) => el.child(this.removeConfirm(t, a, removal)))
      .when(open, (el) =>
        el.child(
          v_flex()
            .id(`panes-of-${a.name}`)
            .ml(52)
            .mr(8)
            .mb(4)
            .gap(1)
            .children(items.map((item) => this.paneItem(t, item))),
        ),
      );
  }

  /**
   * @param {Theme} t The theme colors.
   * @param {Account} a The account.
   * @param {AccountStatus} st The status of the account.
   * @param {PaneItem[]} items The pane items.
   * @param {boolean} expandable Whether the row can list its panes.
   * @param {boolean} open Whether the row is expanded.
   * @param {boolean} here Whether the account is the one in the focused pane.
   * @returns {Element} The element to draw.
   */
  paneCount(t, a, st, items, expandable, open, here) {
    const s = sizes();
    const text = div().flex_none().text_size(s.label).text_color(t.muted).child(plural(st.panes, "pane"));
    if (!expandable || items.length === 0) {
      return h_flex()
        .id(`count-${a.name}`)
        .w(64)
        .flex_none()
        .justify_end()
        .tooltip(paneTooltip(items) || plural(st.panes, "pane"))
        .child(text);
    }
    return h_flex()
      .id(`count-${a.name}`)
      .h(24)
      .w(64)
      .flex_none()
      .px(4)
      .gap(3)
      .items_center()
      .justify_end()
      .rounded(6)
      .cursor_pointer()
      .hover((x) => x.bg(t.hover))
      .tooltip(open ? "Hide the panes" : "Show the panes")
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => {
        this.toggleOpen(a.name, here, cx);
      })
      .child(text)
      .child(icon(open ? "chevron-down" : "chevron-right", 12, t.muted));
  }

  // A pane that runs Claude in the account: its status dot, where it is and what it works on. A click goes there.
  /**
   * @param {Theme} t The theme colors.
   * @param {PaneItem} item The pane item.
   * @returns {Element} The element to draw.
   */
  paneItem(t, item) {
    const s = sizes();
    const color = { working: t.working, blocked: t.blocked, done: t.done, idle: t.idle }[item.status] ?? t.dim;
    return h_flex()
      .id(`pane-${item.terminal}`)
      .h(26)
      .px(8)
      .gap(8)
      .items_center()
      .rounded(6)
      .cursor_pointer()
      .bg(item.focused ? t.selected : t.background)
      .hover((x) => x.bg(item.focused ? t.selected : t.hover))
      .tooltip(item.status ? `${item.where} · ${item.status}` : item.where)
      .on_mouse_down("left", stop)
      .on_click(() => {
        this.goTo(item);
      })
      .child(dot(color))
      .child(div().min_w(0).truncate().text_size(s.label).font_medium().text_color(t.foreground).child(item.where))
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(s.label - 1)
          .text_color(t.dim)
          .child(item.detail),
      )
      .when(item.focused, (el) => el.child(icon("check", 12, t.muted)));
  }

  /**
   * @param {Theme} t The theme colors.
   * @param {Account} a The account.
   * @param {AccountStatus} st The status of the account.
   * @param {boolean} here Whether the account is the one in the focused pane.
   * @param {AccountsView} v The view being drawn.
   * @param {boolean} expandable Whether the row can list its panes.
   * @returns {Element[]} The elements to draw.
   */
  actions(t, a, st, here, v, expandable) {
    /** @type {Element[]} */
    const out = [];
    if (st.needsLogin) {
      out.push(
        iconButton(t, `login-${a.name}`, "log-in", "Open a tab and run /login", () => {
          this.logIn(a.name);
        }),
      );
    } else {
      out.push(
        iconButton(t, `tab-${a.name}`, "plus", "New tab", () => {
          this.newTab(a.name);
        }),
      );
      if (v.session && !here) {
        out.push(
          iconButton(t, `continue-${a.name}`, "fork", "Continue here in a fork", () => {
            this.continueHere(a.name, v.session);
          }),
        );
      }
    }
    // Removing is for the panel only, never for the default account or one a pane is using.
    if (expandable && removable(a, st.panes)) {
      out.push(
        iconButton(t, `remove-${a.name}`, "trash", "Remove account", (_e, cx) => {
          this.askRemove(a.name, a);
          cx.notify();
        }),
      );
    }
    return out;
  }

  // The question under the row of the account: what goes, the content that goes with it, an error, Cancel and Remove.
  /**
   * @param {Theme} t The theme colors.
   * @param {Account} a The account.
   * @param {Removal} removal The removal being asked about.
   * @returns {Element} The element to draw.
   */
  removeConfirm(t, a, removal) {
    const s = sizes();
    return v_flex()
      .id(`remove-confirm-${a.name}`)
      .flex_none()
      .mx(8)
      .mt(2)
      .mb(4)
      .p(10)
      .gap(8)
      .rounded(8)
      .border(1)
      .border_color(t.blocked)
      .bg(t.background)
      .child(
        div()
          .text_size(s.body)
          .text_color(t.foreground)
          .child(`Remove ${a.name}? Its login is deleted ${onWindows() ? "with the folder" : "from the Keychain"}.`),
      )
      .when(removal.divergent.length > 0, (el) =>
        el.child(
          v_flex()
            .gap(2)
            .child(div().text_size(s.label).text_color(t.muted).child("Its own content is deleted with the folder:"))
            .children(
              removal.divergent.map((name) =>
                div().min_w(0).truncate().text_size(s.label).text_color(t.dim).child(name),
              ),
            ),
        ),
      )
      .when(Boolean(removal.error), (el) =>
        el.child(div().text_size(s.label).text_color(t.blocked).child(removal.error)),
      )
      .child(
        h_flex()
          .gap(8)
          .justify_end()
          .child(
            textButton(t, "remove-cancel", "Cancel", "plain", (_e, cx) => {
              this.cancelRemove(cx);
            }),
          )
          .child(
            textButton(t, "remove-confirm", removal.busy ? "Removing…" : "Remove", "danger", (_e, cx) => {
              this.submitRemove(cx);
            }),
          ),
      );
  }

  // The form: a label, the name box (its border turns `blocked` on a bad name), the message below it in `blocked`
  // and Cancel and Create. Enter submits through the input, Esc cancels through the container's key handler.
  /**
   * @param {Theme} t The theme colors.
   * @param {AccountsView} v The view being drawn.
   * @returns {Element} The element to draw.
   */
  addForm(t, v) {
    const { form } = this;
    const s = sizes();
    const problem = this.formProblem(v);
    const shown = form.error ?? problem;
    return v_flex()
      .id("add-form")
      .flex_none()
      .mx(8)
      .mt(8)
      .p(10)
      .gap(8)
      .rounded(8)
      .border(1)
      .border_color(t.border)
      .bg(t.background)
      .track_focus(this.formHandle)
      .on_key_down((e, cx) => {
        if (e.key !== "escape") {
          return;
        }
        cx.stop_propagation();
        this.closeForm(cx);
      })
      .child(
        div()
          .text_size(s.label - 1)
          .font_semibold()
          .text_color(t.muted)
          .child("NEW ACCOUNT"),
      )
      .child(
        Input.new(form.input)
          .h(30)
          .px(10)
          .rounded(6)
          .border(1)
          .border_color(problem === null ? t.border : t.blocked)
          .bg(t.raised)
          .text_size(s.body)
          .text_color(t.foreground),
      )
      .when(Boolean(shown), (el) => el.child(div().text_size(s.label).text_color(t.blocked).child(shown)))
      .child(
        h_flex()
          .gap(8)
          .justify_end()
          .child(
            textButton(t, "add-cancel", "Cancel", "plain", (_e, cx) => {
              this.closeForm(cx);
            }),
          )
          .child(
            textButton(t, "add-create", form.busy ? "Creating…" : "Create", "primary", (_e, cx) => {
              this.submit(cx);
            }),
          ),
      );
  }

  /**
   * @param {Theme} t The theme colors.
   * @param {AccountsView} v The view being drawn.
   * @param {boolean} expandable Whether the row can list its panes.
   * @returns {Element[]} The elements to draw.
   */
  sections(t, v, expandable) {
    return groupAccounts(v.accounts, v.counts, v.current).flatMap((section) => [
      sectionLabel(t, section),
      ...section.items.map((a) => this.accountRow(t, a, v, expandable)),
    ]);
  }

  /**
   * @param {Cx} cx The Herdr context.
   * @returns {Element} The element to draw.
   */
  menu(cx) {
    if (!inCheck()) {
      this.sync(cx);
    }
    const v = this.view();
    const t = theme();
    return v_flex()
      .id("accounts-menu")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .text_color(t.foreground)
      .child(
        header(
          t,
          chipText(v),
          () => {
            closePopup();
          },
          () => {
            openAddPopup(v);
          },
        ),
      )
      .child(
        v_flex()
          .id("accounts-menu-list")
          .flex_1()
          .min_h(0)
          .pb(8)
          .overflow_y_scroll()
          .children([...this.sections(t, v, false), addRow(t, v)]),
      )
      .when(Boolean(v.error), (el) => el.child(errorLine(t, v)));
  }

  /**
   * @param {Cx} cx The Herdr context.
   * @returns {Element} The element to draw.
   */
  panel(cx) {
    this.sync(cx);
    const v = this.view();
    const t = theme();
    const s = sizes();
    return v_flex()
      .id("accounts-panel")
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .text_color(t.foreground)
      .text_size(s.body)
      .child(
        header(
          t,
          chipText(v),
          () => {
            hidePanel();
          },
          (_e, clicked) => {
            this.openForm(clicked);
          },
        ),
      )
      .child(
        div()
          .flex_none()
          .px(14)
          .pb(12)
          .border_b(1)
          .border_color(t.border)
          .child(statStrip(t, stats(v.accounts, v.counts))),
      )
      .child(
        v_flex()
          .id("accounts-panel-list")
          .flex_1()
          .min_h(0)
          .pb(8)
          .overflow_y_scroll()
          .children([
            ...(this.form === null || this.form === undefined ? [] : [this.addForm(t, v)]),
            ...this.sections(t, v, true),
          ]),
      )
      .when(Boolean(v.error), (el) => el.child(errorLine(t, v)))
      .child(
        v_flex()
          .flex_none()
          .px(14)
          .py(10)
          .gap(8)
          .border_t(1)
          .border_color(t.border)
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .child(icon("info", 14, t.muted))
              .child(div().flex_1().min_w(0).text_size(s.label).text_color(t.muted).child(TIP)),
          )
          .child(
            textButton(t, "add-account", "Add account", "plain", (_e, clicked) => {
              this.openForm(clicked);
            }),
          ),
      );
  }

  // The small popup "Add account…" opens: the title row and the form.
  /** @returns {Element} The element to draw. */
  addPopup() {
    const v = this.view();
    const t = theme();
    return v_flex()
      .id("accounts-add")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .text_color(t.foreground)
      .child(
        header(t, "new account", () => {
          closePopup();
        }),
      )
      .when(Boolean(this.form), (el) => el.child(this.addForm(t, v)));
  }

  /**
   * @param {Cx} cx The Herdr context.
   * @returns {Element} The element to draw.
   */
  render(cx) {
    if (this.role === "add") {
      return this.addPopup();
    }
    if (this.role === "chip") {
      return this.chip(cx);
    }
    if (this.role === "toggle") {
      return this.toggle(cx);
    }
    if (this.role === "panel") {
      return this.panel(cx);
    }
    return this.menu(cx);
  }
}
