// One tap floor for every chord surface (QA-73): MIN_TAP_PX, and no second number beside it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { MIN_TAP_PX } from '../tapTarget.ts';

test('QA-73: MIN_TAP_PX is 24, the brand floor', () => {
  assert.equal(MIN_TAP_PX, 24);
});

test('QA-73: one tap floor. No other source file defines a tap-size constant', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = join(here, '../..');
  const files = [];
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) {
        if (n !== '__tests__' && n !== 'node_modules') walk(p);
      } else if (/\.(ts|tsx)$/.test(n)) files.push(p);
    }
  };
  walk(src);
  assert.ok(files.length > 50, `only ${files.length} source files scanned`);
  const offenders = [];
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    // Any casing: MIN_TAP_PX, minTapPx, tapMin, chipTapFloor ... with a number.
    for (const m of text.matchAll(/\b(?:const|let|var)\s+(\w*tap\w*)\s*(?::[^=]+)?=\s*(\d[\d.]*)/gi)) {
      if (!f.endsWith(join('components', 'tapTarget.ts'))) offenders.push(`${relative(src, f)}: ${m[1]} = ${m[2]}`);
    }
  }
  assert.deepEqual(offenders, [], 'define the tap floor once, in src/components/tapTarget.ts');
});
