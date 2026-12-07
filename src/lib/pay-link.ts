import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../env.js";

/**
 * Pay links for parents (/pay/<token>): no login needed. The token is the student id plus an expiry day,
 * signed with a server secret, so it can't be guessed or changed to open another student's fees.
 * Nothing is stored; the page always shows the student's current dues.
 */
const VALID_DAYS = 60;
const SIG_BYTES = 12;
const DAY_MS = 86_400_000;

const secret = () => process.env.PAY_LINK_SECRET || env.internalKey;
const sign = (payload: Buffer) => createHmac("sha256", secret()).update("pay-link:v1").update(payload).digest().subarray(0, SIG_BYTES);

export function createPayToken(studentId: string, now = Date.now()): string {
  const payload = Buffer.alloc(20);
  Buffer.from(studentId.replace(/-/g, ""), "hex").copy(payload, 0);
  payload.writeUInt32BE(Math.floor(now / DAY_MS) + VALID_DAYS, 16);
  return Buffer.concat([payload, sign(payload)]).toString("base64url");
}

export function payLink(studentId: string) {
  return `${env.siteUrl}/pay/${createPayToken(studentId)}`;
}

/** The student id, or null if the token is invalid or expired. */
export function readPayToken(token: string, now = Date.now()): string | null {
  if (!/^[A-Za-z0-9_-]{40,48}$/.test(token)) return null;
  const raw = Buffer.from(token, "base64url");
  if (raw.length !== 20 + SIG_BYTES) return null;
  const payload = raw.subarray(0, 20);
  if (!timingSafeEqual(raw.subarray(20), sign(payload))) return null;
  if (payload.readUInt32BE(16) < Math.floor(now / DAY_MS)) return null;
  const hex = payload.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
