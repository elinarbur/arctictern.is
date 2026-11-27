/**
 * Calls the Arctic Tern API, signing the request the way src/api/auth.ts expects. Also a reference for writing
 * clients in other languages.
 *
 *   pnpm api:request --cert client.pem --key client.key https://arctictern.is/api/whoami          (signed request)
 *   pnpm api:request --token <attribute certificate> https://arctictern.is/api/whoami             (bearer)
 *   pnpm api:request --mtls --cert client.pem --key client.key https://mtls.arctictern.is/api/whoami
 *   … --method POST --data '{"x":1}' …
 *
 * Add --insecure to skip checking the server's TLS certificate (local development with the dev CA).
 */
import { createSignedData, encodeCert, signerFromPem } from "@arctictern/x509";
import { canonical_request } from "@/src/api/auth";
import { readFileSync } from "fs";
import https from "https";
import http from "http";
import { parseArgs } from "util";

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        cert: { type: "string" },
        key: { type: "string" },
        token: { type: "string" },
        mtls: { type: "boolean", default: false },
        method: { type: "string", default: "GET" },
        data: { type: "string" },
        insecure: { type: "boolean", default: false },
    },
});

const fail = (msg: string): never => {
    console.error(msg);
    process.exit(2);
};

(async () => {
    const url = new URL(positionals[0] ?? fail("Give the URL, e.g. https://arctictern.is/api/whoami"));
    const body = Buffer.from(values.data ?? "", "utf8");
    const method = values.method!.toUpperCase();
    const headers: Record<string, string> = {};
    if (body.length) headers["Content-Type"] = "application/json";

    let tls: { cert?: string; key?: string } = {};
    if (values.token) {
        headers.Authorization = `x509 ${values.token}`;
    } else {
        if (!values.cert || !values.key) fail("Give --cert and --key (or --token)");
        const cert = readFileSync(values.cert!, "utf8");
        const key = readFileSync(values.key!, "utf8");
        if (values.mtls) {
            tls = { cert, key };
        } else {
            const signer = await signerFromPem(cert, key);
            const content = canonical_request(method, url.pathname + url.search, url.host, body);
            const der = await createSignedData({ signer, content, detached: true });
            headers.Authorization = `x509 ${encodeCert(der)}`;
        }
    }

    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(
        url,
        { method, headers: { ...headers, "Content-Length": String(body.length) }, ...tls, rejectUnauthorized: !values.insecure },
        (res) => {
            let out = "";
            res.on("data", (c) => (out += c));
            res.on("end", () => {
                console.log(`HTTP ${res.statusCode}`);
                try {
                    console.log(JSON.stringify(JSON.parse(out), null, 2));
                } catch {
                    console.log(out);
                }
                process.exit(res.statusCode && res.statusCode < 400 ? 0 : 1);
            });
        },
    );
    req.on("error", (e) => fail(String(e)));
    req.end(body);
})();
