// The practice events and every value they may carry (KPI board, north star: weekly
// practising users). ONE list, read by both sides:
//   • the page (lib/practice-queue.ts) drops anything off it before it is queued, and
//   • POST /api/events refuses a batch with anything off it (400), so a caller that skips
//     the page code still cannot store an id, a URL, a song or a file name.
// The database repeats the names (CHECK: migration 046, widened by 054) and the prop length (≤ 16).
//
// Each event carries at most ONE prop, a short word from a fixed set, or none (null).
// Pure and import-free: the route tests load it as-is (data-URL transpile).

export const PRACTICE_EVENT_PROPS = {
  /** Audio really started playing (not a tap that was refused). demo song or not. */
  play_start: ['yes', 'no'],
  /** One completed minute of audio actually played (engine clock). demo song or not. */
  play_minutes: ['yes', 'no'],
  /**
   * How far into a song someone played: one event per step, once per opened song. The step is the
   * seconds of audio actually played (engine clock), after "demo" for a demo song or "own" for any other.
   */
  play_reach: ['demo1', 'demo10', 'demo20', 'demo30', 'demo45', 'demo60', 'own1', 'own10', 'own20', 'own30', 'own45', 'own60'],
  /** A loop was set and left on. No prop. */
  loop_set: null,
  /** The speed settled at one of the three offered rates, in percent. */
  speed_change: ['100', '90', '75'],
  /** A part was muted and left muted: one of the six fixed stem names. */
  part_mute: ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'],
  /** Chords were shown for a song: the chord view in use. */
  chords_view: ['simple', 'detailed'],
  /** A song was added to a set list. No prop. */
  set_list_add: null,
} as const;

export type PracticeEventName = keyof typeof PRACTICE_EVENT_PROPS;
type PropOf<K extends PracticeEventName> = (typeof PRACTICE_EVENT_PROPS)[K] extends readonly (infer V)[] ? V : null;
/** One event as it travels and is stored: a name and its single prop (or null). */
export type PracticeEvent = { [K in PracticeEventName]: { name: K; prop: PropOf<K> } }[PracticeEventName];

export const PRACTICE_EVENT_NAMES = Object.keys(PRACTICE_EVENT_PROPS) as PracticeEventName[];

/** The most events one POST /api/events may carry (the page flushes in batches of this size). */
export const MAX_EVENTS_PER_BATCH = 20;
/** POST /api/events body cap: 20 events of the longest name and prop are under 1 KB; 4 KB is generous and bounded. */
export const MAX_BODY_CHARS = 4096;
/** The longest prop the database accepts (CHECK in migration 046). Every listed value is shorter. */
export const MAX_PROP_LEN = 16;

/** True when `name` is a practice event and `prop` is one of its listed values (null for none). */
export function isAllowedEvent(name: unknown, prop: unknown): boolean {
  if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(PRACTICE_EVENT_PROPS, name)) return false;
  const allowed = PRACTICE_EVENT_PROPS[name as PracticeEventName] as readonly string[] | null;
  if (allowed === null) return prop === null;
  return typeof prop === 'string' && allowed.includes(prop);
}

/**
 * The route's body check. `body` must be exactly `{ events: [...] }` with 1 to
 * MAX_EVENTS_PER_BATCH events, each exactly `{ name, prop }` on the list above. Returns fresh
 * event objects, or null when anything is off (the whole batch is refused).
 */
export function parseEventBatch(body: unknown): PracticeEvent[] | null {
  if (!isPlainRecord(body) || !hasExactKeys(body, ['events'])) return null;
  const events = body.events;
  if (!Array.isArray(events) || events.length < 1 || events.length > MAX_EVENTS_PER_BATCH) return null;
  const out: PracticeEvent[] = [];
  for (const e of events) {
    if (!isPlainRecord(e) || !hasExactKeys(e, ['name', 'prop'])) return null;
    const { name, prop } = e;
    if (!isAllowedEvent(name, prop)) return null;
    if (typeof prop === 'string' && prop.length > MAX_PROP_LEN) return null;
    out.push({ name, prop } as PracticeEvent);
  }
  return out;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasExactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
}
