// Bakvinnsla → Verkfærakassi → Leyndarmál, sharing a secret (views/portal/links/secret-new.ejs, secret.ejs).
//
// The secret is encrypted here with a new random AES-256-GCM key; only the ciphertext, base64url(iv | ciphertext),
// is posted. The key goes into sessionStorage under a random ref, the server redirects to the new link's page with
// ?lykill=<ref>, and that page puts the key after the "#" of the link it shows, then forgets it. So the key is
// never sent to the server, and once that page is left the link can't be shown again.
(() => {
    const STORE = "arctictern.share-key.";

    const b64u = (bytes) => {
        let s = "";
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    };
    const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

    // Capture phase: before htmx's boosted-form handler, which then sees the second, prepared submit.
    document.addEventListener(
        "submit",
        async (e) => {
            const form = e.target.closest?.("form[data-secret-share-form]");
            if (!form || form.dataset.ready) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            const area = form.querySelector("[data-secret-plain]");
            const field = (n) => form.querySelector(`[name="${n}"]`);
            if (area.value) {
                const key = crypto.getRandomValues(new Uint8Array(32));
                const iv = crypto.getRandomValues(new Uint8Array(12));
                const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
                const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, k, new TextEncoder().encode(area.value)));
                const out = new Uint8Array(12 + ct.length);
                out.set(iv);
                out.set(ct, 12);
                const ref = hex(crypto.getRandomValues(new Uint8Array(12)));
                sessionStorage.setItem(STORE + ref, b64u(key));
                field("ciphertext").value = b64u(out);
                field("share_ref").value = ref;
                // Out of the page (and so out of any history snapshot) before it's submitted.
                area.value = "";
            }
            form.dataset.ready = "1";
            // The browser ignores requestSubmit() until the first submit event ends. Chromium can finish the encryption before that.
            await new Promise((resolve) => setTimeout(resolve));
            form.requestSubmit(form.querySelector('button[type="submit"]') ?? undefined);
        },
        true,
    );

    // The new link's page: the link with its key, once.
    const fill = () => {
        for (const block of document.querySelectorAll("[data-share-link]")) {
            if (block.dataset.filled) continue;
            block.dataset.filled = "1";
            const key = sessionStorage.getItem(STORE + block.dataset.shareRef);
            const missing = block.querySelector("[data-share-missing]");
            if (!key) {
                missing?.removeAttribute("hidden");
                continue;
            }
            sessionStorage.removeItem(STORE + block.dataset.shareRef);
            const url = `${block.dataset.shareLink}#${key}`;
            const area = block.querySelector("textarea");
            area.value = url;
            // The Icelandic and the English link, each with the key.
            for (const b of block.querySelectorAll("[data-copy]")) b.setAttribute("data-copy", `${b.getAttribute("data-copy")}#${key}`);
            block.querySelector("[data-share-ready]")?.removeAttribute("hidden");
            // Don't leave the ref in the address bar: reloading wouldn't find the key anyway.
            history.replaceState(history.state, "", location.pathname);
        }
    };
    document.addEventListener("DOMContentLoaded", fill);
    document.addEventListener("htmx:afterSettle", fill);
})();
