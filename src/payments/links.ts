import { db } from "@/src/db";
import type { PaymentLink } from "@/src/generated/prisma/client";
import type { PayableSource } from "@/src/payments/checkout";
import type { Payable } from "@/src/payments/types";
import { randomBytes } from "crypto";

/** Link ids are the only thing protecting a link, so keep them long and random. */
const LINK_ID = /^[A-Za-z0-9]{16,64}$/;

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
export const new_link_id = (length = 20) =>
    Array.from(randomBytes(length), (b) => ALPHABET[b % ALPHABET.length]).join("");

const to_payable = (link: PaymentLink): Payable => ({
    kind: "link",
    id: link.id,
    merchant_reference: link.reference ?? link.id,
    title: link.title,
    description: link.description ?? undefined,
    amount: link.amount,
    currency: link.currency,
    details: link.reference ? [{ key: "reference", value: link.reference }] : [],
    status: link.paid_at ? "paid" : link.expires_at && link.expires_at < new Date() ? "expired" : "open",
    paid_at: link.paid_at ?? undefined,
    email: link.email ?? undefined,
});

/**
 * Outside production, /greida/demo renders a fake link so the page can be worked on without a database
 * or Verifone credentials. ?state=paid|expired|missing previews the other states.
 */
const DEMO_ID = "demo";
const demo_enabled = () => process.env.NODE_ENV !== "production";
const demo_payable = (state?: string): Payable | null =>
    state === "missing"
        ? null
        : {
              kind: "link",
              id: DEMO_ID,
              merchant_reference: "DEMO-0001",
              title: "Ráðgjöf, nóvember 2026",
              description: "12 klst. ráðgjöf vegna netkerfis",
              amount: 129000,
              currency: "ISK",
              details: [{ key: "reference", value: "DEMO-0001" }],
              status: state === "paid" ? "paid" : state === "expired" ? "expired" : "open",
              paid_at: state === "paid" ? new Date() : undefined,
          };

export const payment_links: PayableSource = {
    kind: "link",

    is_demo: (id) => demo_enabled() && id === DEMO_ID,

    async resolve(id, req) {
        if (demo_enabled() && id === DEMO_ID) {
            return demo_payable(typeof req.query.state === "string" ? req.query.state : undefined);
        }

        if (!LINK_ID.test(id)) {
            return null;
        }

        const link = await db().paymentLink.findUnique({ where: { id } });
        return link ? to_payable(link) : null;
    },

    payment_relation: (id) => ({ payment_link_id: id }),

    async mark_paid(tx, id, at) {
        await tx.paymentLink.updateMany({ where: { id, paid_at: null }, data: { paid_at: at } });
    },
};
