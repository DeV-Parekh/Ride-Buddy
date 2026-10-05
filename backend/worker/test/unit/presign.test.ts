import { Sha256 } from "@aws-crypto/sha256-js";
import { HttpRequest } from "@smithy/protocol-http";
import { SignatureV4 } from "@smithy/signature-v4";
import { describe, expect, it } from "vitest";
import {
  CONTENT_MD5_RE,
  PRESIGN_TTL_S,
  RBR_CONTENT_TYPE,
  amzDate,
  md5Base64ToHex,
  presignGet,
  presignPut,
  rawSegmentKey,
  storedMd5Hex,
} from "../../src/r2/presign";

const creds = { accountId: "abc123", bucket: "ride-buddy-raw", accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const NOW = Date.UTC(2026, 9, 5, 6, 30, 0);
const USER = "0192f3e7-7c1a-7b4e-9a2d-3f5e6a7b8c9d";
const RIDE = "0192f3e8-0000-7000-8000-000000000001";
const MD5 = "1B2M2Y8AsgTpgAmY7PhCfg=="; // MD5 of the empty string

/** Independent SigV4 implementation (AWS SDK v3 / smithy) as the reference. */
async function referencePresign(method: "PUT" | "GET", key: string, headers: Record<string, string>): Promise<URL> {
  const signer = new SignatureV4({
    service: "s3",
    region: "auto",
    credentials: { accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey },
    sha256: Sha256,
    uriEscapePath: false,
  });
  const host = `${creds.accountId}.r2.cloudflarestorage.com`;
  const request = new HttpRequest({
    method,
    protocol: "https:",
    hostname: host,
    path: `/${creds.bucket}/${key}`,
    headers: { host, ...headers, "x-amz-content-sha256": "UNSIGNED-PAYLOAD" },
  });
  const signed = await signer.presign(request, {
    expiresIn: PRESIGN_TTL_S,
    signingDate: new Date(NOW),
    unhoistableHeaders: new Set([...Object.keys(headers), "x-amz-content-sha256"]),
    unsignableHeaders: new Set(["x-amz-content-sha256"]),
  });
  const url = new URL(`https://${host}${signed.path}`);
  for (const [k, v] of Object.entries(signed.query ?? {})) url.searchParams.set(k, String(v));
  return url;
}

describe("R2 presigning", () => {
  it("builds keys under the caller's own prefix with a zero-padded segment index", () => {
    expect(rawSegmentKey(USER, RIDE, 7)).toBe(`raw/${USER}/${RIDE}/0007.rbr`);
  });

  it("signs content-length, content-md5, content-type and host into a 900 s PUT URL", async () => {
    const signed = await presignPut(creds, { key: rawSegmentKey(USER, RIDE, 0), contentLength: 1234, contentMd5: MD5, nowMs: NOW });
    const url = new URL(signed.url);
    expect(url.host).toBe("abc123.r2.cloudflarestorage.com");
    expect(url.pathname).toBe(`/ride-buddy-raw/raw/${USER}/${RIDE}/0000.rbr`);
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-md5;content-type;host");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(url.searchParams.get("X-Amz-Date")).toBe("20261005T063000Z");
    expect(url.searchParams.get("X-Amz-Credential")).toBe("AKIDEXAMPLE/20261005/auto/s3/aws4_request");
    expect(signed.headers).toEqual({ "content-type": RBR_CONTENT_TYPE, "content-length": "1234", "content-md5": MD5 });
    expect(signed.expiresAtMs).toBe(NOW + 900_000);
  });

  it("produces exactly the signature of an independent SigV4 implementation (PUT)", async () => {
    const key = rawSegmentKey(USER, RIDE, 3);
    const ours = new URL((await presignPut(creds, { key, contentLength: 16_777_216, contentMd5: MD5, nowMs: NOW })).url);
    const reference = await referencePresign("PUT", key, { "content-type": RBR_CONTENT_TYPE, "content-length": "16777216", "content-md5": MD5 });
    expect(reference.searchParams.get("X-Amz-SignedHeaders")).toBe(ours.searchParams.get("X-Amz-SignedHeaders"));
    expect(ours.searchParams.get("X-Amz-Signature")).toBe(reference.searchParams.get("X-Amz-Signature"));
  });

  it("produces exactly the signature of an independent SigV4 implementation (GET)", async () => {
    const key = rawSegmentKey(USER, RIDE, 3);
    const ours = new URL((await presignGet(creds, { key, nowMs: NOW })).url);
    const reference = await referencePresign("GET", key, {});
    expect(ours.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(ours.searchParams.get("X-Amz-Signature")).toBe(reference.searchParams.get("X-Amz-Signature"));
  });

  it("changes the signature when the size or MD5 changes (they are really signed)", async () => {
    const key = rawSegmentKey(USER, RIDE, 0);
    const a = new URL((await presignPut(creds, { key, contentLength: 1, contentMd5: MD5, nowMs: NOW })).url).searchParams.get("X-Amz-Signature");
    const b = new URL((await presignPut(creds, { key, contentLength: 2, contentMd5: MD5, nowMs: NOW })).url).searchParams.get("X-Amz-Signature");
    const c = new URL((await presignPut(creds, { key, contentLength: 1, contentMd5: "AAAAAAAAAAAAAAAAAAAAAA==", nowMs: NOW })).url).searchParams.get("X-Amz-Signature");
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it("formats SigV4 dates and converts Content-MD5 between base64 and hex", () => {
    expect(amzDate(NOW)).toBe("20261005T063000Z");
    expect(CONTENT_MD5_RE.test(MD5)).toBe(true);
    expect(CONTENT_MD5_RE.test("not-base64")).toBe(false);
    expect(md5Base64ToHex(MD5)).toBe("d41d8cd98f00b204e9800998ecf8427e");
  });

  it("reads an object's MD5 from R2 checksums or a single-part ETag", () => {
    const fromChecksum = storedMd5Hex({ checksums: { md5: new Uint8Array([0xd4, 0x1d]).buffer }, etag: "x" } as unknown as R2Object);
    expect(fromChecksum).toBe("d41d");
    expect(storedMd5Hex({ checksums: {}, etag: "D41D8CD98F00B204E9800998ECF8427E" } as unknown as R2Object)).toBe("d41d8cd98f00b204e9800998ecf8427e");
    expect(storedMd5Hex({ checksums: {}, etag: "abc-2" } as unknown as R2Object)).toBeNull();
  });
});
