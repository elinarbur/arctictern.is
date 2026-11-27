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

    /**
     * Content fetched into an expandable row (<div data-lazy-src="…">): loaded once, as soon as the row is hovered
     * or focused, so it's usually there by the time the row is opened (on touch screens: when it's opened).
     */
    const load_lazy = (group) => {
        const el = group?.querySelector("[data-lazy-src]");
        if (!el || el.dataset.loaded || !window.htmx) return;
        el.dataset.loaded = "1";
        htmx.ajax("GET", el.dataset.lazySrc, { target: el, swap: "innerHTML" }).catch(() => delete el.dataset.loaded);
    };

    const set_expanded = (group, open) => {
        group.dataset.open = String(open);
        group.querySelector("[data-expand-toggle] [aria-expanded]")?.setAttribute("aria-expanded", String(open));
        if (open) load_lazy(group);
    };

    document.addEventListener("click", (e) => {
        const row = closest(e.target, "[data-expand-toggle]");
        // Let real links inside the row (e.g. to the payment link) work normally.
        if (!row || closest(e.target, "a")) return;
        const group = row.closest("[data-expandable]");
        set_expanded(group, group.dataset.open !== "true");
    });

    document.addEventListener("pointerover", (e) => load_lazy(closest(e.target, "[data-expandable]")));
    document.addEventListener("focusin", (e) => load_lazy(closest(e.target, "[data-expandable]")));

    // "Cancel" inside an expanded row just closes it. In the capture phase, so the link's own hx-boost handler
    // (which would reload the page and lose the scroll position) never sees the click.
    document.addEventListener(
        "click",
        (e) => {
            const cancel = closest(e.target, "[data-collapse]");
            const group = cancel?.closest("[data-expandable]");
            if (!group) return;
            e.preventDefault();
            e.stopPropagation();
            set_expanded(group, false);
        },
        true,
    );

    // Submit buttons that need a confirmation (hx-confirm only covers the form's own submit).
    document.addEventListener(
        "click",
        (e) => {
            const button = closest(e.target, "[data-confirm]");
            if (button && !confirm(button.dataset.confirm)) {
                e.preventDefault();
                e.stopImmediatePropagation();
            }
        },
        true,
    );

    // ---- Dual list boxes (allowed / not allowed) ----------------------------------------------------------

    const dual_parts = (root) => ({ from: root.querySelector("[data-dual-from]"), to: root.querySelector("[data-dual-to]") });

    const dual_refresh = (root) => {
        const { from, to } = dual_parts(root);
        root.querySelector('[data-dual-count="from"]').textContent = `(${from.options.length})`;
        root.querySelector('[data-dual-count="to"]').textContent = `(${to.options.length})`;
    };

    /** Moves the selected options across, keeping each list in its original order. */
    const dual_move = (root, direction) => {
        const { from, to } = dual_parts(root);
        const [source, target] = direction === "out" ? [from, to] : [to, from];
        for (const o of [...source.selectedOptions]) {
            const before = [...target.options].find((x) => Number(x.dataset.order) > Number(o.dataset.order));
            target.insertBefore(o, before ?? null);
        }
        dual_refresh(root);
    };

    document.addEventListener("click", (e) => {
        const button = closest(e.target, "[data-dual-move]");
        if (button) dual_move(button.closest("[data-dual-list]"), button.dataset.dualMove);
    });
    document.addEventListener("dblclick", (e) => {
        const select = closest(e.target, "[data-dual-from], [data-dual-to]");
        if (select) dual_move(select.closest("[data-dual-list]"), select.matches("[data-dual-from]") ? "out" : "in");
    });
    // Everything in the "not allowed" list is submitted, selected or not.
    document.addEventListener(
        "submit",
        (e) => {
            for (const o of e.target.querySelectorAll?.("[data-dual-to] option") ?? []) o.selected = true;
        },
        true,
    );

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

    // ---- Download buttons: save a text field's contents as a file (<button data-download="client.key" data-download-from="#id">) ----

    document.addEventListener("click", (e) => {
        const button = closest(e.target, "[data-download]");
        if (!button) return;
        const source = document.querySelector(button.dataset.downloadFrom);
        if (!source) return;
        const blob = new Blob([source.value ?? source.textContent], { type: "application/x-pem-file" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = button.dataset.download;
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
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
            // "type=A|AAAA": shown for any of the values; a checkbox counts as "1" when ticked.
            const [name, values] = el.dataset.showIf.split("=");
            const field = form.elements.namedItem(name);
            const value = field?.type === "checkbox" ? (field.checked ? "1" : "") : field?.value;
            el.classList.toggle("hidden", !!field && !values.split("|").includes(value));
        }
    };

    // ---- Combobox: <select data-combobox> becomes a searchable dropdown ---------------------------------
    // The native <select> stays in the form, hidden: its value is what's submitted, and it still fires "change",
    // so everything that reads selects (data-show-if, invoice defaults, ...) keeps working unchanged.

    const fold = (s) =>
        String(s)
            .toLowerCase()
            .replace(/þ/g, "th")
            .replace(/æ/g, "ae")
            .replace(/ð/g, "d")
            .replace(/ö/g, "o")
            .normalize("NFD")
            .replace(/[̀-ͯ]/g, "");

    const fine_pointer = () => matchMedia("(hover: hover) and (pointer: fine)").matches;
    const CHEVRON = '<svg viewBox="0 0 20 20" class="size-4 shrink-0" aria-hidden="true"><path d="M5 7.5l5 5 5-5" fill="none" stroke="currentColor" stroke-width="1.5" /></svg>';
    const CHECK = '<svg viewBox="0 0 24 24" class="size-4 shrink-0" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>';
    let combo_seq = 0;
    let open_combo = null;

    const combo_parts = (wrap) => ({
        select: wrap.querySelector("select"),
        button: wrap.querySelector("[data-combo-button]"),
        panel: wrap.querySelector("[data-combo-panel]"),
        search: wrap.querySelector("[data-combo-search]"),
        list: wrap.querySelector("[data-combo-list]"),
    });

    /** Shows the selected option's text on the button (and the select's invalid state). */
    const combo_label = (wrap) => {
        const { select, button } = combo_parts(wrap);
        const option = select.selectedOptions[0];
        button.querySelector("[data-combo-label]").textContent = option ? option.textContent.trim() : "";
        button.setAttribute("aria-invalid", select.getAttribute("aria-invalid") ?? "false");
        for (const li of wrap.querySelectorAll("[data-combo-option]")) {
            const selected = li.dataset.value === select.value;
            li.setAttribute("aria-selected", String(selected));
            li.querySelector("[data-combo-check]").classList.toggle("invisible", !selected);
        }
    };

    const combo_visible = (wrap) => [...wrap.querySelectorAll("[data-combo-option]")].filter((li) => !li.hidden && li.getAttribute("aria-disabled") !== "true");

    const combo_activate = (wrap, li) => {
        const { search, list } = combo_parts(wrap);
        for (const o of wrap.querySelectorAll("[data-combo-option]")) o.dataset.active = String(o === li);
        if (li) {
            search?.setAttribute("aria-activedescendant", li.id);
            const top = li.offsetTop, bottom = top + li.offsetHeight;
            if (top < list.scrollTop) list.scrollTop = top;
            else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
        }
    };

    const combo_filter = (wrap) => {
        const { search } = combo_parts(wrap);
        const q = fold(search?.value.trim() ?? "");
        for (const li of wrap.querySelectorAll("[data-combo-option]")) li.hidden = !!q && !li.dataset.search.includes(q);
        for (const g of wrap.querySelectorAll("[data-combo-group]")) {
            g.hidden = ![...wrap.querySelectorAll(`[data-combo-option][data-group="${g.dataset.comboGroup}"]`)].some((li) => !li.hidden);
        }
        wrap.querySelector("[data-combo-empty]").hidden = combo_visible(wrap).length > 0;
        combo_activate(wrap, combo_visible(wrap)[0] ?? null);
    };

    const combo_close = (focus_button = false) => {
        if (!open_combo) return;
        const wrap = open_combo;
        open_combo = null;
        const { button, panel } = combo_parts(wrap);
        panel.hidden = true;
        button.setAttribute("aria-expanded", "false");
        if (focus_button) button.focus();
    };

    const combo_open = (wrap, initial = "") => {
        if (open_combo && open_combo !== wrap) combo_close();
        const { select, button, panel, search } = combo_parts(wrap);
        open_combo = wrap;
        panel.hidden = false;
        button.setAttribute("aria-expanded", "true");
        if (search) {
            search.value = initial;
            combo_filter(wrap);
            // Not on phones: focusing opens the keyboard, and iOS zooms in on it.
            if (fine_pointer() || initial) search.focus();
        }
        const current = wrap.querySelector(`[data-combo-option][data-value="${CSS.escape(select.value)}"]`);
        combo_activate(wrap, current && !current.hidden ? current : (combo_visible(wrap)[0] ?? null));
        if (!search) panel.focus();
    };

    const combo_choose = (wrap, li) => {
        if (!li || li.getAttribute("aria-disabled") === "true") return;
        const { select } = combo_parts(wrap);
        if (select.value !== li.dataset.value) {
            select.value = li.dataset.value;
            select.dispatchEvent(new Event("input", { bubbles: true }));
            select.dispatchEvent(new Event("change", { bubbles: true }));
        }
        combo_label(wrap);
        combo_close(true);
    };

    const enhance_select = (select) => {
        if (select.dataset.comboReady) return;
        select.dataset.comboReady = "1";
        const id = `combo-${++combo_seq}`;
        // Older markup puts a chevron icon after the select; the button brings its own.
        if (select.nextElementSibling?.tagName.toLowerCase() === "svg") select.nextElementSibling.remove();
        const wrap = document.createElement("div");
        wrap.className = "relative";
        wrap.dataset.combobox = "";
        select.before(wrap);
        wrap.append(select);
        select.classList.add("hidden");
        select.tabIndex = -1;

        const button = document.createElement("button");
        button.type = "button";
        button.className = `${select.className.replace(/\bhidden\b|\bappearance-none\b|\bpr-\d+\b/g, "")} flex items-center justify-between gap-2 text-left`;
        button.dataset.comboButton = "";
        button.setAttribute("aria-haspopup", "listbox");
        button.setAttribute("aria-expanded", "false");
        button.setAttribute("aria-controls", `${id}-list`);
        const label = document.querySelector(`label[for="${select.id}"]`);
        if (select.id && label) {
            label.htmlFor = `${id}-button`;
            button.id = `${id}-button`;
        } else if (select.getAttribute("aria-label")) button.setAttribute("aria-label", select.getAttribute("aria-label"));
        button.innerHTML = `<span class="truncate" data-combo-label></span>${CHEVRON}`;

        const is = document.documentElement.lang === "is";
        const placeholder = select.dataset.searchPlaceholder ?? (is ? "Leita…" : "Search…");
        const empty_text = select.dataset.emptyText ?? (is ? "Ekkert fannst" : "Nothing found");
        const options = [...select.options];
        const searchable = options.length > 7;
        const panel = document.createElement("div");
        panel.hidden = true;
        panel.tabIndex = -1;
        panel.dataset.comboPanel = "";
        panel.className = "absolute top-full left-0 z-30 mt-1 w-full min-w-64 bg-gray-200 p-1 focus:outline-none";
        panel.innerHTML = `${
            searchable
                ? `<input type="search" data-combo-search autocomplete="off" spellcheck="false" role="combobox" aria-controls="${id}-list" aria-expanded="true" placeholder="${placeholder}" class="mb-1 block h-10 w-full bg-white px-3 text-base placeholder:text-black/40 focus:outline-none sm:text-sm" />`
                : ""
        }<ul role="listbox" id="${id}-list" data-combo-list class="max-h-72 overflow-y-auto"></ul><p data-combo-empty hidden class="px-3 py-2 text-sm text-black/50">${empty_text}</p>`;
        const list = panel.querySelector("[data-combo-list]");

        let n = 0;
        const add_option = (o, group) => {
            const li = document.createElement("li");
            li.id = `${id}-${n++}`;
            li.role = "option";
            li.dataset.comboOption = "";
            li.dataset.value = o.value;
            if (group !== null) li.dataset.group = String(group);
            const description = o.dataset.description ?? "";
            li.dataset.search = fold(`${o.textContent} ${o.value} ${description} ${o.dataset.keywords ?? ""}`);
            if (o.disabled) li.setAttribute("aria-disabled", "true");
            li.className =
                "flex cursor-pointer items-center gap-2 px-3 py-2 text-sm data-[active=true]:bg-yellow-300 aria-disabled:cursor-default aria-disabled:text-black/35 aria-disabled:data-[active=true]:bg-transparent";
            li.innerHTML = `<span data-combo-check class="invisible">${CHECK}</span><span class="min-w-0 flex-1"><span class="block truncate"></span>${
                description ? `<span class="block truncate text-xs text-black/55"></span>` : ""
            }</span>`;
            const spans = li.querySelectorAll("span.block");
            spans[0].textContent = o.textContent.trim();
            if (description) spans[1].textContent = description;
            list.append(li);
        };
        let g = 0;
        for (const child of select.children) {
            if (child.tagName === "OPTGROUP") {
                const head = document.createElement("li");
                head.role = "presentation";
                head.dataset.comboGroup = String(g);
                head.className = "px-3 pt-3 pb-1 text-xs font-semibold text-black/50";
                head.textContent = child.label;
                list.append(head);
                for (const o of child.children) add_option(o, g);
                g++;
            } else add_option(child, null);
        }

        wrap.append(button, panel);
        combo_label(wrap);
    };

    const enhance_selects = (root = document) => root.querySelectorAll("select[data-combobox]").forEach(enhance_select);

    document.addEventListener("click", (e) => {
        const button = closest(e.target, "[data-combo-button]");
        if (button) {
            const wrap = button.closest("[data-combobox]");
            return open_combo === wrap ? combo_close() : combo_open(wrap);
        }
        const li = closest(e.target, "[data-combo-option]");
        if (li) return combo_choose(li.closest("[data-combobox]"), li);
        if (open_combo && !closest(e.target, "[data-combo-panel]")) combo_close();
    });

    document.addEventListener("input", (e) => {
        const search = closest(e.target, "[data-combo-search]");
        if (search) combo_filter(search.closest("[data-combobox]"));
    });

    document.addEventListener("keydown", (e) => {
        const button = closest(e.target, "[data-combo-button]");
        if (button && !open_combo) {
            const wrap = button.closest("[data-combobox]");
            if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
                e.preventDefault();
                return combo_open(wrap);
            }
            // Typing on the closed button starts a search.
            if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && combo_parts(wrap).search) {
                e.preventDefault();
                return combo_open(wrap, e.key);
            }
            return;
        }
        if (!open_combo || !open_combo.contains(e.target)) return;
        const wrap = open_combo;
        const visible = combo_visible(wrap);
        const index = visible.findIndex((li) => li.dataset.active === "true");
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const next = e.key === "ArrowDown" ? Math.min(visible.length - 1, index + 1) : Math.max(0, index - 1);
            combo_activate(wrap, visible[next] ?? null);
        } else if (e.key === "Enter") {
            e.preventDefault();
            combo_choose(wrap, visible[index]);
        } else if (e.key === "Escape") {
            e.preventDefault();
            combo_close(true);
        } else if (e.key === "Tab") {
            combo_close();
        }
    });

    // Keep the button in step when something else changes the select.
    document.addEventListener("change", (e) => {
        const wrap = closest(e.target, "[data-combobox]");
        if (wrap && e.target.tagName === "SELECT") combo_label(wrap);
    });
    document.addEventListener("htmx:beforeRequest", () => combo_close());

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
        enhance_selects();
        document.querySelectorAll("[data-dual-list]").forEach(dual_refresh);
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
