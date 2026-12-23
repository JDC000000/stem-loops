// Browser-side direct-to-R2 upload (moved unchanged from the old home page so the
// landing form keeps the same retry/diagnostics behaviour). Client-only: uses XHR.
import { UPLOAD_CONNECTION_LOST_MSG, UPLOAD_STORAGE_REJECTED_MSG } from '@/lib/error-copy';

/** `status`: our own API's answer to a refused permission refresh (0 or absent: no answer came). */
type UploadErr = Error & { retriable?: boolean; storageRejected?: boolean; permissionRefused?: boolean; status?: number };

/** What POST /api/uploads returns: where to PUT the file, and which job it will belong to. */
export type UploadPermission = { jobId: string; key: string; uploadUrl: string; contentType: string };

// Statuses R2/S3 document as transient; everything else non-2xx is definitive, except an answer
// that can mean "this permission has expired", which gets one try with a fresh permission.
const RETRIABLE_STATUSES = new Set([500, 502, 503, 504]);
const PERMISSION_STATUSES = new Set([400, 403]);

// One PUT attempt to R2. Logs real XHR detail (status/statusText/readyState) to the
// console so a failure is diagnosable, and tags network/timeout errors and transient
// storage statuses (500/502/503/504, e.g. R2 503 SlowDown) as retriable, and a 400/403 as a
// refused permission, while any other storage rejection is final.
function putOnce(uploadUrl: string, file: File, contentType: string, onProgress: (pct: number) => void, attempt: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl);
    xhr.timeout = 0; // no client timeout — a slow 50-100MB upload must not be aborted
    xhr.setRequestHeader('Content-Type', contentType);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      // R2 returns an XML <Error><Code>…</Code></Error> body. QW-3: it is diagnostic detail for
      // the console only; the user gets the friendly line from error-copy.ts, never the XML,
      // the status line or the storage host.
      const body = (xhr.responseText || '').slice(0, 300);
      console.error('[upload] storage rejected PUT', { attempt, status: xhr.status, statusText: xhr.statusText, readyState: xhr.readyState, body });
      const err: UploadErr = new Error(UPLOAD_STORAGE_REJECTED_MSG);
      err.storageRejected = true;
      err.retriable = RETRIABLE_STATUSES.has(xhr.status);
      err.permissionRefused = PERMISSION_STATUSES.has(xhr.status);
      reject(err);
    };
    // status 0 + no body = network/CORS/DNS failure (browser hides the detail).
    xhr.onerror = () => {
      console.error('[upload] PUT network error', { attempt, status: xhr.status, statusText: xhr.statusText, readyState: xhr.readyState, fileSize: file.size });
      const err: UploadErr = new Error(`Upload failed: network or CORS error (no response; XHR status ${xhr.status}).`);
      err.retriable = true;
      reject(err);
    };
    xhr.ontimeout = () => {
      console.error('[upload] PUT timeout', { attempt, readyState: xhr.readyState, fileSize: file.size });
      const err: UploadErr = new Error('Upload timed out.');
      err.retriable = true;
      reject(err);
    };
    xhr.send(file);
  });
}

// The waits between tries: 45.5 s in all, 7 tries. The online event can cut waits short, so a
// flapping connection gets more tries than that, up to MAX_TRIES.
const RETRY_WAITS_MS = [1500, 3000, 5000, 8000, 12000, 16000];
const RETRY_WINDOW_MS = 45_000;
const MAX_TRIES = 12;
// A presign lives 15 min. A younger one is used again, because each new one counts towards the
// 10 a minute that everyone on one address shares (checkUploadRate).
const PERMISSION_REUSE_MS = 10 * 60_000;

/** Wait `ms`, or less when the browser says it is back online. */
const defaultDelay = (ms: number) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      globalThis.removeEventListener?.('online', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    globalThis.addEventListener?.('online', done);
  });

export type UploadHooks = {
  onProgress: (pct: number) => void;
  /** A try failed and another will follow. The next onProgress means the file is moving again. */
  onRetrying: () => void;
  delay?: (ms: number) => Promise<void>;
  now?: () => number;
};

// Upload the file directly to R2 via the presigned PUT URL, with progress. Resolves with the
// permission of the try that succeeded: its jobId and key are the ones that hold the file.
// Large real files (50-100MB+) over a real residential connection have more surface for a
// transient drop, so network/timeout failures and transient 5xx are retried until RETRY_WINDOW_MS
// has been spent waiting. Time spent sending does not count, so a drop late in a long upload still
// gets every retry. A retry asks `refresh` for a new permission when the one in hand is old or was
// refused. A refresh error is one more failed try if it is `retriable`; any other (signed out, out
// of songs) is thrown as it is.
// #794: the final message reflects the most informative failure across attempts, not just the
// last one. If storage answered ANY attempt, the network path to it was not blocked, so the storage
// line wins even if a later attempt then hit a network error.
export async function putToR2(
  first: UploadPermission,
  refresh: () => Promise<UploadPermission>,
  file: File,
  { onProgress, onRetrying, delay = defaultDelay, now = Date.now }: UploadHooks,
): Promise<UploadPermission> {
  let storageAnswered = false; // #794: some attempt got an HTTP response from storage
  let permissionRefused = false; // a fresh permission fixes an expired one, so a second refusal is final
  let permission = first;
  let grantedAt = now();
  let usable = true; // false once storage refused it
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    let err: UploadErr;
    let sending = false;
    try {
      if (!usable || now() - grantedAt > PERMISSION_REUSE_MS) {
        permission = await refresh();
        grantedAt = now();
        usable = true;
      }
      sending = true;
      await putOnce(permission.uploadUrl, file, permission.contentType, onProgress, attempt);
      if (attempt > 1) console.info(`[upload] succeeded on attempt ${attempt}`);
      return permission;
    } catch (e) {
      err = e as UploadErr;
    }
    if (!sending && !err.retriable) throw err;
    if (err.storageRejected) storageAnswered = true;
    const again = err.retriable || (err.permissionRefused && !permissionRefused);
    if (err.permissionRefused) {
      permissionRefused = true;
      usable = false;
    }
    if (!again || waited >= RETRY_WINDOW_MS || attempt >= MAX_TRIES) {
      if (!sending && err.status) throw err; // our own API's sentence (too many tries, at capacity)
      if (err.retriable && !storageAnswered) throw new Error(UPLOAD_CONNECTION_LOST_MSG);
      // Every other final failure is a storage answer or something that never reached storage,
      // e.g. send() throwing synchronously. QW-3: the user gets the fixed line, never raw engine
      // text; the raw error goes to the console only.
      if (!err.retriable && !err.storageRejected) console.error('[upload] PUT failed', { error: err });
      throw new Error(UPLOAD_STORAGE_REJECTED_MSG);
    }
    onRetrying();
    const wait = RETRY_WAITS_MS[Math.min(attempt, RETRY_WAITS_MS.length) - 1];
    const from = now();
    await delay(wait);
    // Count the real time, because the online event can cut a wait short, but never more than was
    // asked for: a laptop that slept through a wait has not used up its tries.
    waited += Math.min(Math.max(now() - from, 0), wait);
  }
}
