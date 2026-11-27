import { webhooks_router } from "@/src/portal/webhooks";
import express from "express";

/**
 * Tools ("Verkfærakassi") component of the staff portal, mounted at /bakvinnsla/verkfaeri. Each tool is a tab in
 * the component's sub-navigation (see `component` in each tool). The webhook explorer is the first one.
 */

const router = express.Router();

router.get("/", (req, res) => res.redirect(res.locals.url(`${res.locals.portal_root}/verkfaeri/vefkrokar`)));
router.use("/vefkrokar", webhooks_router);

export const tools_component = router;
