// Browser-side direct-to-R2 upload (moved unchanged from the old home page so the
// landing form keeps the same retry/diagnostics behaviour). Client-only: uses XHR.
import { UPLOAD_STORAGE_REJECTED_MSG } from '@/lib/error-copy';

type UploadErr = Error & { retriable?: boolean; storageRejected?: boolean };

// Statuses R2/S3 document as transient; everything else non-2xx is definitive.
const RETRIABLE_STATUSES = new Set([500, 502, 503, 504]);

// One PUT attempt to R2. Logs real XHR detail (status/statusText/readyState) to the
// console so a failure is diagnosable, and tags network/timeout errors and transient
// storage statuses (500/502/503/504, e.g. R2 503 SlowDown) as retriable while any other
// storage rejection (4xx such as an expired presign 403, or other statuses) is not.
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
      err.retriable = RETRIABLE_STATUSES.has(xhr.status); // 4xx and other statuses: retrying won't help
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

const defaultDelay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Upload the file directly to R2 via the presigned PUT URL, with progress.
// Large real files (50-100MB+) over a real residential connection have more surface
// for a transient drop, so retry network/timeout failures and transient 5xx with backoff (a definitive
// 4xx or other-status storage rejection is NOT retried; 500/502/503/504 are). The presign is valid ~15 min, so re-PUTs
// to the same URL are fine. Final failure surfaces a specific, actionable message.
// #794: the final message reflects the most informative failure across attempts, not just the
// last one. If storage answered ANY attempt with an HTTP status (a retried 5xx), the network path
// to R2 was not blocked, so the friendly storage line wins even if a later attempt then hit a
// network error; the ad-blocker hint is only shown when every attempt failed at the network layer.
export async function putToR2(uploadUrl: string, file: File, contentType: string, onProgress: (pct: number) => void, delay: (ms: number) => Promise<void> = defaultDelay): Promise<void> {
  const MAX_ATTEMPTS = 3;
  let lastErr: UploadErr | undefined;
  let storageAnswered = false; // #794: some attempt got an HTTP response from storage
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await putOnce(uploadUrl, file, contentType, onProgress, attempt);
      if (attempt > 1) console.info(`[upload] succeeded on attempt ${attempt}`);
      return;
    } catch (e) {
      lastErr = e as UploadErr;
      if (lastErr.storageRejected) storageAnswered = true;
      if (!lastErr.retriable || attempt === MAX_ATTEMPTS) break;
      onProgress(0); // reset the progress bar for the retry
      await delay(1500 * attempt); // backoff: 1.5s, 3s
    }
  }
  if (lastErr?.retriable && !lastErr.storageRejected) {
    if (storageAnswered) throw new Error(UPLOAD_STORAGE_REJECTED_MSG);
    throw new Error(
      'Upload failed after 3 tries. This is usually a browser extension/ad-blocker blocking r2.cloudflarestorage.com, or a dropped connection — try disabling extensions or switching networks.',
    );
  }
  // Every other final failure is a storage answer (its message is already the friendly line) or
  // something that never reached storage, e.g. send() throwing synchronously. QW-3: the user
  // gets the fixed line, never raw engine text; the raw error goes to the console only.
  if (!lastErr?.storageRejected) console.error('[upload] PUT failed', { error: lastErr });
  throw new Error(UPLOAD_STORAGE_REJECTED_MSG);
}
