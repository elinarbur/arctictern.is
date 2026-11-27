// Checkout page (views/pay/checkout.ejs). Talks to src/payments/checkout.ts.
//
//   load:    POST {base}/3ds/jwt  -> Cardinal.setup("init")  -> payments.setupComplete gives a sessionId
//   submit:  verifone.js encrypts the card in the browser (we never see the PAN)
//            POST {base}/pay      -> paid | challenge | error
//   challenge: Cardinal.continue("cca") -> payments.validated gives a JWT
//            POST {base}/complete -> paid | error
//
// Raw card fields have no name attributes and are never sent anywhere except through verifone.js encryption.
(() => {
    "use strict";

    const config = JSON.parse(document.getElementById("checkout_config").textContent);
    const { errors } = config.strings;

    const form = document.getElementById("checkout");
    const $ = (id) => document.getElementById(id);
    const fields = {
        email: $("email"),
        card_number: $("card_number"),
        expiry: $("expiry"),
        cvc: $("cvc"),
        name: $("name"),
        address: $("address"),
        postal_code: $("postal_code"),
        city: $("city"),
        country: $("country"),
    };
    const button = $("pay_button");
    const error_box = $("checkout_error");
    const brand_icons = $("card_brand").querySelectorAll("[data-brand-icon]");

    // ---- Card number helpers -----------------------------------------------------------------

    const digits = (s) => s.replace(/\D/g, "");

    const brand_of = (pan) => {
        if (/^4/.test(pan)) return "visa";
        if (/^(5[1-5]|2(2[2-9][1-9]|2[3-9]|[3-6]|7[01]|720))/.test(pan)) return "mastercard";
        if (/^3[47]/.test(pan)) return "amex";
        if (/^(5018|5020|5038|56|57|58|6304|6759|676[1-3])/.test(pan)) return "maestro";
        if (/^(36|30[0-5]|3095|38|39)/.test(pan)) return "diners";
        if (/^(6011|65|64[4-9]|622)/.test(pan)) return "discover";
        if (/^35(2[89]|[3-8])/.test(pan)) return "jcb";
        return null;
    };

    const luhn = (pan) => {
        let sum = 0;
        for (let i = 0; i < pan.length; i++) {
            let d = +pan[pan.length - 1 - i];
            if (i % 2 === 1) {
                d *= 2;
                if (d > 9) d -= 9;
            }
            sum += d;
        }
        return sum % 10 === 0;
    };

    const format_pan = (pan) =>
        brand_of(pan) === "amex"
            ? [pan.slice(0, 4), pan.slice(4, 10), pan.slice(10, 15)].filter(Boolean).join(" ")
            : pan.slice(0, 19).replace(/(\d{4})(?=\d)/g, "$1 ");

    // ---- Input formatting --------------------------------------------------------------------

    fields.card_number.addEventListener("input", () => {
        const pan = digits(fields.card_number.value).slice(0, 19);
        fields.card_number.value = format_pan(pan);

        const brand = brand_of(pan);
        // Logo for the brands we show as accepted, "?" for anything else (or nothing typed yet).
        const icon = brand === "visa" || brand === "mastercard" ? brand : "unknown";
        for (const el of brand_icons) el.classList.toggle("hidden", el.dataset.brandIcon !== icon);
        fields.cvc.maxLength = brand === "amex" ? 4 : 3;

        process_bin(pan);
    });

    fields.expiry.addEventListener("input", (e) => {
        let d = digits(fields.expiry.value).slice(0, 4);
        if (d.length === 1 && +d > 1) d = "0" + d; // "4" -> "04"
        const deleting = e.inputType && e.inputType.startsWith("delete");
        fields.expiry.value = d.length > 2 || (d.length === 2 && !deleting) ? `${d.slice(0, 2)} / ${d.slice(2)}` : d;
    });

    fields.cvc.addEventListener("input", () => {
        fields.cvc.value = digits(fields.cvc.value).slice(0, 4);
    });

    // ---- Validation --------------------------------------------------------------------------

    const set_error = (key, message) => {
        const el = fields[key];
        const msg = form.querySelector(`[data-error-for="${key}"]`);
        const hint = form.querySelector(`[data-hint="${key}"]`);
        el.setAttribute("aria-invalid", message ? "true" : "false");
        if (msg) {
            msg.textContent = message || "";
            msg.classList.toggle("hidden", !message);
        }
        if (hint) hint.classList.toggle("hidden", !!message);
    };

    const read_expiry = () => {
        const d = digits(fields.expiry.value);
        if (d.length !== 4) return null;
        const month = +d.slice(0, 2);
        const year = 2000 + +d.slice(2);
        if (month < 1 || month > 12) return null;
        return { month: d.slice(0, 2), year2: d.slice(2), month_n: month, year };
    };

    const validate = () => {
        const problems = {};
        const pan = digits(fields.card_number.value);
        const expiry = read_expiry();
        const cvc = fields.cvc.value;

        if (!fields.email.value.trim()) problems.email = errors.required;
        else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email.value.trim())) problems.email = errors.email;

        if (!pan) problems.card_number = errors.required;
        else if (pan.length < 12 || !luhn(pan)) problems.card_number = errors.card_number;

        if (!fields.expiry.value) problems.expiry = errors.required;
        else if (!expiry) problems.expiry = errors.expiry;
        else {
            const now = new Date();
            if (expiry.year < now.getFullYear() || (expiry.year === now.getFullYear() && expiry.month_n < now.getMonth() + 1)) {
                problems.expiry = errors.expired;
            }
        }

        if (!cvc) problems.cvc = errors.required;
        else if (cvc.length !== (brand_of(pan) === "amex" ? 4 : 3)) problems.cvc = errors.cvc;

        for (const key of ["name", "address", "city", "country"]) {
            if (!fields[key].value.trim()) problems[key] = errors.required;
        }

        for (const key of Object.keys(fields)) set_error(key, problems[key]);

        const first = Object.keys(fields).find((k) => problems[k]);
        if (first) fields[first].focus();

        return !first;
    };

    // Clear a field's error as soon as it's edited.
    for (const [key, el] of Object.entries(fields)) {
        el.addEventListener("input", () => el.getAttribute("aria-invalid") === "true" && set_error(key, null));
    }

    // ---- UI state ----------------------------------------------------------------------------

    const busy = (label) => {
        button.disabled = !!label;
        button.querySelector("[data-label]").textContent = label || config.pay_label;
        button.querySelector('[data-icon="lock"]').classList.toggle("hidden", !!label);
        button.querySelector('[data-icon="spinner"]').classList.toggle("hidden", !label);
        for (const el of Object.values(fields)) el.readOnly = !!label;
    };

    const show_error = (key) => {
        error_box.textContent = errors[key] || errors.generic;
        error_box.classList.toggle("hidden", !key);
        if (key) error_box.scrollIntoView({ behavior: "smooth", block: "nearest" });
    };

    const post = async (path, body) => {
        const res = await fetch(`${config.base}/${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify(body || {}),
            credentials: "same-origin",
        });
        try {
            return await res.json();
        } catch {
            return { next: "error", error: "generic" };
        }
    };

    // ---- Cardinal (3-D Secure) ---------------------------------------------------------------

    let cardinal_session = null; // Promise<sessionId>
    let on_validated = null; // resolves the pending challenge

    const wait_for = (test, timeout = 15000) =>
        new Promise((resolve, reject) => {
            const started = Date.now();
            (function poll() {
                if (test()) return resolve();
                if (Date.now() - started > timeout) return reject(new Error("script load timeout"));
                setTimeout(poll, 50);
            })();
        });

    let setup_called = false;

    const init_cardinal = () => {
        cardinal_session = (async () => {
            const { jwt } = await post("3ds/jwt");
            if (!jwt) {
                // Nothing reached Cardinal yet, so the next submit can simply try again.
                cardinal_session = null;
                throw new Error("no jwt");
            }

            await wait_for(() => window.Cardinal);
            const Cardinal = window.Cardinal;

            Cardinal.configure({
                logging: { level: "off" },
                timeout: 8000,
                maxRequestRetries: 2,
                payment: { view: "modal", framework: "cardinal", displayLoading: true, displayExitButton: true },
            });

            Cardinal.on("payments.validated", (data, result_jwt) => {
                if (on_validated) on_validated({ data, jwt: result_jwt });
                on_validated = null;
            });

            return new Promise((resolve, reject) => {
                Cardinal.on("payments.setupComplete", (setup) => resolve(setup.sessionId));
                setup_called = true;
                Cardinal.setup("init", { jwt });
                setTimeout(() => reject(new Error("Cardinal setup timeout")), 20000);
            });
        })();

        // Keep the rejection around for submit to report, but don't log it as unhandled on page load.
        cardinal_session.catch(() => {});
    };

    // Cardinal wants the BIN as early as possible for device data collection on the right issuer.
    let last_bin = null;
    let bin_promise = Promise.resolve();
    const process_bin = (pan) => {
        if (config.demo || pan.length < 9) return;
        const bin = pan.slice(0, 9);
        if (bin === last_bin) return;
        last_bin = bin;
        bin_promise = (cardinal_session || Promise.reject())
            .then(() => window.Cardinal.trigger("bin.process", bin))
            .catch(() => {});
    };

    // ---- Submit ------------------------------------------------------------------------------

    const browser_info = () => ({
        language: navigator.language,
        color_depth: screen.colorDepth,
        screen_height: screen.height,
        screen_width: screen.width,
        time_zone: new Date().getTimezoneOffset(),
    });

    const encrypt_card = async () => {
        await wait_for(() => window.verifone);
        const expiry = read_expiry();
        const card = {
            cardNumber: digits(fields.card_number.value),
            expiryMonth: expiry.month,
            expiryYear: expiry.year2,
            cvv: fields.cvc.value,
        };
        // Resolves to the encrypted card as a base64 string. expiryYear is 2 digits ("28").
        const encrypted = await window.verifone.encryptCard(card, config.card_capture_key);
        if (typeof encrypted !== "string" || !encrypted) throw new Error("card encryption failed");
        return encrypted;
    };

    const finish = (result) => {
        if (result.next === "paid") {
            // The server now renders the payable as paid.
            window.location.replace(window.location.pathname);
            return true;
        }

        if (result.next === "error" && result.error === "validation" && Array.isArray(result.fields)) {
            for (const key of result.fields) if (fields[key]) set_error(key, errors.required);
        }

        busy(null);
        show_error(result.error || "generic");
        return false;
    };

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        show_error(null);
        if (!validate()) return;

        if (config.demo) {
            busy(config.strings.processing);
            setTimeout(() => finish({ next: "error", error: "generic" }), 1200);
            return;
        }

        busy(config.strings.processing);

        if (!cardinal_session && !setup_called) init_cardinal();

        try {
            const [session_id, encrypted_card] = await Promise.all([cardinal_session, encrypt_card(), bin_promise]);

            const customer = {
                email: fields.email.value.trim(),
                name: fields.name.value.trim(),
                address: fields.address.value.trim(),
                postal_code: fields.postal_code.value.trim(),
                city: fields.city.value.trim(),
                country: fields.country.value,
            };

            const result = await post("pay", { ...customer, encrypted_card, device_info_id: session_id, browser: browser_info() });

            if (result.next !== "challenge") {
                finish(result);
                return;
            }

            busy(config.strings.authenticating);

            const validated = new Promise((resolve) => (on_validated = resolve));
            window.Cardinal.continue(
                "cca",
                { AcsUrl: result.acs_url, Payload: result.payload },
                { OrderDetails: { TransactionId: result.transaction_id } },
            );
            const { jwt } = await validated;

            busy(config.strings.processing);
            finish(await post("complete", { payment_id: result.payment_id, jwt: jwt || "", encrypted_card }));
        } catch (err) {
            console.error(err);
            finish({ next: "error", error: "generic" });
        }
    });

    if (!config.demo) init_cardinal();
})();
