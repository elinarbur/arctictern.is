// Staff portal behaviour. Loaded once in <head>; hx-boost swaps <body> on navigation, so everything here
// uses event delegation on `document` rather than binding to elements that get replaced.
(() => {
    "use strict";

    const closest = (target, selector) => (target instanceof Element ? target.closest(selector) : null);

    // ---- Component launcher (9-dot menu) -------------------------------------------------------

    const launcher = () => {
        const root = document.querySelector("[data-launcher]");
        if (!root) return null;
        return {
            root,
            button: root.querySelector("[data-launcher-button]"),
            panel: root.querySelector("[data-launcher-panel]"),
            scrim: root.querySelector("[data-launcher-scrim]"),
            search: root.querySelector("[data-launcher-search]"),
            items: [...root.querySelectorAll("[data-launcher-item]")],
            empty: root.querySelector("[data-launcher-empty]"),
        };
    };

    const filter_launcher = (l) => {
        const q = l.search.value.trim().toLowerCase();
        let shown = 0;
        for (const item of l.items) {
            const match = !q || item.dataset.launcherItem.includes(q);
            item.classList.toggle("hidden", !match);
            if (match) shown++;
        }
        l.empty.classList.toggle("hidden", shown > 0);
    };

    const set_launcher = (open) => {
        const l = launcher();
        if (!l) return;
        l.panel.dataset.open = String(open);
        l.button.setAttribute("aria-expanded", String(open));
        l.scrim.classList.toggle("hidden", !open);
        if (open) {
            l.search.value = "";
            filter_launcher(l);
            // Only with a mouse/trackpad: on phones focusing opens the keyboard and iOS zooms into the field.
            if (matchMedia("(hover: hover) and (pointer: fine)").matches) l.search.focus();
        }
    };

    const launcher_open = () => launcher()?.panel.dataset.open === "true";

    document.addEventListener("click", (e) => {
        if (closest(e.target, "[data-launcher-button]")) return set_launcher(!launcher_open());
        if (launcher_open() && (closest(e.target, "[data-launcher-scrim]") || !closest(e.target, "[data-launcher]"))) {
            set_launcher(false);
        }
    });

    document.addEventListener("input", (e) => {
        if (closest(e.target, "[data-launcher-search]")) filter_launcher(launcher());
    });

    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && launcher_open()) {
            set_launcher(false);
            launcher().button.focus();
        }
        // Enter in the launcher search opens the first matching component.
        if (e.key === "Enter" && closest(e.target, "[data-launcher-search]")) {
            const first = launcher()
                .items.find((i) => !i.classList.contains("hidden"))
                ?.querySelector("a");
            if (first) first.click();
        }
    });

    // Close the launcher when htmx navigates away (the new body brings a closed one anyway).
    document.addEventListener("htmx:beforeRequest", () => launcher_open() && set_launcher(false));

    // ---- Expandable table rows -------------------------------------------------------------------

    document.addEventListener("click", (e) => {
        const row = closest(e.target, "[data-expand-toggle]");
        // Let real links inside the row (e.g. to the payment link) work normally.
        if (!row || closest(e.target, "a")) return;
        const group = row.closest("[data-expandable]");
        const open = group.dataset.open !== "true";
        group.dataset.open = String(open);
        row.querySelector("[aria-expanded]")?.setAttribute("aria-expanded", String(open));
    });

    // ---- Copy buttons ----------------------------------------------------------------------------

    document.addEventListener("click", async (e) => {
        const el = closest(e.target, "[data-copy]");
        if (!el) return;
        const label = el.querySelector("[data-copy-label]");
        const original = label.textContent;
        try {
            await navigator.clipboard.writeText(el.dataset.copy);
            label.textContent = el.dataset.copied;
            setTimeout(() => (label.textContent = original), 1500);
        } catch {
            // Clipboard blocked: the URL field next to the button can still be selected and copied by hand.
        }
    });

    // ---- File inputs: show the chosen file's name ------------------------------------------------

    document.addEventListener("change", (e) => {
        const input = closest(e.target, "[data-file-input]");
        if (!input) return;
        const label = input.closest("label")?.querySelector("[data-file-name]");
        if (label && input.files?.[0]) {
            label.textContent = input.files[0].name;
            label.classList.remove("text-black/40");
        }
    });

    // ---- DCIM: EUI-64 ---------------------------------------------------------------------------

    /** RFC 5952 text form of eight 16-bit groups (same rules as src/dcim/ip.ts). */
    const format_v6 = (groups) => {
        let best = { start: -1, len: 0 };
        for (let i = 0; i < 8; ) {
            if (groups[i] !== 0) {
                i++;
                continue;
            }
            let j = i;
            while (j < 8 && groups[j] === 0) j++;
            if (j - i > best.len && j - i >= 2) best = { start: i, len: j - i };
            i = j;
        }
        const hex = groups.map((g) => g.toString(16));
        if (best.start < 0) return hex.join(":");
        return `${hex.slice(0, best.start).join(":")}::${hex.slice(best.start + best.len).join(":")}`;
    };

    /** Modified EUI-64: the /64's first four hextets plus the MAC with the U/L bit flipped and ff:fe inserted. */
    const eui64 = (net64, mac) => {
        const hex = String(mac).toLowerCase().replace(/[:\-.\s]/g, "");
        if (!net64 || !/^[0-9a-f]{12}$/.test(hex)) return null;
        const b = hex.match(/../g).map((h) => parseInt(h, 16));
        const iid = [b[0] ^ 0x02, b[1], b[2], 0xff, 0xfe, b[3], b[4], b[5]];
        const groups = [...net64.split(":").map((h) => parseInt(h, 16)), ...[0, 2, 4, 6].map((i) => (iid[i] << 8) | iid[i + 1])];
        return format_v6(groups);
    };

    // ---- DCIM: prefix page "add address" form ------------------------------------------------------

    const refresh_address_form = (form) => {
        const mode = form.querySelector('input[name="mode"]:checked')?.value ?? "manual";
        for (const el of form.querySelectorAll("[data-show-mode]")) el.classList.toggle("hidden", el.dataset.showMode !== mode);

        const vm = form.querySelector("[data-vm-select]");
        form.querySelector("[data-quick-vm]")?.classList.toggle("hidden", vm?.value !== "__new__");

        const mac = form.querySelector("[data-eui64-mac]");
        const out = form.querySelector("[data-eui64-out]");
        if (mac && out) {
            const ip = eui64(mac.dataset.net64, mac.value);
            out.textContent = ip ? `${out.dataset.becomes}: ${ip}` : "";
        }
    };

    // ---- DCIM: allocator rows (new VM form, VM page) -------------------------------------------------

    const refresh_alloc_row = (row) => {
        const option = row.querySelector("[data-alloc-prefix]").selectedOptions[0];
        const mode_select = row.querySelector("[data-alloc-mode]");
        const net64 = option?.dataset.net64 || "";

        // EUI-64 only for IPv6 /64s; fall back to "next free" if it was chosen for something else.
        const eui_option = mode_select.querySelector('option[value="eui64"]');
        eui_option.disabled = !net64;
        if (!net64 && mode_select.value === "eui64") mode_select.value = "next";

        const mode = mode_select.value;
        const value = row.querySelector("[data-alloc-value]");
        const label = row.querySelector("[data-alloc-value-label]");
        row.querySelector("[data-alloc-value-wrap]").classList.toggle("hidden", mode === "next");
        label.textContent = mode === "eui64" ? label.dataset.labelMac : label.dataset.labelAddress;
        value.placeholder = mode === "eui64" ? value.dataset.placeholderMac : option?.dataset.next || "";

        const preview = row.querySelector("[data-alloc-preview]");
        let text = "";
        if (option?.value && mode === "next") text = option.dataset.next ? `${preview.dataset.becomes}: ${option.dataset.next}` : preview.dataset.full;
        if (mode === "eui64") {
            const ip = eui64(net64, value.value);
            if (ip) text = `${preview.dataset.becomes}: ${ip}`;
        }
        preview.textContent = text;
    };

    const refresh_dcim = (root = document) => {
        root.querySelectorAll("[data-address-form]").forEach(refresh_address_form);
        root.querySelectorAll("[data-alloc-row]").forEach(refresh_alloc_row);
    };

    for (const type of ["input", "change"]) {
        document.addEventListener(type, (e) => {
            const form = closest(e.target, "[data-address-form]");
            if (form) refresh_address_form(form);
            const row = closest(e.target, "[data-alloc-row]");
            if (row) refresh_alloc_row(row);
        });
    }

    document.addEventListener("click", (e) => {
        const add = closest(e.target, "[data-alloc-add]");
        if (add) {
            const form = add.closest("[data-alloc-form]");
            const row = form.querySelector("[data-alloc-template]").content.firstElementChild.cloneNode(true);
            form.querySelector("[data-alloc-rows]").append(row);
            refresh_alloc_row(row);
            row.querySelector("[data-alloc-prefix]").focus();
            return;
        }
        const remove = closest(e.target, "[data-alloc-remove]");
        if (remove) remove.closest("[data-alloc-row]").remove();
    });

    // ---- Repeatable form rows (e.g. response headers) --------------------------------------------------

    document.addEventListener("click", (e) => {
        const add = closest(e.target, "[data-repeat-add]");
        if (add) {
            const root = add.closest("[data-repeater]");
            const row = root.querySelector("[data-repeat-template]").content.firstElementChild.cloneNode(true);
            root.querySelector("[data-repeat-rows]").append(row);
            row.querySelector("input")?.focus();
            return;
        }
        const remove = closest(e.target, "[data-repeat-remove]");
        if (remove) {
            const row = remove.closest("[data-repeat-row]");
            const rows = row.parentElement;
            row.remove();
            // Keep one (empty) row so there's always somewhere to type.
            if (!rows.children.length) rows.closest("[data-repeater]")?.querySelector("[data-repeat-add]")?.click();
        }
    });

    // ---- Fields shown only for a choice: <div data-show-if="contact_id=__new__"> ------------------------------
    // Shown when the form's field has that value, or when the form has no such field (nothing to choose from).

    const refresh_show_if = (form) => {
        for (const el of form.querySelectorAll("[data-show-if]")) {
            const [name, value] = el.dataset.showIf.split("=");
            const field = form.elements.namedItem(name);
            el.classList.toggle("hidden", !!field && field.value !== value);
        }
    };

    // ---- Invoices: customer defaults and live totals (same arithmetic as src/billing/money.ts) ------------

    const round = (x) => {
        const clean = Number(x.toFixed(6));
        return Math.sign(clean) * Math.round(Math.abs(clean));
    };

    /** "12.900" / "49,90" / "-5000" in major units -> minor units, or null. Mirrors parse_price. */
    const parse_price = (input, exponent) => {
        let s = String(input).trim().replace(/[\s ]/g, "");
        const negative = s.startsWith("-");
        if (negative) s = s.slice(1);
        s = s.replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", ".");
        if (!/^\d+(\.\d+)?$/.test(s)) return null;
        const [whole, fraction = ""] = s.split(".");
        if (fraction.length > exponent) return null;
        const amount = Number(whole) * 10 ** exponent + Number(fraction.padEnd(exponent, "0") || 0);
        return negative ? -amount : amount;
    };
    const parse_number = (input) => {
        const s = String(input).trim().replace(/\s|%/g, "").replace(",", ".");
        return s === "" || !/^-?\d+(\.\d+)?$/.test(s) ? null : Number(s);
    };

    const refresh_invoice_form = (form) => {
        const currency = form.querySelector("[data-invoice-currency]")?.value || "ISK";
        const exponent = JSON.parse(form.dataset.exponents || "{}")[currency] ?? 0;
        const fmt = new Intl.NumberFormat(form.dataset.locale, { style: "currency", currency, minimumFractionDigits: exponent, maximumFractionDigits: exponent });
        const show = (minor) => fmt.format(minor / 10 ** exponent);

        let excl = 0;
        let vat = 0;
        let complete = true;
        for (const line of form.querySelectorAll("[data-line]")) {
            const out = line.querySelector("[data-line-amount]");
            const quantity = parse_number(line.querySelector("[data-line-quantity]").value);
            const price = parse_price(line.querySelector("[data-line-price]").value, exponent);
            const rate = parse_number(line.querySelector("[data-line-vat]").value) ?? 0;
            const discount = parse_number(line.querySelector("[data-line-discount]").value || "0") ?? 0;
            if (quantity === null || price === null) {
                out.textContent = "";
                if (line.querySelector("[data-line-price]").value) complete = false;
                continue;
            }
            const net = round(quantity * price * (1 - discount / 100));
            const tax = round((net * rate) / 100);
            excl += net;
            vat += tax;
            out.textContent = show(net);
        }
        form.querySelector("[data-total-excl]").textContent = show(excl);
        form.querySelector("[data-total-vat]").textContent = show(vat);
        form.querySelector("[data-total-incl]").textContent = complete ? show(excl + vat) : "–";
    };

    /** New invoices: picking a customer (or changing the invoice date) applies the customer's terms. */
    const apply_customer_defaults = (form, changed) => {
        if (!("applyDefaults" in form.dataset)) return;
        const option = form.querySelector("[data-invoice-customer]").selectedOptions[0];
        if (!option?.value) return;
        const date = form.querySelector("[data-invoice-date]").value;
        if (date) {
            const plus = (days) => new Date(Date.parse(`${date}T00:00:00Z`) + Number(days) * 86400_000).toISOString().slice(0, 10);
            form.querySelector("[data-invoice-due]").value = plus(option.dataset.dueDays);
            form.querySelector("[data-invoice-final]").value = plus(option.dataset.finalDays);
        }
        if (changed === "customer") {
            form.querySelector("[data-invoice-currency]").value = option.dataset.currency;
            form.querySelector("[data-invoice-claim]").checked = option.dataset.claim === "1";
        }
    };

    for (const type of ["input", "change"]) {
        document.addEventListener(type, (e) => {
            const form_el = e.target instanceof Element ? e.target.closest("form") : null;
            if (form_el?.querySelector("[data-show-if]")) refresh_show_if(form_el);
            const form = closest(e.target, "[data-invoice-form]");
            if (!form) return;
            if (type === "change" && closest(e.target, "[data-invoice-customer]")) apply_customer_defaults(form, "customer");
            if (type === "change" && closest(e.target, "[data-invoice-date]")) apply_customer_defaults(form, "date");
            refresh_invoice_form(form);
        });
    }
    // After the repeater adds or removes a line (that listener is registered above, so it has run already).
    document.addEventListener("click", (e) => {
        if (closest(e.target, "[data-repeat-add], [data-repeat-remove]")) document.querySelectorAll("[data-invoice-form]").forEach(refresh_invoice_form);
    });

    const refresh_billing = () => {
        document.querySelectorAll("form").forEach((f) => f.querySelector("[data-show-if]") && refresh_show_if(f));
        document.querySelectorAll("[data-invoice-form]").forEach(refresh_invoice_form);
    };

    // ---- Webhooks: live requests over server-sent events ----------------------------------------------

    let stream = null;

    const set_stream_status = (live) => {
        const status = document.querySelector("[data-sse-status]");
        if (!status) return;
        status.querySelector("[data-sse-text]").textContent = live ? status.dataset.live : status.dataset.reconnecting;
        const dot = status.querySelector("[data-sse-dot]");
        dot.classList.toggle("bg-green-500", live);
        dot.classList.toggle("animate-pulse", live);
        dot.classList.toggle("bg-gray-300", !live);
    };

    /** (Re)connects to the stream of the request list on this page, if there is one; closes any old stream. */
    const connect_stream = () => {
        // Only lists that have a stream (a turned-off webhook's list has none).
        const list = document.querySelector("[data-request-list][data-sse-url]");
        if (stream && stream.url !== new URL(list?.dataset.sseUrl ?? "", location.href).href) {
            stream.close();
            stream = null;
        }
        if (!list || stream) return;

        stream = new EventSource(list.dataset.sseUrl);
        stream.addEventListener("open", () => set_stream_status(true));
        stream.addEventListener("error", () => set_stream_status(false));
        stream.addEventListener("request", (e) => {
            const target = document.querySelector("[data-request-list]");
            if (!target) return;

            const template = document.createElement("template");
            template.innerHTML = e.data.trim();
            const row = template.content.firstElementChild;
            if (!row) return;

            // Highlight briefly so new arrivals stand out, then fade back.
            row.classList.add("bg-yellow-100", "transition-colors", "duration-1000");
            target.prepend(row);
            setTimeout(() => row.classList.remove("bg-yellow-100"), 1500);

            const keep = Number(target.dataset.keep) || 200;
            while (target.children.length > keep) target.lastElementChild.remove();

            document.querySelector("[data-requests-empty]")?.classList.add("hidden");
            const count = document.querySelector("[data-request-count]");
            if (count) count.textContent = String(target.children.length);
        });
    };

    window.addEventListener("pagehide", () => {
        stream?.close();
        stream = null;
    });

    // Initial state on load, and again after every hx-boost navigation.
    document.addEventListener("DOMContentLoaded", () => {
        refresh_dcim();
        refresh_billing();
        connect_stream();
    });
    document.addEventListener("htmx:afterSettle", () => {
        refresh_dcim();
        refresh_billing();
        connect_stream();
    });
})();
