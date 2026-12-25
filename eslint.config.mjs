// Lint do nox-post. Regras recomendadas, sem exigir reescrita: o que já existia e não é trivial fica como aviso,
// e o `--max-warnings` do script `lint` trava o número de avisos (a linha de base só pode cair).
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/dist/**", "**/coverage/**", "**/node_modules/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,mjs,js}"],
    languageOptions: { globals: { ...globals.node } },
    rules: {
      // Parâmetros e variáveis com _ são intencionais (stubs de interface).
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_", ignoreRestSiblings: true }],
      "@typescript-eslint/no-explicit-any": "off", // ligar é uma limpeza à parte
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
);
