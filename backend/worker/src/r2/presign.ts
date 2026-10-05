/**
 * Presigned R2 (S3 API) URLs for raw ride segments (CONTRACTS §6.5, §8; research §1.8).
 *
 * PUT URLs sign `content-type`, `content-length` and `content-md5`, so R2 rejects a body of
 * the wrong size or a corrupted one (S3 BadDigest) and the Worker never touches the bytes.
 * aws4fetch leaves content-type/content-length unsigned unless `allHeaders: true` is set
 * (research pitfall P1), so that option is load-bearing.
 */
import { AwsV4Signer } from "aws4fetch";

export const RBR_CONTENT_TYPE = "application/vnd.ridebuddy.rbr";
export const PRESIGN_TTL_S = 900;

export interface R2Credentials {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface PresignedRequest {
  url: string;
  expiresAtMs: number;
}

/** R2 object key for one raw segment: raw/{userId}/{rideId}/{segmentIndex:04d}.rbr. */
export function rawSegmentKey(userId: string, rideId: string, segmentIndex: number): string {
  return `${rawRidePrefix(userId, rideId)}${String(segmentIndex).padStart(4, "0")}.rbr`;
}

export function rawRidePrefix(userId: string, rideId: string): string {
  return `${rawUserPrefix(userId)}${rideId}/`;
}

export function rawUserPrefix(userId: string): string {
  return `raw/${userId}/`;
}

function objectUrl(creds: R2Credentials, key: string, expiresS: number): string {
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  return `https://${creds.accountId}.r2.cloudflarestorage.com/${encodeURIComponent(creds.bucket)}/${encodedKey}?X-Amz-Expires=${expiresS}`;
}

/** SigV4 timestamp, e.g. 20261005T063000Z. */
export function amzDate(nowMs: number): string {
  return new Date(nowMs).toISOString().replace(/[:-]|\.\d{3}/g, "");
}

export async function presignPut(
  creds: R2Credentials,
  input: { key: string; contentLength: number; contentMd5: string; nowMs: number; expiresS?: number },
): Promise<PresignedRequest & { headers: Record<string, string> }> {
  const expiresS = input.expiresS ?? PRESIGN_TTL_S;
  const headers = {
    "content-type": RBR_CONTENT_TYPE,
    "content-length": String(input.contentLength),
    "content-md5": input.contentMd5,
  };
  const signer = new AwsV4Signer({
    url: objectUrl(creds, input.key, expiresS),
    method: "PUT",
    service: "s3",
    region: "auto",
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    headers,
    signQuery: true,
    allHeaders: true,
    datetime: amzDate(input.nowMs),
  });
  const signed = await signer.sign();
  return { url: signed.url.toString(), headers, expiresAtMs: input.nowMs + expiresS * 1000 };
}

export async function presignGet(
  creds: R2Credentials,
  input: { key: string; nowMs: number; expiresS?: number },
): Promise<PresignedRequest> {
  const expiresS = input.expiresS ?? PRESIGN_TTL_S;
  const signer = new AwsV4Signer({
    url: objectUrl(creds, input.key, expiresS),
    method: "GET",
    service: "s3",
    region: "auto",
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    signQuery: true,
    datetime: amzDate(input.nowMs),
  });
  const signed = await signer.sign();
  return { url: signed.url.toString(), expiresAtMs: input.nowMs + expiresS * 1000 };
}

/** Base64 of a 16-byte MD5 digest (the Content-MD5 header format, RFC 1864). */
export const CONTENT_MD5_RE = /^[A-Za-z0-9+/]{22}==$/;

/** Hex form of a base64 Content-MD5, for comparing with R2's stored MD5. */
export function md5Base64ToHex(md5: string): string {
  const binary = atob(md5);
  let hex = "";
  for (let i = 0; i < binary.length; i++) hex += binary.charCodeAt(i).toString(16).padStart(2, "0");
  return hex;
}

/** MD5 of a stored object as lowercase hex, from R2 checksums or a single-part ETag. */
export function storedMd5Hex(object: R2Object): string | null {
  const md5 = object.checksums.md5;
  if (md5) return Array.from(new Uint8Array(md5), (b) => b.toString(16).padStart(2, "0")).join("");
  const etag = object.etag.replace(/"/g, "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(etag) ? etag : null;
}
