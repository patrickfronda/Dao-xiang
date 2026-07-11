import { createHmac, timingSafeEqual } from "crypto";
import { recordPayment } from "@/app/lib/kv";

export const dynamic = "force-dynamic";

// PayMongo signs each webhook with a shared secret. The header looks like:
//   Paymongo-Signature: t=1699999999,te=<test-sig>,li=<live-sig>
// The signed payload is `${t}.${rawBody}`, HMAC-SHA256 with the webhook secret.
function verifySignature(rawBody: string, header: string | null, secret: string): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(
    header.split(",").map((kv) => {
      const [k, v] = kv.split("=");
      return [k?.trim(), v?.trim()];
    })
  );
  const t = parts["t"];
  const provided = parts["li"] || parts["te"]; // live first, then test
  if (!t || !provided) return false;

  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  try {
    const a = Buffer.from(expected, "hex");
    const b = Buffer.from(provided, "hex");
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export async function POST(req: Request) {
  const secret = process.env.PAYMONGO_WEBHOOK_SECRET;
  if (!secret) {
    return Response.json({ error: "Webhook not configured" }, { status: 503 });
  }

  const rawBody = await req.text();
  const signature = req.headers.get("paymongo-signature");

  if (!verifySignature(rawBody, signature, secret)) {
    return Response.json({ error: "Invalid signature" }, { status: 401 });
  }

  let event: {
    data?: { attributes?: { type?: string; data?: { id?: string; attributes?: Record<string, unknown> } } };
  };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: "Invalid payload" }, { status: 400 });
  }

  const type = event.data?.attributes?.type;
  const resource = event.data?.attributes?.data;
  const attrs = resource?.attributes ?? {};

  // We care about successful payments. PayMongo fires `payment.paid`.
  if (type === "payment.paid") {
    const amount = typeof attrs.amount === "number" ? attrs.amount : 0;
    // The payment intent id lives under the payment's data. Fall back to the payment id.
    const intentId =
      (attrs.payment_intent_id as string) ||
      (resource?.id as string) ||
      "";

    if (intentId) {
      const plan = amount >= 29900 ? "plus" : "basic";
      await recordPayment({
        intentId,
        plan,
        amount,
        status: "paid",
        paidAt: new Date().toISOString(),
      });
    }
  }

  // Always 200 so PayMongo stops retrying once we've received it.
  return Response.json({ received: true });
}
