import express from "express";

/**
 * Arctic Tern sign-in service. A placeholder for now: it only answers /health, so the monorepo has a second app
 * to build and deploy alongside apps/web. The plan is an OIDC provider here (staff sign-in for Bakvinnsla next to
 * the mTLS certificates, and later customers), sharing @arctictern/db with the website.
 */

const app = express();
const port = Number(process.env.PORT ?? 3100);

app.disable("x-powered-by");

app.get("/health", (_req, res) => {
    res.status(200).send("OK");
});

app.use((_req, res) => {
    res.status(404).json({ error: "not_found" });
});

app.listen(port, (err?: Error) => {
    if (err) {
        console.error(`Could not listen on port ${port}:`, err.message);
        process.exit(1);
    }
    console.log(`auth running at http://0.0.0.0:${port}`);
});
