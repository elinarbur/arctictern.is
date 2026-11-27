import { deploy_env } from "@/src/portal/auth/deploy-env";
import type { PayableSource } from "@/src/payments/checkout";
import { demo_mode, get_link_by_token, link_status, type LinkRecord } from "@/src/payments/store";
import type { Payable } from "@/src/payments/types";

export { new_link_token } from "@/src/payments/store";

const to_payable = (link: LinkRecord): Payable => ({
    kind: "link",
    id: link.token,
    merchant_reference: link.reference ?? link.id,
    title: link.title,
    description: link.description ?? undefined,
    amount: link.amount,
    currency: link.currency,
    details: link.reference ? [{ key: "reference", value: link.reference }] : [],
    status: link_status(link),
    paid_at: link.paid_at ?? undefined,
    email: link.email ?? undefined,
});

/**
 * Outside production, /greida/demo renders a fake link so the page can be worked on without a database
 * or Verifone credentials. ?state=paid|expired|missing previews the other states. Without a database,
 * links made in the staff portal's sample data open in the same preview mode.
 */
const DEMO_ID = "demo";
const demo_enabled = () => deploy_env() !== "production";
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

    is_demo: (id) => demo_enabled() && (id === DEMO_ID || demo_mode()),

    async resolve(id, req) {
        if (demo_enabled() && id === DEMO_ID) {
            return demo_payable(typeof req.query.state === "string" ? req.query.state : undefined);
        }

        const link = await get_link_by_token(id);
        return link ? to_payable(link) : null;
    },

    // `token` is the payable id here (it's what's in the URL); payments point at the link's record id.
    async payment_relation(token) {
        const link = await get_link_by_token(token);
        return { payment_link_id: link?.id ?? null };
    },

    async mark_paid(tx, token, at) {
        await tx.paymentLink.updateMany({ where: { token, paid_at: null }, data: { paid_at: at } });
    },
};
