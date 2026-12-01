// Conventional Commits. A .cjs file loads the same in a CommonJS and in an ESM project.

/**
 * Reads the header the same way as a plain regular expression, instead of commitlint's greedy
 * header pattern. The scope, when there is one, is a single group "([a-z0-9_.-]+)" right before
 * "!?: ", with no nested parentheses. A greedy read rejected "feat(web): calls foo(): bar", whose
 * subject holds a second "): ", while a stricter reader accepts it (scope "web", the rest is the
 * subject). The scope's character class has no "(" or ")", so it cannot cross a neighbouring
 * parenthesis. Empty parentheses ("feat(): x") do not match "+" and fail; no parentheses at all
 * leave the group out and pass.
 *
 * @param {{ header?: string | null }} parsed The commit message as parsed by commitlint.
 * @returns {[boolean, string]} Whether the header passes, and the message when it does not.
 */
const scopePattern = (parsed) => [
  /^\w+(?:\((?<scope>[a-z0-9_.-]+)\))?!?: /u.test(parsed.header ?? ""),
  'the scope takes only lowercase letters, digits, "_", "." and "-" (no space, no "/"), right before ": "',
];

module.exports = {
  extends: ["@commitlint/config-conventional"],
  plugins: [
    {
      rules: {
        "scope-pattern": scopePattern,
      },
    },
  ],
  rules: {
    "type-enum": [
      2,
      "always",
      [
        // a new feature for the user
        "feat",
        // a bug fix
        "fix",
        // documentation only
        "docs",
        // formatting, no change in behavior
        "style",
        // changes the structure, not the behavior
        "refactor",
        // a performance improvement
        "perf",
        // tests
        "test",
        // build, dependencies, packaging
        "build",
        // the pipeline
        "ci",
        // upkeep that does not belong in a release note
        "chore",
        // reverts an earlier commit
        "revert",
      ],
    ],
    "scope-case": [2, "always", "lower-case"],
    "scope-pattern": [2, "always"],
    "subject-case": [2, "always", "lower-case"],
    "subject-full-stop": [2, "never", "."],
    "subject-empty": [2, "never"],
    "header-max-length": [2, "always", 72],
    "body-leading-blank": [2, "always"],
    "footer-leading-blank": [2, "always"],
  },
};
