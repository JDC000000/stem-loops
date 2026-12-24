// A small, static picture of what a loop pack is: one-bar WAVs, one row per part.
//
// 29C loops redesign (inventory ST-7, ST-8): the empty state, the signed-out page and the
// desktop "nothing picked yet" pane all showed text only, so a new visitor never saw the
// product. This shows three example rows (part, section, a waveform in the stem hue) under an
// "Example" tag, with a one-line caption. Round 2 (reviews minor 6 / M7c): a picture, not a
// player: no play circles and no WAV tags, which looked pressable and did nothing. Decorative
// rows are aria-hidden; the tag and caption carry the meaning.
//
// Server-safe: no hooks, no client JS, so LoopsIntro (a server component) can render it.

const ROWS: ReadonlyArray<{ stem: string; part: string; section: string; seed: number }> = [
  { stem: 'drums', part: 'Drums', section: 'Chorus', seed: 3 },
  { stem: 'bass', part: 'Bass', section: 'Verse 1', seed: 7 },
  { stem: 'keys', part: 'Keys', section: 'Intro', seed: 11 },
];

/** A fixed, deterministic bar shape per row (no randomness: the page renders the same each time). */
function bars(seed: number): number[] {
  const out: number[] = [];
  let x = seed * 9301 + 49297;
  for (let i = 0; i < 36; i++) {
    x = (x * 9301 + 49297) % 233280;
    out.push(0.25 + 0.7 * Math.abs(Math.sin(i / (2 + (seed % 3)))) * (0.45 + 0.55 * (x / 233280)));
  }
  return out;
}

export default function LoopPackPreview({ caption = 'What you get: one-bar 24-bit WAVs for each part, ready for your DAW.' }: { caption?: string }) {
  return (
    <figure className="lp-preview" data-testid="lp-preview">
      <span className="lp-preview-tag">Example</span>
      <div className="lp-preview-rows" aria-hidden="true">
        {ROWS.map((r) => (
          <div key={r.stem} className="lp-preview-row" data-stem={r.stem}>
            <span className="lp-preview-text">
              <span className="lp-preview-part">{r.part}</span>
              <span className="lp-preview-section">{r.section}</span>
            </span>
            <svg className="lp-preview-wave" viewBox="0 0 144 24" preserveAspectRatio="none" focusable="false">
              {bars(r.seed).map((h, i) => (
                <rect key={i} x={i * 4} y={12 - h * 11} width="2.4" height={h * 22} rx="1" />
              ))}
            </svg>
          </div>
        ))}
      </div>
      <figcaption className="lp-preview-cap">{caption}</figcaption>
    </figure>
  );
}
