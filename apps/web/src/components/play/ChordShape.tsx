import { type Fretted, type ParsedChord, type Shape, firstFret, pianoKeys, shapeWords, spokenNote } from '@/lib/play/chord-shapes';

const ROWS = 5;
const GAP = 22;
const ROW = 26;
const LEFT = 34;
const TOP = 26;
const LINE = 'var(--border-control)';
const INK = 'var(--text-primary)';
const DIM = 'var(--text-muted)';

export interface FretDiagramProps {
  readonly shape: Shape;
  readonly instrument: Fretted;
  /** The chord in words, for the text alternative. */
  readonly spoken: string;
  readonly className?: string;
}

/** A guitar or ukulele chord box: x not played, o open, the nut or "5fr", dots and barres. */
export function FretDiagram({ shape, instrument, spoken, className }: FretDiagramProps) {
  const { frets, barres } = shape;
  const low = firstFret(frets, ROWS);
  const x = (i: number) => LEFT + i * GAP;
  const y = (fret: number) => TOP + (fret - low + 0.5) * ROW;
  const right = x(frets.length - 1);
  const bottom = TOP + ROWS * ROW;
  const inBarre = (i: number, f: number) => barres.some((b) => b.fret === f && i >= b.from && i <= b.to);
  return (
    <svg
      className={className}
      viewBox={`0 0 ${right + LEFT} ${bottom + 4}`}
      role="img"
      aria-label={`${spoken}: ${shapeWords(shape, instrument)}`}
      data-testid="shape-diagram"
      data-frets={frets.map((f) => f ?? 'x').join(' ')}
    >
      {Array.from({ length: ROWS + 1 }, (_, r) => (
        <line key={r} x1={x(0)} x2={right} y1={TOP + r * ROW} y2={TOP + r * ROW} stroke={LINE} strokeWidth="1" />
      ))}
      {frets.map((_, i) => (
        <line key={i} x1={x(i)} x2={x(i)} y1={TOP} y2={bottom} stroke={LINE} strokeWidth="1.5" />
      ))}
      {low === 1 ? (
        <rect x={x(0) - 1} y={TOP - 4} width={right - x(0) + 2} height="5" fill={INK} data-testid="shape-nut" />
      ) : (
        <text x={x(0) - 13} y={y(low) + 5} textAnchor="end" fontSize="13" fontWeight="600" fill={INK} data-testid="shape-fret">
          {`${low}fr`}
        </text>
      )}
      {barres.map((b) => (
        <rect key={b.fret} x={x(b.from) - 8} y={y(b.fret) - 8} width={x(b.to) - x(b.from) + 16} height="16" rx="8" fill={INK} data-testid="shape-barre" />
      ))}
      {frets.map((f, i) =>
        f === null ? (
          <path key={i} d={`M${x(i) - 4} 7l8 8m0-8l-8 8`} stroke={DIM} strokeWidth="1.8" />
        ) : f === 0 ? (
          <circle key={i} cx={x(i)} cy="11" r="4.5" fill="none" stroke={INK} strokeWidth="1.8" />
        ) : inBarre(i, f) ? null : (
          <circle key={i} cx={x(i)} cy={y(f)} r="8" fill={INK} />
        ),
      )}
    </svg>
  );
}

const WHITE = [0, 2, 4, 5, 7, 9, 11];
const KEY_W = 20;
const KEY_H = 96;

/** Two octaves from C. The chord's keys carry a dot and their note name. */
export function PianoDiagram({ chord, spoken, className }: { readonly chord: ParsedChord; readonly spoken: string; readonly className?: string }) {
  const keys = pianoKeys(chord);
  const on = new Map(keys.map((k) => [k.key, k]));
  const whiteX = (k: number) => (Math.floor(k / 12) * 7 + WHITE.indexOf(k % 12)) * KEY_W;
  const all = Array.from({ length: 24 }, (_, k) => k);
  const isWhite = (k: number) => WHITE.includes(k % 12);
  return (
    <svg
      className={className}
      viewBox={`-1 -1 ${14 * KEY_W + 2} ${KEY_H + 2}`}
      role="img"
      aria-label={`${spoken}: piano notes from low to high: ${keys.map((k) => spokenNote(k.name)).join(', ')}`}
      data-testid="shape-piano"
      data-keys={keys.map((k) => k.key).join(' ')}
    >
      {all.filter(isWhite).map((k) => {
        const n = on.get(k);
        const cx = whiteX(k) + KEY_W / 2;
        return (
          <g key={k}>
            <rect x={whiteX(k)} y="0" width={KEY_W} height={KEY_H} rx="2" fill={n ? 'var(--text-primary)' : 'var(--text-muted)'} stroke="var(--bg-page)" strokeWidth="1.5" />
            {n ? (
              <>
                <text x={cx} y={KEY_H - 21} textAnchor="middle" fontSize="11" fontWeight="700" fill="var(--text-inverse)">
                  {n.name}
                </text>
                <circle cx={cx} cy={KEY_H - 10} r="5" fill="var(--text-inverse)" />
              </>
            ) : null}
          </g>
        );
      })}
      {all.filter((k) => !isWhite(k)).map((k) => {
        const n = on.get(k);
        const cx = whiteX(k - 1) + KEY_W;
        // A black key of the chord turns white with a dark edge: the lit keys are the light ones, black or white.
        return (
          <g key={k}>
            <rect x={cx - 7.5} y="0" width="15" height="58" rx="2" fill={n ? 'var(--text-primary)' : 'var(--bg-page)'} stroke="var(--bg-page)" strokeWidth="2" />
            {n ? (
              <>
                <text x={cx} y="36" textAnchor="middle" fontSize="9.5" fontWeight="700" fill="var(--text-inverse)">
                  {n.name}
                </text>
                <circle cx={cx} cy="47" r="4.5" fill="var(--text-inverse)" />
              </>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}
