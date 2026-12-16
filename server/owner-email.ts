import { escapeHtml } from "./email.js";
import { prodigi, stripe, stripeCheckoutComplete } from "./providers.js";
import { money, type Order } from "./types.js";
import { orderProducts } from "../src/offer.js";

type Amount = { currency: string; amount: string };
type Charge = {
  totalCost: Amount;
  totalTax: Amount;
  items: { chargeType: string; cost: Amount }[];
};

function usd(value: Amount) {
  if (value.currency !== "USD" || !/^\d+(\.\d{1,2})?$/.test(value.amount))
    throw new Error("Invalid supplier amount");
  return Math.round(Number(value.amount) * 100);
}

export function supplierBreakdown(charges: Charge[]) {
  if (!charges.length) return;
  let total = 0,
    shipping = 0,
    tax = 0,
    printing = 0;
  for (const charge of charges) {
    total += usd(charge.totalCost);
    tax += usd(charge.totalTax);
    for (const item of charge.items) {
      if (item.chargeType === "Shipping") shipping += usd(item.cost);
      else printing += usd(item.cost);
    }
  }
  if (total !== printing + shipping + tax)
    throw new Error("Supplier costs do not reconcile");
  return { total, shipping, tax, printing };
}

async function paymentDetails(order: Order) {
  if (!order.checkoutId) throw new Error("Missing checkout");
  const session = await stripe!.checkout.sessions.retrieve(order.checkoutId, {
    expand: ["payment_intent.latest_charge.balance_transaction"],
  });
  if (
    !session.livemode ||
    session.client_reference_id !== order.id ||
    session.currency !== "usd" ||
    session.amount_total !== order.quote.total ||
    !stripeCheckoutComplete(session)
  )
    throw new Error("Checkout mismatch");
  const intent = session.payment_intent;
  if (!intent) throw new Error("Missing payment");
  const url =
    "https://dashboard.stripe.com/payments/" +
    (typeof intent === "string" ? intent : intent.id);
  const charge = typeof intent !== "string" && intent.latest_charge;
  if (
    !charge ||
    typeof charge === "string" ||
    charge.refunded ||
    charge.disputed ||
    charge.amount_refunded
  )
    return { url };
  const balance = charge.balance_transaction;
  return {
    url,
    fee:
      balance && typeof balance !== "string" && balance.currency === "usd"
        ? balance.fee
        : undefined,
  };
}

async function labCosts(order: Order) {
  if (!order.prodigiId) return;
  const { order: lab } = await prodigi(
    "/orders/" + encodeURIComponent(order.prodigiId),
  );
  if (lab.id !== order.prodigiId || lab.merchantReference !== order.id)
    throw new Error("Supplier order mismatch");
  return supplierBreakdown(lab.charges ?? []);
}

export async function ownerEmail(order: Order, to: string, followUp = false) {
  if (!order.paidAt) throw new Error("Checkout incomplete");
  const q = order.quote;
  const [payment, costs] = await Promise.all([
    q.total === 0
      ? { fee: 0, url: undefined }
      : paymentDetails(order).catch(() => undefined),
    labCosts(order).catch(() => undefined),
  ]);
  const profit =
    costs && payment?.fee != null
      ? q.total - q.tax - payment.fee - costs.total
      : undefined;
  // Allow async settlement and lab billing to catch up, without losing the sale alert.
  if (
    profit === undefined &&
    (followUp || Date.now() - order.paidAt < 10 * 60_000)
  )
    throw new Error("Waiting for payment or print costs");
  const rows: [string, number | undefined][] = [
    ["Customer paid", q.total],
    ["Sales tax collected", q.tax],
    ["Stripe processing", payment?.fee],
    ["Printing & materials", costs?.printing],
    ["Shipping", costs?.shipping],
    ["Prodigi tax", costs?.tax],
    ["Estimated profit", profit],
  ];
  const title = followUp
    ? "Order costs available"
    : q.total
      ? "Payment received"
      : "Free checkout completed";
  const subject = `${title} · ${money(q.total)} · ${profit === undefined ? "Costs pending" : money(profit) + " estimated profit"}`;
  const items = orderProducts(q)
    .map((g) => g.quantity + " × " + g.name)
    .join(", ");
  const info = [
    items,
    "Order " + order.id,
    order.prodigiId && "Prodigi " + order.prodigiId,
    q.discount && "Discount already applied: " + money(q.discount),
  ]
    .filter(Boolean)
    .join(" · ");
  const note =
    "Estimated profit excludes overhead, separate tax-service fees and later adjustments.";
  const link =
    payment?.url ??
    (q.total
      ? "https://dashboard.stripe.com/search?query=" +
        encodeURIComponent(order.id)
      : undefined);
  const label = payment?.url ? "View Stripe payment" : "Find order in Stripe";
  const format = (value?: number) =>
    value === undefined ? "Pending" : money(value);
  return {
    pending: profit === undefined,
    message: {
      to,
      subject,
      text: [
        title,
        info,
        ...rows.map(([name, value]) => name + ": " + format(value)),
        note,
        link,
      ]
        .filter(Boolean)
        .join("\n"),
      html: `<div style="max-width:520px;margin:auto;padding:24px;font:16px/1.5 Arial;color:#30251c">
      <strong style="color:#b43d05">Print with Poppy</strong><h2>${title}</h2><p>${escapeHtml(info)}</p>
      <table style="width:100%;border-collapse:collapse">${rows
        .map(
          ([name, value]) =>
            `<tr style="border-top:1px solid #e6ded6;font-weight:${name === "Estimated profit" ? "bold" : "normal"}"><td style="padding:9px 0">${name}</td><td align="right">${format(value)}</td></tr>`,
        )
        .join("")}</table>
      <p style="font-size:13px;color:#685d53">${note}</p>
      ${link ? `<a style="color:#b43d05" href="${escapeHtml(link)}">${label}</a>` : ""}</div>`,
    },
  };
}
