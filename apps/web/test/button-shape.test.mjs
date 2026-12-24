// One shape for every button with words: --radius-md, as design-tokens.css says ("cards, buttons, inputs").
// Round stays for what the brand rule names: the section chips (A16), other chips and switches, and buttons
// that are only an icon (Play, restart, back, the menu).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
/** Every border-radius in the rules that style `cls`, in all media queries. */
const radii = (css, cls) =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, sel]) => sel.split(',').some((x) => new RegExp(`\\.${cls}(?![\\w-])(:not\\([^)]*\\)|\\[[^\\]]*\\])*\\s*$`).test(x.trim())))
    .flatMap(([, , body]) => [...body.matchAll(/border-radius:\s*([^;]+);/g)].map((m) => m[1]));

const BUTTONS = {
  'components/ui/PageKit.module.css': ['primary', 'secondary', 'danger'],
  'components/play/Transport.module.css': ['tool', 'again'],
  'components/play/Player.module.css': ['signUpAction', 'undoButton', 'retry', 'asideButton', 'sheetClose', 'mixButton'],
  'components/play/EndCard.module.css': ['pill', 'quiet'],
  'components/play/DemoEnd.module.css': ['primary', 'second'],
  'components/play/StartCard.module.css': ['part', 'quiet'],
  'components/play/MixSheet.module.css': ['close', 'reset'],
  'components/play/PracticeSheets.module.css': ['choice'],
  'components/play/NamePart.module.css': ['choice', 'button'],
  'components/play/RenameParts.module.css': ['cancel', 'save'],
  'components/play/ChordShapeSheet.module.css': ['follow', 'play'],
  'components/setlists/SetLists.module.css': ['secondary', 'nextBtn'],
  'components/set-share/SetShare.module.css': ['primary', 'partBtn', 'partLater', 'catchUpAdd'],
  'styles/landing.css': ['btn'],
  'styles/stem-color.css': ['jp-primary'],
};

test('every button with words takes the button radius, wherever it stands', () => {
  for (const [file, classes] of Object.entries(BUTTONS)) {
    const css = read(file);
    for (const cls of classes) {
      const found = radii(css, cls);
      assert.ok(found.length > 0, `${file} .${cls}: no radius`);
      for (const r of found) assert.match(r, /^var\(--radius-md(, 4px)?\)$/, `${file} .${cls}`);
    }
  }
  assert.match(read('components/library/LibraryList.tsx'), /const secondary[^}]*borderRadius: 'var\(--radius-md\)'/);
  assert.match(readFileSync(new URL('../src/styles/design-tokens.css', import.meta.url), 'utf8'), /--radius-md:\s+4px;\s+\/\* cards, buttons, inputs \*\//);
});
