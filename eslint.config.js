import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      // Express needs unused parameters to recognise error handlers.
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      // Database rows are untyped at the driver boundary; inputs are validated with zod.
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
);
