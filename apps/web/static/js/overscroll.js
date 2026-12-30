// Keeps the overscroll bands on <html> (see .at--overscroll-* in static/css/tw.css) in step with the page: where
// the yellow top section ends, and how tall the footer is. Runs again after each htmx-boosted page change.
(() => {
    const root = document.documentElement;
    window.__at_overscroll?.disconnect(); // the previous page's observer

    const top = document.querySelector(".at--overscroll-top");
    const bottom = document.querySelector(".at--overscroll-bottom");

    const update = () => {
        const page = root.getBoundingClientRect();
        root.style.setProperty("--at-top-end", top ? `${top.getBoundingClientRect().bottom - page.top}px` : "0px");
        root.style.setProperty("--at-bottom-h", bottom ? `${page.bottom - bottom.getBoundingClientRect().top}px` : "0px");
    };

    // The page's height changes with fonts, images and resizing; the sections' with reflowing text
    const observer = new ResizeObserver(update);
    for (const el of [root, top, bottom]) if (el) observer.observe(el);
    window.__at_overscroll = observer;
    update();
})();
