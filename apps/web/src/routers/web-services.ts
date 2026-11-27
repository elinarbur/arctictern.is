import express from "express";

const router = express.Router();

router.get("/reikningsyfirlit", (req, res) => {
    return res.render("web-services/invoice-overview");
});

export const web_services_router = router;
