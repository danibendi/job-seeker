import "server-only";
import { randomBytes } from "node:crypto";
import { SignJWT } from "jose/jwt/sign";
import { jwtVerify } from "jose/jwt/verify";
import { decisionReceiptSchema, type DecisionReceipt } from "@/lib/review";

const AUDIENCE = "job-seeker-undo";
// Without a session secret (open local access), receipts last as long as the server process.
const processKey = randomBytes(32);

function key() {
  const secret = process.env.SESSION_SECRET;
  return secret && secret.length >= 32 ? new TextEncoder().encode(`decision-receipt:${secret}`) : processKey;
}

/** Signs what a one-tap decision changed, so Undo can trust the state it restores. */
export async function signDecisionReceipt(receipt: DecisionReceipt) {
  return new SignJWT({ receipt })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1d")
    .setIssuer("job-seeker")
    .setAudience(AUDIENCE)
    .sign(key());
}

export async function readDecisionReceipt(token: unknown): Promise<DecisionReceipt> {
  const gone = new Error("That decision can no longer be undone");
  if (typeof token !== "string" || !token) throw gone;
  try {
    const { payload } = await jwtVerify(token, key(), { issuer: "job-seeker", audience: AUDIENCE, algorithms: ["HS256"] });
    const parsed = decisionReceiptSchema.safeParse(payload.receipt);
    if (!parsed.success) throw gone;
    return parsed.data;
  } catch {
    throw gone;
  }
}
