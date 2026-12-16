import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Order } from "../server/types.js";

Object.assign(process.env, {
  APP_MODE: "demo",
  DATA_DIR: mkdtempSync(tmpdir() + "/pwp-owner-"),
  STRIPE_SECRET_KEY: "sk_test_fake",
  OWNER_ORDER_EMAIL: "owner@example.com",
});
const { config } = await import("../server/config.js");
const { ownerEmail } = await import("../server/owner-email.js");
const { stripe } = await import("../server/providers.js");
const order = {
  id: "ord_test",
  paidAt: Date.now(),
  checkoutId: "cs_test",
  prodigiId: "lab_test",
  quote: {
    items: [{ product: "prints", quantity: 8 }],
    email: "customer@example.com",
    total: 1450,
    tax: 100,
  },
} as Order;

test("owner email reconciles actual costs and excludes customer details", async (t) => {
  assert.equal(config.ownerOrderEmail, undefined);
  t.mock.method(stripe!.checkout.sessions, "retrieve", async () => ({
    client_reference_id: order.id,
    livemode: true,
    amount_total: 1450,
    currency: "usd",
    payment_status: "paid",
    payment_intent: {
      id: "pi_test",
      latest_charge: { balance_transaction: { currency: "usd", fee: 69 } },
    },
  }));
  const usd = (amount: string) => ({ amount, currency: "USD" });
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      outcome: "Ok",
      order: {
        id: order.prodigiId,
        merchantReference: order.id,
        charges: [
          {
            totalCost: usd("9.85"),
            totalTax: usd("0.81"),
            items: [
              { chargeType: "Shipping", cost: usd("7.04") },
              { chargeType: "Item", cost: usd("2.00") },
            ],
          },
        ],
      },
    }),
  );
  const { message } = await ownerEmail(order, "owner@example.com");
  assert.match(message.text, /Estimated profit: \$2\.96/);
  assert.ok(
    message.html.includes("https://dashboard.stripe.com/payments/pi_test"),
  );
  assert.ok(!message.html.includes(order.quote.email));
  assert.equal(message.to, "owner@example.com");
  const waiting = { ...order, prodigiId: undefined };
  await assert.rejects(ownerEmail(waiting, "owner@example.com"), /Waiting/);
  waiting.paidAt = Date.now() - 700000;
  const delayed = await ownerEmail(waiting, "owner@example.com");
  assert.equal(delayed.pending, true);
  assert.match(delayed.message.text, /Estimated profit: Pending/);
  await assert.rejects(
    ownerEmail(waiting, "owner@example.com", true),
    /Waiting/,
  );
});
