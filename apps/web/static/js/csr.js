// Making a key and a certificate signing request (PKCS#10) in the browser, with WebCrypto, so a key issued in
// Bakvinnsla never has to exist on the server. Used by Stillingar → API lyklar → Nýr lykill ("Búa til í vafranum"):
//
//   <form data-browser-key>                            on submit with key_source=browser: makes the key and the
//                                                      CSR (into input[name=browser_csr]), keeps the private key in
//                                                      sessionStorage under a random ref (input[name=browser_key_ref])
//   <textarea data-browser-key-fill="ref">             on the page after issuing: the private key, taken out of
//                                                      sessionStorage (and removed from it)
//
// No library: the DER here is the few structures a CSR needs.
(() => {
    const enc = new TextEncoder();

    // ---- DER ----------------------------------------------------------------------------------------------
    const concat = (...parts) => {
        const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let i = 0;
        for (const p of parts) (out.set(p, i), (i += p.length));
        return out;
    };
    const len = (n) => {
        if (n < 0x80) return Uint8Array.of(n);
        const bytes = [];
        for (; n > 0; n >>= 8) bytes.unshift(n & 0xff);
        return Uint8Array.of(0x80 | bytes.length, ...bytes);
    };
    const tlv = (tag, ...content) => {
        const body = concat(...content);
        return concat(Uint8Array.of(tag), len(body.length), body);
    };
    const seq = (...c) => tlv(0x30, ...c);
    const set = (...c) => tlv(0x31, ...c);
    const oid = (dotted) => {
        const [a, b, ...rest] = dotted.split(".").map(Number);
        const out = [40 * a + b];
        for (let n of rest) {
            const chunk = [n & 0x7f];
            while ((n = Math.floor(n / 128)) > 0) chunk.unshift(0x80 | (n & 0x7f));
            out.push(...chunk);
        }
        return tlv(0x06, Uint8Array.from(out));
    };
    const NULL = Uint8Array.of(0x05, 0x00);
    const integer = (bytes) => {
        let i = 0;
        while (i < bytes.length - 1 && bytes[i] === 0 && !(bytes[i + 1] & 0x80)) i++;
        const b = bytes.slice(i);
        return tlv(0x02, b[0] & 0x80 ? concat(Uint8Array.of(0), b) : b);
    };
    const bitString = (bytes) => tlv(0x03, Uint8Array.of(0), bytes);

    // ---- Names ----------------------------------------------------------------------------------------------
    const ATTR = { CN: "2.5.4.3", C: "2.5.4.6", L: "2.5.4.7", ST: "2.5.4.8", O: "2.5.4.10", OU: "2.5.4.11" };

    /** [["CN", "x"], ["O", "y"], ...] in the order of the DN string, which is the order they're encoded in
     *  (how @peculiar/x509 and the rest of the API read and write names). */
    const name = (attrs) =>
        seq(
            ...attrs
                .map(([type, value]) => set(seq(oid(ATTR[type]), type === "C" ? tlv(0x13, enc.encode(value)) : tlv(0x0c, enc.encode(value))))),
        );

    // ---- Keys -----------------------------------------------------------------------------------------------
    const KEYS = {
        "ec-p256": { gen: { name: "ECDSA", namedCurve: "P-256" }, sign: { name: "ECDSA", hash: "SHA-256" }, alg: seq(oid("1.2.840.10045.4.3.2")), ec: 32 },
        "ec-p384": { gen: { name: "ECDSA", namedCurve: "P-384" }, sign: { name: "ECDSA", hash: "SHA-384" }, alg: seq(oid("1.2.840.10045.4.3.3")), ec: 48 },
        ed25519: { gen: { name: "Ed25519" }, sign: { name: "Ed25519" }, alg: seq(oid("1.3.101.112")) },
        "rsa-2048": {
            gen: { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" },
            sign: { name: "RSASSA-PKCS1-v1_5" },
            alg: seq(oid("1.2.840.113549.1.1.11"), NULL),
        },
        "rsa-4096": {
            gen: { name: "RSASSA-PKCS1-v1_5", modulusLength: 4096, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" },
            sign: { name: "RSASSA-PKCS1-v1_5" },
            alg: seq(oid("1.2.840.113549.1.1.11"), NULL),
        },
    };

    const pem = (label, bytes) => {
        let bin = "";
        for (const b of bytes) bin += String.fromCharCode(b);
        return `-----BEGIN ${label}-----\n${btoa(bin).match(/.{1,64}/g).join("\n")}\n-----END ${label}-----\n`;
    };

    /** A new key of `type` and a CSR for it: { csr, privateKey } as PEM. */
    const makeKeyAndCsr = async (type, attrs) => {
        const k = KEYS[type];
        if (!k) throw new Error(`Unknown key type ${type}`);
        const keys = await crypto.subtle.generateKey(k.gen, true, ["sign", "verify"]);
        const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey));
        // CertificationRequestInfo: version 0, subject, SPKI, attributes [0] (none)
        const info = seq(tlv(0x02, Uint8Array.of(0)), name(attrs), spki, Uint8Array.of(0xa0, 0x00));
        let sig = new Uint8Array(await crypto.subtle.sign(k.sign, keys.privateKey, info));
        // WebCrypto's ECDSA signature is r || s; X.509 wants SEQUENCE { INTEGER r, INTEGER s }.
        if (k.ec) sig = seq(integer(sig.slice(0, k.ec)), integer(sig.slice(k.ec)));
        const csr = seq(info, k.alg, bitString(sig));
        const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keys.privateKey));
        return { csr: pem("CERTIFICATE REQUEST", csr), privateKey: pem("PRIVATE KEY", pkcs8) };
    };
    window.ArcticCsr = { makeKeyAndCsr };

    // ---- The new key form -----------------------------------------------------------------------------------
    const STORE = "arctictern.browser-key.";
    const field = (form, n) => form.querySelector(`[name="${n}"]`);

    // Capture phase: runs before htmx's boosted-form handler, which then sees the second, prepared submit.
    document.addEventListener(
        "submit",
        async (e) => {
            const form = e.target.closest?.("form[data-browser-key]");
            if (!form || form.dataset.browserKeyReady) return;
            if (form.querySelector('[name="kind"]:checked')?.value !== "CLIENT_CERTIFICATE") return;
            if (form.querySelector('[name="key_source"]:checked')?.value !== "browser") return;
            e.preventDefault();
            e.stopImmediatePropagation();
            const status = form.querySelector("[data-browser-key-status]");
            const button = form.querySelector('button[type="submit"]');
            if (button) button.disabled = true;
            try {
                const value = (n) => (field(form, n)?.value ?? "").trim();
                const cn = value("dn_cn") || value("name") || "api";
                const attrs = [["CN", cn], ["OU", value("dn_ou")], ["O", value("dn_o")], ["L", value("dn_l")], ["ST", value("dn_st")], ["C", value("dn_c").toUpperCase()]].filter(([, v]) => v);
                const { csr, privateKey } = await makeKeyAndCsr(value("key_type") || "ec-p256", attrs);
                const ref = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
                sessionStorage.setItem(STORE + ref, privateKey);
                field(form, "browser_csr").value = csr;
                field(form, "browser_key_ref").value = ref;
                form.dataset.browserKeyReady = "1";
                if (button) button.disabled = false;
                form.requestSubmit(button ?? undefined);
            } catch (err) {
                if (button) button.disabled = false;
                if (status) {
                    status.textContent = `${status.dataset.failed} (${err?.message ?? err})`;
                    status.hidden = false;
                }
            }
        },
        true,
    );

    // ---- After issuing: hand over the key ---------------------------------------------------------------------
    const fill = () => {
        for (const area of document.querySelectorAll("textarea[data-browser-key-fill]")) {
            const key = STORE + area.dataset.browserKeyFill;
            const value = sessionStorage.getItem(key);
            if (value) {
                area.value = value;
                area.closest("[data-browser-key-block]")?.querySelector("[data-copy]")?.setAttribute("data-copy", value);
                sessionStorage.removeItem(key);
            } else if (!area.value) {
                area.closest("[data-browser-key-block]")?.querySelector("[data-browser-key-missing]")?.removeAttribute("hidden");
            }
        }
    };
    document.addEventListener("DOMContentLoaded", fill);
    document.addEventListener("htmx:afterSettle", fill);
})();
