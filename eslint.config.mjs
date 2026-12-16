import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/**
 * Shared ESLint flat configuration for WebbiOS Core TypeScript packages
 * (`apps/api`, `packages/sdk`, `packages/cli`, `packages/db`, `packages/ui`).
 *
 * `apps/dashboard` maintains its own React-specific `eslint.config.js`.
 */
export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/.wrangler/**',
      '**/migrations/**',
      'apps/dashboard/**',
      'apps/storefront-engine/**',
      'packages/storefront-ui/**',
      'docs/**',
      'scripts/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-empty-object-type': 'warn',
      '@typescript-eslint/ban-ts-comment': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-useless-escape': 'warn',
      'no-control-regex': 'warn',
      'no-useless-assignment': 'warn',
      'preserve-caught-error': 'warn',
      'prefer-const': 'warn',
    },
  },
);
