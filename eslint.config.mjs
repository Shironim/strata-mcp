import js from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";
import importX from "eslint-plugin-import-x";
import unusedImports from "eslint-plugin-unused-imports";

const isFast = process.env.ESLINT_FAST === "1";

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "build/**",
      "coverage/**",
      ".agents/**",
      ".septum/**",
      ".strata/**",
      ".verity/**",
      "docs/**",
      "tests/**",
      "eslint.config.mjs",
      "scripts/postinstall.mjs",
    ],
  },
  js.configs.recommended,
  ...(isFast
    ? tseslint.configs.recommended
    : tseslint.configs.strictTypeChecked),
  {
    languageOptions: isFast
      ? {}
      : {
          parserOptions: {
            projectService: true,
            tsconfigRootDir: import.meta.dirname,
          },
        },
    plugins: { "import-x": importX, "unused-imports": unusedImports },
    settings: {
      "import-x/resolver": { typescript: { alwaysTryTypes: true }, node: true },
    },
    rules: {
      // Layer 1: Zero unused imports/vars
      "@typescript-eslint/no-unused-vars": "off",
      "unused-imports/no-unused-imports": "error",
      "unused-imports/no-unused-vars": [
        "error",
        {
          vars: "all",
          varsIgnorePattern: "^_",
          args: "after-used",
          argsIgnorePattern: "^_",
        },
      ],
      // Layer 2: Import hygiene, cycle prevention & strict layer boundaries
      ...(isFast ? {} : { "import-x/no-cycle": "error" }),
      "import-x/no-duplicates": "error",
      "import-x/no-restricted-paths": [
        "error",
        {
          zones: [
            {
              target: "./src/contracts",
              from: ["./src/engine", "./src/plugins", "./src/tools", "./src/daemon", "./src/cli", "./src/ui"],
              message: "Layer violation: src/contracts must not depend on higher layers.",
            },
            {
              target: "./src/utils",
              from: ["./src/engine", "./src/plugins", "./src/tools", "./src/daemon", "./src/cli", "./src/ui"],
              message: "Layer violation: src/utils must not depend on higher layers.",
            },
            {
              target: "./src/engine",
              from: ["./src/tools", "./src/daemon", "./src/cli", "./src/ui"],
              message: "Layer violation: src/engine must not depend on tools/daemon/cli/ui.",
            },
            {
              target: "./src/plugins",
              from: ["./src/tools", "./src/daemon", "./src/cli", "./src/ui"],
              message: "Layer violation: src/plugins must not depend on tools/daemon/cli/ui.",
            },
          ],
        },
      ],
      // Layer 3: Async traps & complexity caps
      ...(isFast
        ? {}
        : {
            "@typescript-eslint/no-floating-promises": "error",
            "@typescript-eslint/no-misused-promises": "error",
          }),
      "@typescript-eslint/no-explicit-any": "error",
      eqeqeq: ["error", "always"],
      "max-depth": ["error", 4],
      complexity: ["error", 12],
      // Layer 5: Debug hygiene
      "no-console": ["error", { allow: ["warn", "error"] }],
      "no-debugger": "error",
      // Layer 6: Anti-AI-slop & human readability
      "max-lines": [
        "error",
        { max: 1000, skipBlankLines: true, skipComments: true },
      ],
      "max-lines-per-function": [
        "error",
        { max: 100, skipBlankLines: true, skipComments: true },
      ],
      "max-params": ["error", 4],
      "@typescript-eslint/ban-ts-comment": [
        "error",
        {
          "ts-ignore": true,
          "ts-nocheck": true,
          "ts-expect-error": "allow-with-description",
          minimumDescriptionLength: 10,
        },
      ],
      "no-empty": ["error", { allowEmptyCatch: false }],
      "no-nested-ternary": "error",
      "no-else-return": "error",
      curly: ["error", "all"],
      "no-restricted-properties": [
        "error",
        {
          object: "describe",
          property: "only",
          message: "Do not commit .only tests.",
        },
        {
          object: "it",
          property: "only",
          message: "Do not commit .only tests.",
        },
        {
          object: "test",
          property: "only",
          message: "Do not commit .only tests.",
        },
      ],
    },
  },
  // Legacy quarantine (per day-one-gates): keeps bug-class, async, cycle, and unused-import
  // gates at "error" across all files while quarantining pre-existing style/complexity debt.
  {
    files: ["src/**/*.ts", "scripts/**/*.ts"],
    rules: {
      complexity: "off",
      "max-depth": "off",
      "max-lines": "off",
      "max-lines-per-function": "off",
      "max-params": "off",
      "no-nested-ternary": "off",
      "no-else-return": "off",
      "no-console": "off",
      "no-useless-escape": "off",
      "no-useless-assignment": "off",
      "preserve-caught-error": "off",
      "prefer-const": ["error", { ignoreReadBeforeAssign: true }],
      "unused-imports/no-unused-vars": "off",
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-unnecessary-condition": "off",
      "@typescript-eslint/restrict-template-expressions": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-enum-comparison": "off",
      "@typescript-eslint/no-misused-spread": "off",
      "@typescript-eslint/no-unused-expressions": "off",
      "@typescript-eslint/no-redundant-type-constituents": "off",
      "@typescript-eslint/no-base-to-string": "off",
      "@typescript-eslint/no-confusing-void-expression": "off",
      "@typescript-eslint/no-deprecated": "off",
      "@typescript-eslint/no-dynamic-delete": "off",
      "@typescript-eslint/no-unnecessary-type-assertion": "off",
      "@typescript-eslint/no-unnecessary-type-parameters": "off",
      "@typescript-eslint/no-unnecessary-type-conversion": "off",
      "@typescript-eslint/prefer-nullish-coalescing": "off",
      "@typescript-eslint/require-await": "off",
      "@typescript-eslint/restrict-plus-operands": "off",
      "@typescript-eslint/unbound-method": "off",
      "@typescript-eslint/use-unknown-in-catch-callback-variable": "off",
      "@typescript-eslint/no-invalid-void-type": "off",
      "@typescript-eslint/no-require-imports": "off",
      "@typescript-eslint/no-extraneous-class": "off",
      "@typescript-eslint/prefer-promise-reject-errors": "off",
    },
  },
  {
    files: ["scripts/**/*.ts"],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    files: ["**/*.{js,mjs,cjs}"],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: {
      globals: {
        process: "readonly",
        console: "readonly",
        Buffer: "readonly",
        __dirname: "readonly",
        __filename: "readonly",
      },
    },
    rules: {
      "no-useless-assignment": "off",
    },
  },
  prettier,
);
