// The comped-plan SQL of lib/billing/entitlements.ts, for tests that load the real rate-limit.ts
// with a stub in place of entitlements.ts. Read from the source, so a stub never holds a copy.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../../src/lib/billing/entitlements.ts');
const NAMES = ['COMPED_UNTIL_SQL', 'COUNT_OVER_SQL', 'COUNT_END_SQL'];

/** `export const X = \`...\`;` for each of NAMES, exactly as entitlements.ts has them. */
export function compedSqlExports() {
  const src = readFileSync(SRC, 'utf8');
  return NAMES.map((n) => {
    const m = src.match(new RegExp(`export const ${n} =\\s*\`[^\`]*\`;`));
    if (!m) throw new Error(`${n} not found in entitlements.ts`);
    return m[0];
  }).join('\n');
}
