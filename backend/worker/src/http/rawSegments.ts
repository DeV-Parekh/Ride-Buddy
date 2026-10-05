/**
 * Raw ride segment upload/download (CONTRACTS §6.5, §8; amendments A1, A11). Object keys live
 * under the caller's own prefix raw/{userId}/. An upload URL is signed only for a ride the
 * caller has already submitted (`rides` row, ARCHITECTURE §2.1 step 6: summary first, then
 * raw files), with a current `raw_upload` consent, and within the caller's daily raw-upload quota, so one account cannot fill the
 * shared 10 GB of R2, and an erased account (rides cascade-deleted) cannot leave orphans.
 */
import { ApiError, jsonResponse } from "../lib/errors";
import { array, int, literal, object, optional, text } from "../lib/schema";
import { isUuid } from "../lib/uuid";
import {
  CONTENT_MD5_RE,
  md5Base64ToHex,
  presignGet,
  presignPut,
  rawRidePrefix,
  rawSegmentKey,
  storedMd5Hex,
} from "../r2/presign";
import { eq } from "../supabase/rest";
import { consumeQuota, eligibilityOf, r2CredentialsFor, readBody, supabaseFor, type RequestContext } from "./request";

/** CONTRACTS §6.5: segments are ≤ 16 MiB; the server accepts ≤ 32 MiB. */
export const MAX_SEGMENT_BYTES = 33_554_432;
const MAX_SEGMENT_INDEX = 999;

const sha256 = text({ min: 64, max: 64, pattern: /^[0-9a-fA-F]{64}$/ });
const contentMd5 = text({ min: 24, max: 24, pattern: CONTENT_MD5_RE });
const segmentIndex = int({ min: 0, max: MAX_SEGMENT_INDEX });
const sizeBytes = int({ min: 1 });

const presignSchema = object({
  segmentIndex,
  sizeBytes,
  sha256,
  contentMd5,
  formatVersion: literal("1.0"),
});

const completeSchema = object({
  segments: array(object({ segmentIndex, sizeBytes, sha256, contentMd5: optional(contentMd5) }), { min: 1, max: MAX_SEGMENT_INDEX + 1 }),
});

function rideIdParam(c: RequestContext): string {
  const rideId = (c.params.rideId ?? "").toLowerCase();
  if (!isUuid(rideId)) throw new ApiError("NOT_FOUND", "ride not found");
  return rideId;
}

export async function presignSegmentUpload(c: RequestContext): Promise<Response> {
  const rideId = rideIdParam(c);
  const body = await readBody(c.request, presignSchema);
  if (body.sizeBytes > MAX_SEGMENT_BYTES) {
    throw new ApiError("PAYLOAD_TOO_LARGE", `segments are limited to ${MAX_SEGMENT_BYTES} bytes`, { maxBytes: MAX_SEGMENT_BYTES });
  }
  const objectKey = rawSegmentKey(c.user.userId, rideId, body.segmentIndex);
  await assertOwnRide(c, rideId);
  await assertRawUploadConsent(c);
  await consumeQuota(c.env, c.user.userId, { kind: "raw_object", key: objectKey, bytes: body.sizeBytes, nowMs: c.nowMs });
  const signed = await presignPut(r2CredentialsFor(c.env), {
    key: objectKey,
    contentLength: body.sizeBytes,
    contentMd5: body.contentMd5,
    nowMs: c.nowMs,
  });
  return jsonResponse(200, {
    uploadUrl: signed.url,
    method: "PUT",
    headers: signed.headers,
    objectKey,
    expiresAt: new Date(signed.expiresAtMs).toISOString(),
  });
}

/**
 * Lists every object under a prefix (R2 list pages hold up to 1,000 objects), reading at most
 * `maxPages` pages. `pages` is the number of list calls made (each one is a subrequest).
 */
async function listAll(
  bucket: R2Bucket,
  prefix: string,
  maxPages: number,
): Promise<{ objects: R2Object[]; complete: boolean; pages: number }> {
  const objects: R2Object[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const result = await bucket.list({ prefix, cursor, limit: 1000 });
    objects.push(...result.objects);
    if (!result.truncated) return { objects, complete: true, pages: page + 1 };
    cursor = result.cursor;
  }
  return { objects, complete: false, pages: maxPages };
}

export async function completeSegmentUpload(c: RequestContext): Promise<Response> {
  const rideId = rideIdParam(c);
  const body = await readBody(c.request, completeSchema);
  const indices = new Set(body.segments.map((s) => s.segmentIndex));
  if (indices.size !== body.segments.length) {
    throw new ApiError("VALIDATION_FAILED", "duplicate segmentIndex", { fields: ["segments"] });
  }
  if (body.segments.some((s) => s.sizeBytes > MAX_SEGMENT_BYTES)) {
    throw new ApiError("PAYLOAD_TOO_LARGE", `segments are limited to ${MAX_SEGMENT_BYTES} bytes`);
  }

  // One list call returns size and MD5 for every segment of the ride (one subrequest).
  const { objects } = await listAll(c.env.RAW_BUCKET, rawRidePrefix(c.user.userId, rideId), 2);
  const byKey = new Map(objects.map((o) => [o.key, o]));
  const problems: Array<{ segmentIndex: number; problem: "MISSING" | "SIZE_MISMATCH" | "MD5_MISMATCH" }> = [];
  for (const segment of body.segments) {
    const object = byKey.get(rawSegmentKey(c.user.userId, rideId, segment.segmentIndex));
    if (!object) problems.push({ segmentIndex: segment.segmentIndex, problem: "MISSING" });
    else if (object.size !== segment.sizeBytes) problems.push({ segmentIndex: segment.segmentIndex, problem: "SIZE_MISMATCH" });
    else if (segment.contentMd5) {
      const stored = storedMd5Hex(object);
      if (stored !== null && stored !== md5Base64ToHex(segment.contentMd5)) {
        problems.push({ segmentIndex: segment.segmentIndex, problem: "MD5_MISMATCH" });
      }
    }
  }
  if (problems.length > 0) {
    throw new ApiError("UPLOAD_INCOMPLETE", "some segments are missing or do not match", { segments: problems });
  }

  await assertOwnRide(c, rideId);
  const supabase = supabaseFor(c.env);

  const rows = body.segments.map((segment) => {
    const objectKey = rawSegmentKey(c.user.userId, rideId, segment.segmentIndex);
    return {
      ride_id: rideId,
      segment_index: segment.segmentIndex,
      object_key: objectKey,
      size_bytes: segment.sizeBytes,
      sha256: segment.sha256.toLowerCase(),
      format_version: "1.0",
      uploaded_at: byKey.get(objectKey)!.uploaded.toISOString(),
    };
  });
  await supabase.insert("ride_raw_segments", rows, { onConflict: "ride_id,segment_index", resolution: "merge-duplicates" });
  return jsonResponse(200, {
    segments: rows.map((row) => ({ segmentIndex: row.segment_index, objectKey: row.object_key, verified: true })),
  });
}

/**
 * DPDP gate for raw sensor upload (ARCHITECTURE §6 consent (c), CONTRACTS §8/§10): no upload URL
 * without a current `raw_upload` consent. The database would otherwise drop the segment row at
 * `complete` and queue the uploaded object for deletion, after the bytes had already left the phone.
 */
async function assertRawUploadConsent(c: RequestContext): Promise<void> {
  if (!(await eligibilityOf(c)).rawUploadConsent) {
    throw new ApiError("FORBIDDEN", "allow raw sensor upload to back up raw ride files", { reason: "CONSENT_REQUIRED" });
  }
}

/** 409 RIDE_NOT_SYNCED unless the caller owns a submitted ride with this id. */
async function assertOwnRide(c: RequestContext, rideId: string): Promise<void> {
  const rides = await supabaseFor(c.env).select("rides", `${eq("id", rideId)}&${eq("user_id", c.user.userId)}&select=id`);
  if (rides.length === 0) throw new ApiError("RIDE_NOT_SYNCED", "submit the ride summary before uploading raw segments");
}

export async function presignSegmentDownload(c: RequestContext): Promise<Response> {
  const rideId = rideIdParam(c);
  const index = Number(c.params.segmentIndex);
  if (!/^\d{1,3}$/.test(c.params.segmentIndex ?? "") || index > MAX_SEGMENT_INDEX) throw new ApiError("NOT_FOUND", "segment not found");
  const key = rawSegmentKey(c.user.userId, rideId, index);
  const head = await c.env.RAW_BUCKET.head(key);
  if (!head) throw new ApiError("NOT_FOUND", "segment not found");
  const signed = await presignGet(r2CredentialsFor(c.env), { key, nowMs: c.nowMs });
  return jsonResponse(200, { downloadUrl: signed.url, expiresAt: new Date(signed.expiresAtMs).toISOString() });
}

export async function deleteRideSegments(c: RequestContext): Promise<Response> {
  const rideId = rideIdParam(c);
  const { objects } = await listAll(c.env.RAW_BUCKET, rawRidePrefix(c.user.userId, rideId), 2);
  if (objects.length > 0) await c.env.RAW_BUCKET.delete(objects.map((o) => o.key));
  const supabase = supabaseFor(c.env);
  const rides = await supabase.select("rides", `${eq("id", rideId)}&${eq("user_id", c.user.userId)}&select=id`);
  if (rides.length > 0) await supabase.delete("ride_raw_segments", eq("ride_id", rideId));
  return new Response(null, { status: 204 });
}

export { listAll };
