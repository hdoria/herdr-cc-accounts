import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";

// The rules of the core preset that need type information (`oxlint --rules --format=json`, type_aware: true).
const TYPE_AWARE = [
  "await-thenable",
  "consistent-return",
  "consistent-type-exports",
  "dot-notation",
  "no-array-delete",
  "no-base-to-string",
  "no-confusing-void-expression",
  "no-deprecated",
  "no-duplicate-type-constituents",
  "no-floating-promises",
  "no-for-in-array",
  "no-generated-empty-object-type",
  "no-implied-eval",
  "no-meaningless-void-operator",
  "no-misused-promises",
  "no-misused-spread",
  "no-mixed-enums",
  "no-redundant-type-constituents",
  "no-unnecessary-boolean-literal-compare",
  "no-unnecessary-template-expression",
  "no-unnecessary-type-arguments",
  "no-unnecessary-type-assertion",
  "no-unnecessary-type-conversion",
  "no-unnecessary-qualifier",
  "no-unnecessary-type-parameters",
  "no-unsafe-argument",
  "no-unsafe-assignment",
  "no-unsafe-call",
  "no-unsafe-class-instance-assignment",
  "no-unsafe-enum-assignment",
  "no-unsafe-enum-comparison",
  "no-unsafe-member-access",
  "no-unsafe-return",
  "no-unsafe-type-assertion",
  "no-unsafe-unary-minus",
  "no-useless-default-assignment",
  "non-nullable-type-assertion-style",
  "only-throw-error",
  "prefer-find",
  "prefer-includes",
  "prefer-nullish-coalescing",
  "prefer-promise-reject-errors",
  "prefer-readonly",
  "prefer-reduce-type-parameter",
  "prefer-regexp-exec",
  "prefer-return-this-type",
  "prefer-string-starts-ends-with",
  "promise-function-async",
  "related-getter-setter-pairs",
  "require-array-sort-compare",
  "restrict-plus-operands",
  "restrict-template-expressions",
  "return-await",
  "strict-boolean-expressions",
  "strict-void-return",
  "switch-exhaustiveness-check",
  "unbound-method",
  "use-unknown-in-catch-callback-variable",
];

export default defineConfig({
  extends: [core],
  options: { typeAware: true },
  ignorePatterns: [...core.ignorePatterns, "coverage/", "types/", "test/fixtures/", "mods/*/gpui-kit.d.ts"],
  env: { browser: false, node: true },
  rules: {
    // In JavaScript with JSDoc these fire on every JSON.parse and on every Herdr call whose result the
    // declarations leave open. Decision of 2026-11-23 in AGENTS.md.
    "typescript/no-unsafe-argument": "off",
    "typescript/no-unsafe-assignment": "off",
    "typescript/no-unsafe-call": "off",
    "typescript/no-unsafe-member-access": "off",
    "typescript/no-unsafe-return": "off",
  },
  overrides: [
    {
      // The mod runs in Herdr, not in Node: its host provides localStorage and no Node globals.
      files: ["mods/cc-accounts/main.js", "mods/cc-accounts/model.js"],
      env: { node: false },
      globals: { localStorage: "readonly" },
    },
    {
      files: ["mods/cc-accounts/main.js"],
      rules: {
        // Herdr's cx.timer.every(ms, callback) is a timer, not Array#every, so there is no thisArg to drop.
        "unicorn/no-array-method-this-argument": "off",
        // Methods of the view that read no `this`: the view calls them on itself, and the tests, which stand in
        // for Herdr, call them on the instance.
        "class-methods-use-this": [
          "error",
          { exceptMethods: ["focus", "demo", "togglePanel", "openPopup", "loadOpen"] },
        ],
      },
    },
    {
      // avatarSlot is an FNV-1a hash: it needs XOR and an unsigned shift, and a different hash would change the
      // color of every existing account.
      files: ["mods/cc-accounts/model.js"],
      rules: { "no-bitwise": ["error", { allow: ["^=", ">>>"] }] },
    },
    {
      // The tests are in no tsconfig (they stand in for Herdr with partial objects), so every value they hold
      // reads as an error type. Decision of 2026-11-23 in AGENTS.md.
      files: ["test/**"],
      rules: {
        ...Object.fromEntries(TYPE_AWARE.map((rule) => [`typescript/${rule}`, "off"])),
        // The Popcode web standard turns it off in tests (decision of 2026-12-01): a test polls a spawned
        // process or runs its steps in order on purpose.
        "no-await-in-loop": "off",
      },
    },
  ],
});
