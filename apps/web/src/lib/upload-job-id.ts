// #895 item 4: an upload jobId is bound to the account it was minted for.
//
// POST /api/uploads mints the jobId (and the `{jobId}/_input.{ext}` key) for a signed-in caller;
// POST /api/jobs creates the job from that pair. Before #895 the second step checked the FORMAT
// only, so a jobId presigned for one account could be started by another (squatting the id, or
// pointing a job at someone else's uploaded object).
//
// The binding travels IN the id, so no client change and no new field: the id is still a
// version-4-shaped UUID (the `jobs.id` column, UUID_RE, the `{jobId}/` R2 prefix and the
// retention sweep are unchanged), but its last 8 bytes are a keyed tag over the account and its
// first 8 bytes:
//
//   bytes 0..7   random (version nibble 4 in byte 6)  -> 60 random bits
//   bytes 8..15  HMAC-SHA256(IP_HASH_KEY, "upload-job-id:v1:" + user_id + ":" + hex(bytes 0..7))
//                truncated to 8 bytes, RFC 4122 variant bits in byte 8 -> 62 tag bits
//
// Verifying needs no database read and no state: recompute the tag for THIS caller and compare.
// A jobId minted for another account (or not minted by us at all) fails, and POST /api/jobs
// answers it exactly like a malformed id.
//
// Key: IP_HASH_KEY, through lib/secret-env.ts, the server secret this codebase already uses for
// HMACs over user ids (users/me audit hash, billing webhook). The "upload-job-id:v1:" prefix
// separates this use from those. No new variable. Rotating the key only invalidates ids minted
// before the rotation (a presign is good for 15 minutes; the client's reuse window is 1 h and a
// refused id makes it presign again).
//
// Server-only (node:crypto). Not imported by any client component.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ipHashKey } from '@/lib/secret-env';

const TAG_DOMAIN = 'upload-job-id:v1:';
const HEX32 = /^[0-9a-f]{32}$/;

function tagFor(userId: string, nonceHex: string): Buffer {
  const tag = createHmac('sha256', ipHashKey())
    .update(`${TAG_DOMAIN}${userId}:${nonceHex}`)
    .digest()
    .subarray(0, 8);
  tag[0] = (tag[0] & 0x3f) | 0x80; // RFC 4122 variant (10xx)
  return tag;
}

function formatUuid(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A fresh upload jobId bound to `userId` (lowercase, version-4-shaped UUID). */
export function mintUploadJobId(userId: string): string {
  const nonce = randomBytes(8);
  nonce[6] = (nonce[6] & 0x0f) | 0x40; // version 4
  const nonceHex = nonce.toString('hex');
  return formatUuid(nonceHex + tagFor(userId, nonceHex).toString('hex'));
}

/**
 * True only when `jobId` was minted by mintUploadJobId for exactly this `userId`. Case-insensitive
 * on the hex (UUID_RE in POST /api/jobs is), anything that is not a 36-character dashed UUID is
 * false. Constant-time on the tag.
 */
export function isUploadJobIdFor(jobId: string, userId: string): boolean {
  if (typeof jobId !== 'string' || typeof userId !== 'string' || jobId.length !== 36) return false;
  if (jobId[8] !== '-' || jobId[13] !== '-' || jobId[18] !== '-' || jobId[23] !== '-') return false;
  const hex = jobId.replace(/-/g, '').toLowerCase();
  if (!HEX32.test(hex)) return false;
  const nonceHex = hex.slice(0, 16);
  const given = Buffer.from(hex.slice(16), 'hex');
  return timingSafeEqual(given, tagFor(userId, nonceHex));
}
