import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['data/**', 'node_modules/**'] },
  js.configs.recommended,
  {
    files: ['**/*.{js,mjs}'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals.node } },
    rules: { 'no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrors: 'none', ignoreRestSiblings: true }] },
  },
  { files: ['server/public/**/*.js'], languageOptions: { globals: { ...globals.browser } } },
];
