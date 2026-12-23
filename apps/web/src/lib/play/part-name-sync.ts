/**
 * Where a song's part names are kept, and how they reach the account (one-tap fix, migration 053).
 *
 *   - Demo songs, signed-out visitors, anonymous songs: this device only. GET /api/jobs/:id says
 *     so by sending no `part_fixes` list.
 *   - A song the signed-in user owns: the account. Every change is written to a small queue on
 *     the device FIRST and removed from it when the server has it, so a name given offline, or one
 *     whose save failed, is kept and sent the next time the song is opened (or the next change).
 *
 * Opening an owned song also moves names saved on this device before accounts held them. Those
 * have no date, so an account name for the same part wins. A queued change does have one: it
 * loses only to an account name saved after it (on another device).
 *
 * Pure apart from the storage and the sender it is given. Relative imports WITH the .ts
 * extension: node:test loads this file directly.
 */
import {
  type NameStorage,
  type PartNameEdit,
  type PartNameMap,
  PART_NAMES_PENDING_KEY_PREFIX,
  defaultStorage,
  editPartNames,
  isPartStartMs,
  matchStarts,
  readPartNames,
  sanitizePartName,
  writePartNames,
} from './part-names.ts';

/** One row of GET /api/jobs/:id `part_fixes`. */
export interface AccountPartName {
  readonly start_ms: number;
  readonly name: string;
  /** Epoch milliseconds. */
  readonly updated: number;
}

/** A change the account does not have yet. */
interface QueuedName extends Omit<PartNameEdit, 'slot'> {
  /** When it was made (Date.now()); 0 for a name from before accounts held them. */
  readonly at: number;
}
type Queue = Record<string, QueuedName>;

/** A queued change this close to the account's date counts as the newer one: clocks differ a little. */
export const CLOCK_SLACK_MS = 5000;

/** `ok`: saved. `skip`: this one was refused, others may work. `stop`: nothing will work now. */
export type SendResult = 'ok' | 'skip' | 'stop';
export type SendPartName = (jobId: string, slot: string, change: Omit<PartNameEdit, 'slot'>) => Promise<SendResult>;

/** The account's names from the job payload, or null: names stay on this device. */
export function parseAccountNames(raw: unknown): AccountPartName[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.flatMap((r) => {
    const { start_ms, name, updated_at } = (r ?? {}) as Record<string, unknown>;
    const clean = sanitizePartName(name);
    if (!isPartStartMs(start_ms) || !clean) return [];
    return [{ start_ms, name: clean, updated: Date.parse(String(updated_at)) || 0 }];
  });
}

const queueKey = (jobId: string): string => `${PART_NAMES_PENDING_KEY_PREFIX}${jobId}`;

function readQueue(jobId: string, storage: NameStorage | null): Queue {
  const out: Queue = {};
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(queueKey(jobId)) ?? '{}');
    if (!parsed || typeof parsed !== 'object') return out;
    for (const [slot, v] of Object.entries(parsed as Record<string, QueuedName | null>)) {
      if (!isPartStartMs(Number(slot)) || !v || typeof v !== 'object') continue;
      const name = v.name === null ? null : sanitizePartName(v.name);
      if (name === '') continue;
      out[slot] = { name, at: Number(v.at) || 0, label: v.label ?? null, confidence: v.confidence ?? null };
    }
  } catch {
    /* bad JSON or blocked storage: nothing is waiting */
  }
  return out;
}

function writeQueue(jobId: string, queue: Queue, storage: NameStorage | null): boolean {
  if (!storage) return false;
  try {
    if (Object.keys(queue).length === 0) storage.removeItem(queueKey(jobId));
    else storage.setItem(queueKey(jobId), JSON.stringify(queue));
    return true;
  } catch {
    return false;
  }
}

/** Change the stored queue in place, so another tab's waiting names are never written over. */
function updateQueue(jobId: string, storage: NameStorage | null, change: (stored: Queue) => void): boolean {
  const stored = readQueue(jobId, storage);
  change(stored);
  return writeQueue(jobId, stored, storage);
}

/** What an owned song shows, and what still has to be sent, from the three places a name can be. */
export function mergePartNames(
  account: readonly AccountPartName[],
  queued: Queue,
  device: PartNameMap,
): { names: PartNameMap; queue: Queue } {
  const names: Record<string, string> = {};
  for (const a of account) names[String(a.start_ms)] = a.name;
  const queue: Queue = {};

  const slots = Object.keys(queued);
  matchStarts(slots.map(Number), account.map((a) => a.start_ms)).forEach((j, i) => {
    const change = queued[slots[i]];
    const saved = j < 0 ? null : account[j];
    if (saved && saved.updated > change.at + CLOCK_SLACK_MS) return; // changed later on another device
    if (!saved && change.name === null) return; // already gone
    // The account's own key, so the change replaces that name instead of adding a second one.
    const slot = saved ? String(saved.start_ms) : slots[i];
    queue[slot] = change;
    if (change.name === null) delete names[slot];
    else names[slot] = change.name;
  });

  const taken = Array.from(new Set(account.map((a) => a.start_ms).concat(Object.keys(queue).map(Number))));
  const old = Object.keys(device).filter((k) => isPartStartMs(Number(k)));
  matchStarts(old.map(Number), taken).forEach((j, i) => {
    if (j >= 0) return;
    names[old[i]] = device[old[i]];
    queue[old[i]] = { name: device[old[i]], at: 0 };
  });
  return { names, queue };
}

/** PUT or DELETE one name. Never throws. */
export const sendPartName: SendPartName = async (jobId, slot, change) => {
  const start_ms = Number(slot);
  try {
    const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/part-fixes`, {
      method: change.name === null ? 'DELETE' : 'PUT',
      headers: { 'content-type': 'application/json' },
      // Finish even when the page is closed right after the tap.
      keepalive: true,
      body: JSON.stringify(
        change.name === null
          ? { start_ms }
          : { start_ms, name: change.name, model_label: change.label ?? null, model_confidence: change.confidence ?? null },
      ),
    });
    if (res.ok) return 'ok';
    return res.status === 400 || res.status === 409 ? 'skip' : 'stop';
  } catch {
    return 'stop';
  }
};

export interface PartNameStore {
  /** Whether names are saved to the account (else to this device only). */
  readonly onAccount: boolean;
  names(): PartNameMap;
  /** Apply changes now. False: this browser refused to keep them. */
  save(edits: readonly PartNameEdit[]): boolean;
  /** Send what is waiting. True when nothing is left; always true for a device-only song. */
  flush(): Promise<boolean>;
}

/** Open a song's names. `account` is parseAccountNames of the job payload. */
export function openPartNames(o: {
  readonly jobId: string;
  readonly account: readonly AccountPartName[] | null;
  readonly storage?: NameStorage | null;
  readonly send?: SendPartName;
  readonly now?: () => number;
}): PartNameStore {
  const { jobId, account, storage = defaultStorage(), send = sendPartName, now = Date.now } = o;
  const device = readPartNames(jobId, storage);

  if (account === null) {
    let names = device;
    return {
      onAccount: false,
      names: () => names,
      save: (edits) => {
        names = editPartNames(names, edits);
        return writePartNames(jobId, names, storage);
      },
      flush: async () => true,
    };
  }

  const merged = mergePartNames(account, readQueue(jobId, storage), device);
  let names = merged.names;
  const queue = merged.queue;
  // The old device entry goes only once its names are safe in the queue.
  if (writeQueue(jobId, queue, storage)) writePartNames(jobId, {}, storage);

  let running: Promise<boolean> | null = null;
  const drain = async (): Promise<boolean> => {
    const refused = new Set<QueuedName>();
    await null; // so `running` is set before the `finally` below can clear it
    try {
      for (;;) {
        const slot = Object.keys(queue).find((k) => !refused.has(queue[k]));
        if (slot === undefined) return refused.size === 0;
        const change = queue[slot];
        const result = await send(jobId, slot, change);
        if (result === 'stop') return false;
        if (result === 'skip') refused.add(change);
        // A newer change to the same part stays queued and is sent next.
        else if (queue[slot] === change) {
          delete queue[slot];
          updateQueue(jobId, storage, (stored) => {
            if (stored[slot]?.at === change.at) delete stored[slot];
          });
        }
      }
    } finally {
      running = null;
    }
  };

  return {
    onAccount: true,
    names: () => names,
    save: (edits) => {
      names = editPartNames(names, edits);
      const at = now();
      const changes = edits.map(({ slot, ...change }) => [slot, { ...change, at }] as const);
      for (const [slot, change] of changes) queue[slot] = change;
      return updateQueue(jobId, storage, (stored) => {
        for (const [slot, change] of changes) stored[slot] = change;
      });
    },
    flush: () => (running ??= drain()),
  };
}
