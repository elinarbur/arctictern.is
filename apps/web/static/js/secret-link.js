// Secret links (/leyndarmal/<token>, in English /secret/<token>; views/links/secret.ejs; endpoints in src/links/secret-public.ts).
//
// REQUEST: the secret is encrypted with openpgp.js to the link's public key and only the OpenPGP message is
// posted. (Without JavaScript the form posts the plain text, and the server encrypts it on arrival.)
//
// SHARE: the ciphertext is AES-256-GCM, base64url(iv | ciphertext), and the key is in the link after "#", which
// browsers never send. "Open" takes one view from the server and decrypts here.
(() => {
    const hash = location.hash;

    // The key has to survive a language switch and the password form's redirect.
    if (hash) {
        for (const a of document.querySelectorAll("[data-keep-hash]")) a.href = a.getAttribute("href").split("#")[0] + hash;
        for (const f of document.querySelectorAll("[data-keep-hash-form]")) f.action = f.getAttribute("action").split("#")[0] + hash;
    }

    const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

    // ---- REQUEST ----------------------------------------------------------------------------------
    const form = document.querySelector("[data-secret-request]");
    if (form) {
        const cfg = JSON.parse(document.getElementById("secret_config").textContent);
        const error = form.querySelector("[data-error]");
        const button = form.querySelector("button[type=submit]");
        const label = button.textContent;
        form.addEventListener("submit", async (e) => {
            if (form.dataset.encrypted) return;
            e.preventDefault();
            const area = form.elements.secret;
            if (!area.value.trim()) {
                // The server says what's wrong, in the page's language.
                form.dataset.encrypted = "1";
                return form.submit();
            }
            button.disabled = true;
            button.textContent = button.dataset.sending;
            try {
                const openpgp = await import("/public/static/vendor/openpgp.min.mjs");
                const key = await openpgp.readKey({ armoredKey: cfg.public_key });
                const message = await openpgp.encrypt({ message: await openpgp.createMessage({ text: area.value }), encryptionKeys: key });
                form.elements.message.value = message;
                // The plain text is never sent.
                area.removeAttribute("name");
                area.value = "";
                form.dataset.encrypted = "1";
                form.submit();
            } catch (err) {
                error.textContent = String(err?.message || err);
                button.disabled = false;
                button.textContent = label;
            }
        });
    }

    // ---- SHARE ------------------------------------------------------------------------------------
    const share = document.querySelector("[data-secret-share]");
    if (share) {
        const error = share.querySelector("[data-error]");
        const button = share.querySelector("[data-open]");
        let raw_key = null;
        try {
            raw_key = hash.length > 1 ? b64u(hash.slice(1)) : null;
        } catch {}
        if (!raw_key || raw_key.length !== 32) {
            // Without the key, opening would only use up a view.
            error.textContent = share.querySelector("[data-error]").dataset.noKey;
            button.disabled = true;
        }

        button.addEventListener("click", async () => {
            const label = button.textContent;
            button.disabled = true;
            button.textContent = button.dataset.opening;
            error.textContent = "";
            try {
                const r = await fetch(share.dataset.openUrl, { method: "POST", headers: { accept: "application/json" }, credentials: "same-origin" });
                const body = await r.json().catch(() => ({}));
                if (!r.ok) throw new Error(body.message || `HTTP ${r.status}`);
                let text;
                try {
                    const data = b64u(body.ciphertext);
                    const key = await crypto.subtle.importKey("raw", raw_key, "AES-GCM", false, ["decrypt"]);
                    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.slice(0, 12) }, key, data.slice(12));
                    text = new TextDecoder().decode(plain);
                } catch {
                    throw new Error(error.dataset.badKey);
                }
                share.querySelector("[data-before]").hidden = true;
                const after = share.querySelector("[data-after]");
                after.hidden = false;
                after.querySelector("textarea").value = text;
                after.querySelector("[data-after-note]").textContent = body.note || "";
                // Nothing left to open: the key needn't stay in the address bar (or the history).
                if (!body.views_left) history.replaceState(null, "", location.pathname);
            } catch (err) {
                error.textContent = String(err.message || err);
                button.disabled = false;
                button.textContent = label;
            }
        });

        const copy = share.querySelector("[data-copy]");
        copy?.addEventListener("click", async () => {
            const area = share.querySelector("[data-after] textarea");
            try {
                await navigator.clipboard.writeText(area.value);
            } catch {
                area.select();
                document.execCommand("copy");
            }
            const label = copy.textContent;
            copy.textContent = copy.dataset.copied;
            setTimeout(() => (copy.textContent = label), 1500);
        });
    }
})();
