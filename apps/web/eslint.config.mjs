// ESLint 9 flat config (Next 16 removed `next lint` and the legacy .eslintrc format).
import nextCoreWebVitals from 'eslint-config-next/core-web-vitals';
import nextTypescript from 'eslint-config-next/typescript';

const eslintConfig = [
  ...nextCoreWebVitals,
  ...nextTypescript,
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      // New in eslint-config-next 16 (React Compiler hook rules + app-dir link rule). They flag
      // pre-existing code; kept as warnings so the security upgrade doesn't change runtime code.
      // Follow-up: fix and promote back to errors.
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/immutability': 'warn',
      'react-hooks/refs': 'warn',
      '@next/next/no-html-link-for-pages': 'warn',
    },
  },
  // CommonJS config file (withSentryConfig wrapper) legitimately uses require().
  { files: ['next.config.js'], rules: { '@typescript-eslint/no-require-imports': 'off' } },
  { ignores: ['node_modules/**', '.next/**', 'next-env.d.ts', 'src/components/SubmitForm.tsx'] },
];

export default eslintConfig;
