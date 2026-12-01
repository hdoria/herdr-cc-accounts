#!/usr/bin/env node
// Adds the cc-accounts toggle button and side panel to a Herdr layout, or takes them out again.
// usage: place-layout.mjs <apply|remove> [--app <dir>] [--file <layout.json>] [--dry-run]
// The layout is --file, else the one Herdr reports as shown (the "layout" key of <app>/shared.json).
// Exit 1: nothing was written and the reason is on stderr. --dry-run prints the resulting JSON instead of writing.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

const TOGGLE_ID = "cc-accounts-toggle";
const PANEL_ID = "cc-accounts-panel";
const BODY_ID = "cc-accounts";

const SHIPPED_LAYOUTS = new Set(["main", "terminals", "win98"]);

// Room for the 16 px avatar and about twelve characters of an account name; "Accounts" fits, longer names
// end in an ellipsis. The 10 px right padding of the block is part of the width.
const TOGGLE_WIDTH = 140;
/**
 * The toggle button node.
 * @param {number} [px] The width in pixels.
 * @returns {LayoutNode} The node.
 */
const TOGGLE_NODE = (px = TOGGLE_WIDTH) => ({
  id: TOGGLE_ID,
  type: "block",
  content: { mod: "cc-accounts", props: { role: "toggle" } },
  size: { px },
});
// Widths this script wrote before; such a node is ours and is resized instead of being a conflict.
const LEGACY_TOGGLE_WIDTHS = [150];

/**
 * The side panel node.
 * @returns {LayoutNode} The node.
 */
const PANEL_NODE = () => ({
  id: PANEL_ID,
  type: "column",
  hidden: true,
  size: { px: 360 },
  min: 300,
  max: 600,
  children: [{ id: BODY_ID, type: "block", content: { mod: "cc-accounts", props: { role: "panel" } } }],
});

/**
 * @typedef {object} LayoutNode
 * @property {string} [id] The id of the node.
 * @property {string} [type] The kind of node: "row", "column" or "block".
 * @property {boolean} [hidden] Whether the node starts hidden.
 * @property {LayoutNode[]} [children] The nodes inside this one.
 * @property {{ mod?: string, tab?: string, props?: Record<string, unknown> }} [content] What a block shows.
 * @property {{ px: number }} [size] The size in pixels.
 * @property {number} [min] The least size in pixels.
 * @property {number} [max] The greatest size in pixels.
 */

/** @typedef {LayoutNode & { children: LayoutNode[] }} Row */

/**
 * Describes a caught error in one short word or sentence.
 * @param {unknown} error The caught value.
 * @returns {string} The error code when there is one, else its message.
 */
const reason = (error) => {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return String(code ?? (error instanceof Error ? error.message : error));
};

/** A failure the user is told about: nothing was written and the reason goes to stderr. */
class AbortError extends Error {
  /**
   * @param {string} message The reason, printed after "place-layout:".
   * @param {number} [exitCode] The exit code: 2 for a usage error, else 1.
   */
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "AbortError";
    this.exitCode = exitCode;
  }
}

/**
 * Calls `visit` on a node and then on each of its descendants.
 * @param {LayoutNode} node The node to start from.
 * @param {(node: LayoutNode, parent: LayoutNode | null) => void} visit Called with each node and its parent.
 * @param {LayoutNode | null} [parent] The parent of `node`.
 */
const walk = (node, visit, parent = null) => {
  visit(node, parent);
  for (const child of node.children ?? []) {
    walk(child, visit, node);
  }
};

/**
 * Finds the first node with an id.
 * @param {LayoutNode} root The layout.
 * @param {string | undefined} id The id to look for.
 * @returns {{ node: LayoutNode, parent: LayoutNode | null } | null} The node and its parent, or null.
 */
const findNode = (root, id) => {
  /** @type {{ node: LayoutNode, parent: LayoutNode | null } | null} */
  let found = null;
  walk(root, (node, parent) => {
    if (node?.id === id && !found) {
      found = { node, parent };
    }
  });
  return found;
};

/**
 * Tells whether a node is a row with a matching child.
 * @param {LayoutNode} node The node to test.
 * @param {(child: LayoutNode) => boolean} matches Tells whether a child is the one wanted.
 * @returns {node is Row} True for a row with at least one matching child.
 */
const isRowWith = (node, matches) => node.type === "row" && (node.children ?? []).some(matches);

/**
 * Finds the rows that hold a matching child.
 * @param {LayoutNode} root The layout.
 * @param {(child: LayoutNode) => boolean} matches Tells whether a child is the one wanted.
 * @returns {Row[]} The rows, in layout order.
 */
const rowsWhere = (root, matches) => {
  /** @type {Row[]} */
  const rows = [];
  walk(root, (node) => {
    if (isRowWith(node, matches)) {
      rows.push(node);
    }
  });
  return rows;
};

/**
 * Finds the single row that holds a matching child, or aborts.
 * @param {LayoutNode} root The layout.
 * @param {(child: LayoutNode) => boolean} matches Tells whether a child is the one wanted.
 * @param {string} what What the row must hold, for the error message.
 * @param {string} hint What to do when there is not exactly one such row.
 * @returns {Row} The row.
 */
const targetRow = (root, matches, what, hint) => {
  const rows = rowsWhere(root, matches);
  if (rows.length === 1) {
    return rows[0];
  }
  const why = rows.length === 0 ? `no row of the layout holds ${what}` : `${rows.length} rows hold ${what}`;
  throw new AbortError(`${why}. ${hint}`);
};

const SHIPPED_HINT =
  "Herdr's own layouts (main, terminals, win98) are replaced on every start; clone the layout first " +
  "(herdr-app do layout.clone) or paste the JSON from the README by hand.";

// What each spec must look like if it is already in the layout, so a node with our id but other content is a conflict.
/**
 * Tells how the layout holds a node of this script.
 * @param {LayoutNode} root The layout.
 * @param {LayoutNode} spec The node as this script writes it.
 * @param {string[]} ownIds Every id this script inserts for the spec.
 * @param {LayoutNode[]} [legacy] Older forms of the spec that are still ours.
 * @returns {"present" | "legacy" | "conflict" | "absent"} The state of the node.
 */
const classify = (root, spec, ownIds, legacy = []) => {
  const hit = findNode(root, spec.id);
  if (hit) {
    if (isDeepStrictEqual(hit.node, spec)) {
      return "present";
    }
    return legacy.some((old) => isDeepStrictEqual(hit.node, old)) ? "legacy" : "conflict";
  }
  for (const id of ownIds) {
    if (id !== spec.id && findNode(root, id)) {
      return "conflict";
    }
  }
  return "absent";
};

/**
 * Adds the toggle and the panel to the layout.
 * @param {LayoutNode} root The layout, edited in place.
 * @returns {string[]} What was done, one note each.
 */
const apply = (root) => {
  const toggle = TOGGLE_NODE();
  const panel = PANEL_NODE();
  const legacyToggles = LEGACY_TOGGLE_WIDTHS.map((px) => TOGGLE_NODE(px));
  const states = {
    toggle: classify(root, toggle, [TOGGLE_ID], legacyToggles),
    panel: classify(root, panel, [PANEL_ID, BODY_ID]),
  };
  for (const [name, state] of Object.entries(states)) {
    if (state === "conflict") {
      throw new AbortError(
        `the layout already has a node with the id of the ${name} but different content; nothing was changed.`,
      );
    }
  }
  /** @type {string[]} */
  const notes = [];
  /** @type {(() => void)[]} */
  const edits = [];
  const legacyHit = findNode(root, TOGGLE_ID);
  if (states.toggle === "legacy" && legacyHit) {
    edits.push(() => {
      Object.assign(legacyHit.node, toggle);
    });
    notes.push(`toggle resized to ${TOGGLE_WIDTH} px`);
  }
  if (states.toggle === "absent") {
    const row = targetRow(root, (c) => c?.content?.mod === "tabs", 'the "tabs" block', SHIPPED_HINT);
    edits.push(() => {
      // Before the last toggle button of another mod, so the buttons keep the order they already had; at the
      // end of the row when there is none.
      const at = row.children.findLastIndex((c) => c.content?.props?.role === "toggle");
      row.children.splice(at === -1 ? row.children.length : at, 0, toggle);
    });
    notes.push("toggle added to the tab bar row");
  }
  if (states.panel === "absent") {
    const row = targetRow(
      root,
      (c) => c?.content?.tab === "active",
      'the active tab\'s block ("content": {"tab": "active"})',
      SHIPPED_HINT,
    );
    edits.push(() => {
      row.children.splice(row.children.findIndex((c) => c?.content?.tab === "active") + 1, 0, panel);
    });
    notes.push("panel added after the active tab block");
  }
  for (const edit of edits) {
    edit();
  }
  return notes.length ? notes : ["already in place"];
};

/**
 * Takes the toggle and the panel out of the layout.
 * @param {LayoutNode} root The layout, edited in place.
 * @returns {string[]} What was done, one note each.
 */
const remove = (root) => {
  /** @type {string[]} */
  const notes = [];
  /** @type {{ node: LayoutNode, siblings: LayoutNode[] }[]} */
  const taking = [];
  /** @type {[string, LayoutNode[]][]} */
  const ours = [
    [TOGGLE_ID, [TOGGLE_NODE(), ...LEGACY_TOGGLE_WIDTHS.map((px) => TOGGLE_NODE(px))]],
    [PANEL_ID, [PANEL_NODE()]],
  ];
  for (const [id, specs] of ours) {
    const hit = findNode(root, id);
    if (!hit) {
      continue;
    }
    if (!specs.some((spec) => isDeepStrictEqual(hit.node, spec))) {
      throw new AbortError(
        `the node "${id}" is not the one this script inserts (it was edited); remove it by hand. Nothing was changed.`,
      );
    }
    const siblings = hit.parent?.children;
    if (!siblings) {
      throw new AbortError(`the node "${id}" is the root of the layout; remove it by hand. Nothing was changed.`);
    }
    taking.push({ node: hit.node, siblings });
    notes.push(`${id} removed`);
  }
  for (const { node, siblings } of taking) {
    siblings.splice(siblings.indexOf(node), 1);
  }
  return notes.length ? notes : ["nothing to remove"];
};

/**
 * Reads the command line.
 * @param {string[]} argv The arguments after the script name.
 * @returns {{ command: string, app: string, file: string | null, dryRun: boolean }} The options.
 */
const parseArgs = (argv) => {
  const [command = "", ...rest] = argv;
  /** @type {{ command: string, app: string, file: string | null, dryRun: boolean }} */
  const opts = {
    command,
    app: process.env.HERDR_APP_HOME ?? path.join(homedir(), ".config", "herdr-app"),
    file: null,
    dryRun: false,
  };
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === "--dry-run") {
      opts.dryRun = true;
    } else if (rest[i] === "--app" && rest[i + 1]) {
      i += 1;
      opts.app = rest[i];
    } else if (rest[i] === "--file" && rest[i + 1]) {
      i += 1;
      opts.file = rest[i];
    } else {
      throw new AbortError(`unknown argument "${rest[i]}"`, 2);
    }
  }
  if (!["apply", "remove"].includes(command)) {
    throw new AbortError("usage: place-layout.mjs <apply|remove> [--app <dir>] [--file <layout.json>] [--dry-run]", 2);
  }
  return opts;
};

/**
 * Finds the layout file Herdr reports as shown.
 * @param {string} app The Herdr app folder.
 * @returns {string} The path of the layout file.
 */
const activeLayout = (app) => {
  try {
    const name = JSON.parse(readFileSync(path.join(app, "shared.json"), "utf-8")).layout;
    if (typeof name === "string" && /^[\w.-]+$/u.test(name)) {
      return path.join(app, "layouts", `${name}.json`);
    }
  } catch {
    // no readable shared.json: the caller is told to pass --file
  }
  throw new AbortError(
    `could not tell which layout is shown (no "layout" in ${path.join(app, "shared.json")}); pass it with --file <layout.json>`,
  );
};

// ino:size:mtime of the file, so a write by someone else between our read and our rename is noticed.
/**
 * Takes the fingerprint of a file.
 * @param {string} file The file.
 * @returns {string} The inode, size and modification time, joined.
 */
export const fingerprint = (file) => {
  const stat = lstatSync(file);
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
};

// Milliseconds plus random bytes, so two runs in the same instant never pick the same name.
/**
 * Picks a name for the backup of a file.
 * @param {string} target The file to back up.
 * @returns {string} The backup path.
 */
export const backupPath = (target) => `${target}.bak-${Date.now()}-${randomBytes(3).toString("hex")}`;

// Backs up, then writes through a temporary file and a rename. Aborts, leaving the target as it is, when the
// file changed since `seen` was taken or when the backup name is already taken (COPYFILE_EXCL).
/**
 * Writes the layout file, keeping a backup.
 * @param {string} target The file to write.
 * @param {string} text The new content.
 * @param {string} seen The fingerprint of the file when it was read.
 * @param {{ beforeRename?: () => void, backupAs?: string }} [options] Test hooks: a call before the rename and a fixed backup name.
 * @returns {string} The backup path.
 */
export const writeLayout = (target, text, seen, { beforeRename, backupAs } = {}) => {
  const backup = backupAs ?? backupPath(target);
  try {
    copyFileSync(target, backup, constants.COPYFILE_EXCL);
  } catch (error) {
    throw new AbortError(`could not back up ${target} to ${backup}: ${reason(error)}`);
  }
  const mode = statSync(target).mode % 4096;
  const temp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, text, { flag: "wx", mode });
    chmodSync(temp, mode);
    beforeRename?.();
    if (fingerprint(target) !== seen) {
      throw new AbortError(`${target} changed while it was being edited; nothing was written, run the command again`);
    }
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    if (error instanceof AbortError) {
      throw error;
    }
    throw new AbortError(`could not write ${target}: ${reason(error)}`);
  }
  return backup;
};

/** Applies or removes the nodes in the layout file and reports what happened. */
const main = () => {
  const opts = parseArgs(process.argv.slice(2));
  const file = opts.file ?? activeLayout(opts.app);
  if (SHIPPED_LAYOUTS.has(path.basename(file).replace(/\.json$/u, ""))) {
    throw new AbortError(`"${path.basename(file)}" is a Herdr layout. ${SHIPPED_HINT}`);
  }
  /** @type {string} */
  let target;
  /** @type {LayoutNode} */
  let root;
  /** @type {string} */
  let seen;
  try {
    target = realpathSync(file);
    seen = fingerprint(target);
    root = JSON.parse(readFileSync(target, "utf-8"));
  } catch (error) {
    throw new AbortError(`could not read ${file} as JSON (${reason(error)})`);
  }
  if (typeof root !== "object" || root === null || Array.isArray(root)) {
    throw new AbortError(`${file} is not a layout object`);
  }

  const before = JSON.stringify(root);
  const notes = (opts.command === "apply" ? apply : remove)(root);
  const changed = JSON.stringify(root) !== before;
  const text = `${JSON.stringify(root, null, 2)}\n`;

  if (opts.dryRun) {
    process.stdout.write(text);
    process.stderr.write(`${notes.join("; ")} (dry run, ${target} untouched)\n`);
    return;
  }
  if (!changed) {
    process.stdout.write(`${notes.join("; ")} (${target})\n`);
    return;
  }

  const backup = writeLayout(target, text, seen);
  process.stdout.write(`${notes.join("; ")} (${target}, backup at ${backup})\n`);
};

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    main();
  } catch (error) {
    if (!(error instanceof AbortError)) {
      throw error;
    }
    process.stderr.write(`place-layout: ${error.message}\n`);
    process.exit(error.exitCode);
  }
}
