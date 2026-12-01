#!/usr/bin/env node
// Binds one key in a Herdr keys.json without disturbing the rest of the file.
// usage: bind-key.mjs <check|write> <keys.json> <key> <action>
// stdout: "present" (already bound to this action), "free" (check) or "written (backup at ...)".
// Exit 3: the key is taken by another action, in any section.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";

const MODIFIERS = ["ctrl", "alt", "shift", "cmd"];

/**
 * Describes a caught error in one short word or sentence.
 * @param {unknown} error The caught value.
 * @returns {string} The error code when there is one, else its message.
 */
const reason = (error) => {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return String(code ?? (error instanceof Error ? error.message : error));
};

/**
 * Normalizes a key name so "shift-ctrl-a" and "ctrl-shift-a" compare as the same key.
 * @param {string} key The key as written in keys.json.
 * @returns {string} The key with its modifiers in a fixed order.
 */
const normalizeKey = (key) => {
  let rest = key.toLowerCase();
  const found = new Set();
  const nextModifier = () =>
    MODIFIERS.find((modifier) => rest.startsWith(`${modifier}-`) && rest.length > modifier.length + 1);
  for (let modifier = nextModifier(); modifier !== undefined; modifier = nextModifier()) {
    found.add(modifier);
    rest = rest.slice(modifier.length + 1);
  }
  return [...MODIFIERS.filter((modifier) => found.has(modifier)), rest].join("-");
};

/**
 * Prints a message to stderr and exits.
 * @param {string} message The text to print.
 * @param {number} [code] The exit code.
 * @returns {never} Never returns.
 */
const fail = (message, code = 1) => {
  process.stderr.write(`${message}\n`);
  process.exit(code);
};

/**
 * Checks or writes the key binding.
 * @param {string[]} args The command line arguments after the script name.
 */
const main = ([mode, file, key, action]) => {
  if (!["check", "write"].includes(mode) || !file || !key || !action) {
    fail("usage: bind-key.mjs <check|write> <keys.json> <key> <action>", 2);
  }
  const target = realpathSync(file);
  let keys;
  try {
    keys = JSON.parse(readFileSync(target, "utf-8"));
  } catch {
    fail(`${file} is not valid JSON`);
  }
  if (typeof keys !== "object" || keys === null || Array.isArray(keys)) {
    fail(`${file} is not a JSON object`);
  }

  const wanted = normalizeKey(key);
  let present = false;
  for (const [section, map] of Object.entries(keys)) {
    if (typeof map !== "object" || map === null) {
      continue;
    }
    for (const [existing, bound] of Object.entries(map)) {
      if (normalizeKey(existing) !== wanted) {
        continue;
      }
      if (bound !== action) {
        fail(`${key} is already taken in "${section}" (as ${existing}): ${JSON.stringify(bound)}`, 3);
      }
      if (section === "global") {
        present = true;
      }
    }
  }
  if (present) {
    process.stdout.write("present\n");
    return;
  }
  if (mode === "check") {
    process.stdout.write("free\n");
    return;
  }

  // Milliseconds plus random bytes, so two runs in the same instant never pick the same name; COPYFILE_EXCL
  // makes a name that is taken an error instead of an overwrite.
  const backup = `${target}.bak-${Date.now()}-${randomBytes(3).toString("hex")}`;
  try {
    copyFileSync(target, backup, constants.COPYFILE_EXCL);
  } catch (error) {
    fail(`could not back up ${target} to ${backup}: ${reason(error)}`);
  }
  keys.global = { ...keys.global, [key]: action };
  const fileMode = statSync(target).mode % 4096;
  const temp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(keys, null, 2)}\n`, { flag: "wx", mode: fileMode });
    chmodSync(temp, fileMode);
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    fail(`could not write ${target}: ${reason(error)}`);
  }
  process.stdout.write(`written (backup at ${backup})\n`);
};

main(process.argv.slice(2));
