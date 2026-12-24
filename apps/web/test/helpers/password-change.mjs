// The "recent sign-in" check for tests that load DELETE /api/users/me through a data-URL
// transpile. The REAL rule (lib/auth/password-change.ts and password-change-gate.ts) runs; only the
// verified claims come from the test's own `@/lib/auth/supabase` stub, which must export
// getVerifiedAuthClaims().
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const AUTH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'lib', 'auth');
const toJs = (name) =>
  ts.transpileModule(readFileSync(join(AUTH, name), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

const GATE_URL = dataUrl(toJs('password-change-gate.ts'));

/** Points the route's two password-change imports at the real modules, claims from `authUrl`. */
export function wirePasswordChange(js, authUrl) {
  const change = dataUrl(
    toJs('password-change.ts')
      .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${authUrl}'`)
      .replace(/from ['"]@\/lib\/auth\/password-change-gate['"]/g, `from '${GATE_URL}'`),
  );
  return js
    .replace(/from ['"]@\/lib\/auth\/password-change['"]/g, `from '${change}'`)
    .replace(/from ['"]@\/lib\/auth\/password-change-gate['"]/g, `from '${GATE_URL}'`);
}

/** A verified `amr` claim for one sign-in, `minutes` ago. */
export const signedInAgo = (minutes, method = 'password') => [
  { method, timestamp: Math.floor(Date.now() / 1000) - minutes * 60 },
];
