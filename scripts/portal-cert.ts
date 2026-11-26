/**
 * Issue a staff client certificate from the DEVELOPMENT portal CA (refuses to run in production).
 *
 *   pnpm portal:cert --name "Kría Elínarbur" --email kria@arctictern.is
 *
 * Import the .p12 into your browser / OS (double-click it on Windows and macOS) with the printed password,
 * and trust .dev-ca/ca.crt to get rid of the HTTPS warning on the portal port.
 */
import { issue_client_cert } from "@/src/portal/auth/dev-ca";
import { parseArgs } from "util";

const { values } = parseArgs({
    options: { name: { type: "string" }, email: { type: "string" }, days: { type: "string" } },
});

if (!values.name) {
    console.error('Usage: pnpm portal:cert --name "Full Name" [--email name@arctictern.is] [--days 365]');
    process.exit(1);
}

const result = issue_client_cert({
    name: values.name,
    email: values.email,
    days: values.days ? Number(values.days) : undefined,
});

console.log(`Certificate:  ${result.path}`);
console.log(`Password:     ${result.password}`);
console.log(`Valid until:  ${result.valid_to.toISOString().slice(0, 10)}`);
console.log(`SHA-256:      ${result.fingerprint.match(/../g)!.join(":").toUpperCase()}`);
console.log(`CA to trust:  ${result.ca_path}`);
