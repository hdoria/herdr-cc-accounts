#!/usr/bin/env node
// The build of this repository. Herdr loads the mod's JavaScript as it is, so there is nothing to compile; what
// can go wrong is the folder the gallery copies (mods/cc-accounts/) not working on its own. This checks that it
// does: the files an install needs are there, the CLI is executable, no module reaches outside the folder, no icon
// is orphaned, and the repository root has the RECIPE.md (with the sections the gallery asks for, in order) and the
// preview.png the gallery lists the mod with.
// usage: check-package.mjs [<repo root>]

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

export const MOD_NAME = "cc-accounts";
export const REQUIRED = ["main.js", "model.js", "cli.js", "cc-accounts", "cc-accounts.cmd", "package.json", "mod.json"];
const GALLERY = ["RECIPE.md", "preview.png"];
const RECIPE_SECTIONS = ["What you see", "How it behaves", "Built from", "Watch out", "Done when"];
const MODULES = ["main.js", "model.js", "cli.js"];

/**
 * Reads a text file.
 * @param {string} file The file to read.
 * @returns {string | null} The content, or null when the file cannot be read.
 */
const read = (file) => {
  try {
    return readFileSync(file, "utf-8");
  } catch {
    return null;
  }
};

/**
 * Checks the files of the mod folder: the required ones, and the CLI's mode and shebang.
 * @param {string} mod The mod folder.
 * @returns {string[]} One sentence per problem.
 */
const checkFiles = (mod) => {
  /** @type {string[]} */
  const found = [];
  for (const file of REQUIRED) {
    if (read(path.join(mod, file)) === null) {
      found.push(`mods/${MOD_NAME}/${file} is missing`);
    }
  }

  // Windows keeps no executable bit: the mod runs the CLI through node there, and git keeps the bit for the rest.
  try {
    // The CLI is executable when any of the three octal digits of its mode is odd.
    const digits = statSync(path.join(mod, "cc-accounts")).mode.toString(8).padStart(3, "0").slice(-3);
    if (process.platform !== "win32" && /^[02468]{3}$/u.test(digits)) {
      found.push("the CLI is not executable");
    }
  } catch {
    // a missing CLI is already reported above
  }
  if (!(read(path.join(mod, "cc-accounts")) ?? "#!/usr/bin/env node").startsWith("#!/usr/bin/env node\n")) {
    found.push("the CLI does not start with the node shebang");
  }
  return found;
};

/**
 * Checks that no module imports a file outside the mod folder.
 * @param {string} mod The mod folder.
 * @returns {string[]} One sentence per problem.
 */
const checkImports = (mod) => {
  /** @type {string[]} */
  const found = [];
  for (const file of MODULES) {
    for (const [, specifier] of (read(path.join(mod, file)) ?? "").matchAll(/from "(?<specifier>\.[^"]*)"/gu)) {
      if (specifier.startsWith("../") || read(path.join(mod, specifier)) === null) {
        found.push(`${file} imports ${specifier}, which is not a file of the folder`);
      }
    }
  }
  return found;
};

/**
 * Checks the icons folder against what main.js loads.
 * @param {string} mod The mod folder.
 * @returns {string[]} One sentence per problem.
 */
const checkIcons = (mod) => {
  /** @type {string[]} */
  const found = [];
  const mainSource = read(path.join(mod, "main.js")) ?? "";
  /** @type {string[]} */
  let icons = [];
  try {
    icons = readdirSync(path.join(mod, "icons")).filter((name) => name.endsWith(".svg"));
  } catch {
    found.push(`mods/${MOD_NAME}/icons is missing`);
  }
  for (const icon of icons) {
    if (!mainSource.includes(`"${icon.slice(0, -4)}"`)) {
      found.push(`icons/${icon} is not used by main.js`);
    }
  }
  if (!mainSource.includes(`mods/${MOD_NAME}/icons/`)) {
    found.push(`main.js does not load its icons from mods/${MOD_NAME}/icons/`);
  }
  return found;
};

/**
 * Checks mod.json.
 * @param {string} mod The mod folder.
 * @returns {string[]} One sentence per problem.
 */
const checkManifest = (mod) => {
  /** @type {string[]} */
  const found = [];
  const manifest = read(path.join(mod, "mod.json"));
  try {
    if (manifest !== null && typeof JSON.parse(manifest).title !== "string") {
      found.push("mod.json has no title");
    }
  } catch {
    found.push("mod.json is not valid JSON");
  }
  return found;
};

/**
 * Checks the files of the repository root the gallery needs: the gallery files, RECIPE.md and keys.json.
 * @param {string} root The repository root.
 * @returns {string[]} One sentence per problem.
 */
const checkRoot = (root) => {
  /** @type {string[]} */
  const found = [];
  for (const file of GALLERY) {
    if (read(path.join(root, file)) === null) {
      found.push(`${file} is missing`);
    }
  }

  const recipe = read(path.join(root, "RECIPE.md")) ?? "";
  let from = 0;
  for (const section of RECIPE_SECTIONS) {
    const at = recipe.indexOf(`**${section}`, from);
    if (at === -1) {
      found.push(`RECIPE.md has no "${section}" section, or has it out of order`);
    } else {
      from = at;
    }
  }

  const keys = read(path.join(root, "keys.json"));
  if (keys === null || !keys.includes(`mod.open:${MOD_NAME}`)) {
    found.push(`keys.json does not bind mod.open:${MOD_NAME}`);
  }
  return found;
};

/**
 * Everything wrong with the mod folder, one sentence each. An empty list means the folder can be copied as is.
 * @param {string} root The repository root.
 * @returns {string[]} One sentence per problem.
 */
export const problems = (root) => {
  const mod = path.join(root, "mods", MOD_NAME);
  return [...checkFiles(mod), ...checkImports(mod), ...checkIcons(mod), ...checkManifest(mod), ...checkRoot(root)];
};

/** Prints the result of the check and sets the exit code. */
const main = () => {
  const root = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, ".."));
  const found = problems(root);
  if (found.length === 0) {
    process.stdout.write(`ok: mods/${MOD_NAME} is self-contained and ready for the gallery\n`);
    return;
  }
  for (const line of found) {
    process.stderr.write(`${line}\n`);
  }
  process.exitCode = 1;
};

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  main();
}
