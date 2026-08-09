import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  // This config file is not part of any tsconfig project, so typed linting
  // cannot resolve it. Lint it untyped rather than widening the project graph.
  { ignores: ['**/dist/**', '**/node_modules/**', 'docs/vendor/**', 'eslint.config.js'] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      // The mock deliberately hand-rolls loose payload shapes to reproduce
      // upstream envelope quirks; template-expression strictness is noise there.
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
    },
  },
  {
    files: ['**/test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
    },
  },
);
