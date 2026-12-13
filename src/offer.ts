import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { id, target } from "./model.ts";

export const liveTrialRecord = "86ab98a6-8fd3-41de-a93d-1fee9b7582a1";
const schema = z.object({ candidateId: id, need: z.string().max(400).optional(), featured: z.literal(true).optional(),
  name: z.string().max(200), target, expires: z.number() });
export type Offer = Omit<z.infer<typeof schema>, "expires">;

export function trialOffers(secret: string) {
  const digest = (value: string) => createHmac("sha256", secret).update(value).digest();
  return {
    sign(offer: Offer) {
      const value = Buffer.from(JSON.stringify({ ...offer, expires: Date.now() + 30 * 60_000 })).toString("base64url");
      return value + "." + digest(value).toString("base64url");
    },
    read(token: string | undefined | null): Offer | undefined {
      if (!token || token.length > 3600) return;
      const [value, signature, extra] = token.split(".");
      if (!value || !signature || extra !== undefined) return;
      try {
        const actual = Buffer.from(signature, "base64url");
        const expected = digest(value);
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return;
        const parsed = schema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
        if (parsed.expires < Date.now()) return;
        return parsed;
      } catch { return; }
    },
  };
}
