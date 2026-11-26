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
            l.search.focus();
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
})();
