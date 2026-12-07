// /admin/kpi — no client bundle can carry the admin allowlist, the database or the service key.
//
// Same approach as the existing bundle gates (play-opus-fallback.test.mjs "the decoder is never
// imported statically", job-page-gate.test.mjs "the gate lives in the Server Component"): walk
// the real import graph of src/ from every 'use client' module (a client bundle's roots) and
// assert no server-only module or server secret is reachable from any of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withoutComments } from './helpers/code-only.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(WEB, 'src');

/** Server-only files: never reachable from a client module. */
const SERVER_ONLY = ['lib/admin/allowlist.ts', 'lib/admin/gate.ts', 'lib/admin/kpi.ts', 'lib/db.ts', 'app/admin/kpi/page.tsx'];
/**
 * Server env names this page relies on, never read by client-reachable code. (Next inlines only
 * NEXT_PUBLIC_* and next.config `env` into a browser bundle, so a server name read in client
 * code is `undefined` there rather than a leak; lib/auth/supabase.ts's server-only
 * deleteAuthUser reads the service key and is reachable from two client forms for that reason,
 * which is pre-existing and out of scope. The admin names are held to the stricter rule.)
 */
const SECRET_ENV = /process\.env(?:\.|\[['"])(ADMIN_EMAILS|DATABASE_URL(?:_POOLED)?)\b/;

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(t|j)sx?$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);
  }
  return out;
}

function resolveSpec(spec, from) {
  let base;
  if (spec.startsWith('@/')) base = join(SRC, spec.slice(2));
  else if (spec.startsWith('.')) base = resolve(dirname(from), spec);
  else return null;
  for (const c of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

/** Static and dynamic imports (type-only imports are erased and never bundled). */
function importsOf(file) {
  const src = readFileSync(file, 'utf8');
  const specs = [];
  for (const m of src.matchAll(/^\s*import\s+(?!type\s)(?:[^'"]*?\sfrom\s*)?['"]([^'"]+)['"]/gm)) specs.push(m[1]);
  for (const m of src.matchAll(/^\s*export\s+(?!type\s)[^'"]*?\sfrom\s*['"]([^'"]+)['"]/gm)) specs.push(m[1]);
  for (const m of src.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(m[1]);
  // A template-literal dynamic import without interpolation is the same import (R1 fable B5).
  for (const m of src.matchAll(/import\(\s*`([^`$]+)`\s*\)/g)) specs.push(m[1]);
  return specs.map((s) => resolveSpec(s, file)).filter(Boolean);
}

/** A 'use client' directive: the first statement of the file, comments aside. */
const isClient = (f) => /^['"]use client['"]/.test(withoutComments(readFileSync(f, 'utf8')).trimStart());

const ALL = walk(SRC);
const CLIENT_ROOTS = ALL.filter(isClient);

test('the walk sees the client roots (guards against a vacuous pass)', () => {
  assert.ok(CLIENT_ROOTS.length > 10, `only ${CLIENT_ROOTS.length} 'use client' modules found`);
  assert.ok(CLIENT_ROOTS.some((f) => f.endsWith('JobView.tsx')), 'JobView is a known client module');
});

test('no client module reaches the admin modules, the DB module or a server secret', () => {
  const offenders = [];
  for (const root of CLIENT_ROOTS) {
    const seen = new Set();
    const stack = [[root, [relative(SRC, root)]]];
    while (stack.length) {
      const [f, path] = stack.pop();
      if (seen.has(f)) continue;
      seen.add(f);
      const rel = relative(SRC, f);
      if (SERVER_ONLY.includes(rel)) offenders.push(`${path.join(' -> ')} (server-only module)`);
      if (SECRET_ENV.test(withoutComments(readFileSync(f, 'utf8')))) offenders.push(`${path.join(' -> ')} (reads a server secret)`);
      for (const n of importsOf(f)) stack.push([n, [...path, relative(SRC, n)]]);
    }
  }
  assert.deepEqual(offenders, []);
});

test('the admin page and its modules are Server Components (no "use client")', () => {
  for (const rel of [...SERVER_ONLY, 'app/admin/kpi/KpiView.tsx']) {
    assert.ok(!isClient(join(SRC, rel)), `${rel} became a client module`);
  }
});

test('the allowlist is never public: no NEXT_PUBLIC_ admin variable, not in next.config env', () => {
  for (const f of ALL) assert.doesNotMatch(readFileSync(f, 'utf8'), /NEXT_PUBLIC_ADMIN/, relative(SRC, f));
  assert.doesNotMatch(readFileSync(join(WEB, 'next.config.js'), 'utf8'), /ADMIN_EMAILS/);
});

test('no email address is hard-coded in the admin modules', () => {
  for (const rel of [...SERVER_ONLY, 'app/admin/kpi/KpiView.tsx']) {
    assert.doesNotMatch(withoutComments(readFileSync(join(SRC, rel), 'utf8')), /[\w.+-]+@[\w-]+\.[\w.]+/, rel);
  }
});
