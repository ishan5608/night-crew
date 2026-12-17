import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/", "coverage/", "runs/", "state/", "node_modules/"] },
  ...tseslint.configs.recommended,
);
