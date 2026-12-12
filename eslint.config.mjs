import js from "@eslint/js";
import ts from "typescript-eslint";

export default [
  { ignores: ["**/.next/**", "**/next-env.d.ts", "target/**"] },
  js.configs.recommended,
  ...ts.configs.recommended,
];
