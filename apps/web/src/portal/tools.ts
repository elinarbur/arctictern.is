import { cert_tool_router } from "@/src/portal/cert-tool";
import { secrets_router, uploads_router } from "@/src/portal/links";
import { signing_router } from "@/src/portal/signing";
import { webhooks_router } from "@/src/portal/webhooks";
import express from "express";

/**
 * Tools ("Verkfærakassi") component of the staff portal, mounted at /bakvinnsla/verkfaeri. Each tool is a tab in
 * the component's sub-navigation (src/portal/tools-nav.ts): the webhook explorer, a certificate viewer/encoder,
 * upload links, secret links and document signing.
 */

const router = express.Router();

router.get("/", (req, res) => res.redirect(res.locals.url(`${res.locals.portal_root}/verkfaeri/vefkrokar`)));
router.use("/vefkrokar", webhooks_router);
router.use("/skilriki", cert_tool_router);
router.use("/gagnasendingar", uploads_router);
router.use("/leyndarmal", secrets_router);
router.use("/undirritun", signing_router);

export const tools_component = router;
