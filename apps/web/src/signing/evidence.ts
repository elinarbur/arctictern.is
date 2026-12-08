import fontkit from "@pdf-lib/fontkit";
import { readFileSync } from "fs";
import path from "path";
import { PDFDocument, PDFFont, PDFPage, rgb } from "pdf-lib";

/**
 * The evidence page ("Sönnunarsíða"): one A4 page added to the end of a PDF before it's signed, with what the
 * signature is about: the document, the signer and their certificate, the CA, and where and when it was signed.
 * The signature covers the page too, so it can't be changed afterwards without breaking the signature.
 *
 * IBM Plex Sans and Mono (data/fonts, SIL Open Font License) like the website, with the thin wave lines
 * ("guilloche") that signing and banking documents often have, in the yellow of the site's top bar.
 */

export type EvidenceText = {
    kicker: string;
    title: string;
    intro: string;
    sections: { document: string; signer: string; certificate: string; authority: string; event: string };
    labels: Record<string, string>;
    usage: string;
    method: string;
    format: (alg: string) => string;
    pages: (n: number) => string;
    original_note: string;
    verify_title: string;
    verify: string;
    footer: string;
    none: string;
};

export type EvidenceInput = {
    text: EvidenceText;
    locale: string;
    reference: string;
    signing_time: Date;
    document: { filename: string; size: number; sha256: string };
    signer: { cn: string; ou: string | null; o: string | null; c: string | null; email: string | null };
    certificate: { serial: string; fingerprint: string; not_before: Date; not_after: Date; key: string };
    authority: { subject: string; key_id: string; fingerprint: string; not_after: Date };
    event: { by: string | null; ip: string | null; user_agent: string | null; signature_algorithm: string };
};

// ---- Fonts ------------------------------------------------------------------------------------------

const FONT_FILES = {
    regular: "IBMPlexSans-Regular.ttf",
    medium: "IBMPlexSans-Medium.ttf",
    semibold: "IBMPlexSans-SemiBold.ttf",
    mono: "IBMPlexMono-Regular.ttf",
} as const;

let font_bytes: Record<keyof typeof FONT_FILES, Buffer> | null = null;

/** data/fonts is next to the app, wherever it runs from (like data/oui.tsv). */
const load_fonts = () => {
    if (font_bytes) return font_bytes;
    for (const dir of [process.cwd(), path.resolve(__dirname, "../.."), path.resolve(__dirname, "../../..")]) {
        try {
            const read = (f: string) => readFileSync(path.join(dir, "data/fonts", f));
            font_bytes = {
                regular: read(FONT_FILES.regular),
                medium: read(FONT_FILES.medium),
                semibold: read(FONT_FILES.semibold),
                mono: read(FONT_FILES.mono),
            };
            return font_bytes;
        } catch {
            // Try the next place.
        }
    }
    throw new Error("data/fonts not found");
};

type Fonts = Record<keyof typeof FONT_FILES, PDFFont>;

// ---- Look -------------------------------------------------------------------------------------------

const W = 595.28;
const H = 841.89;
const M = 56; // side margin
const LABEL_W = 118;

const INK = rgb(0.07, 0.07, 0.07);
const MUTED = rgb(0.42, 0.42, 0.42);
const FAINT = rgb(0.6, 0.6, 0.6);
const RULE = rgb(0.88, 0.88, 0.88);
/** Tailwind yellow-300, the site's top bar. */
const YELLOW = rgb(1, 0.875, 0.125);
/** A deeper yellow for thin lines, which would vanish in yellow-300 on white. */
const LINE_GOLD = rgb(0.88, 0.69, 0.05);

/** The tern from the portal's top bar (viewBox 0 0 640 640). */
const TERN =
    "M539.3 64.1C549.2 63.3 558.9 67.1 565.9 74.1C572.9 81.1 576.7 90.8 575.9 100.7C571.9 150 558.5 226.9 529.6 300.4C527.8 304.9 524.1 308.3 519.4 309.7L438.5 334C434.6 335.2 432 338.7 432 342.8C432 347.9 436.1 352 441.2 352L479.8 352C491.8 352 499.5 364.8 493.3 375.1C489.3 381.8 485 388.3 480.6 394.7C478.6 397.6 475.6 399.7 472.2 400.8L374.5 430C370.6 431.2 368 434.7 368 438.8C368 443.9 372.1 448 377.2 448L393.2 448C407.8 448 414.2 465.4 402 473.4C334 518.4 264.3 516.7 219.6 504.7C206.9 501.3 195.6 494.8 185.2 486.8L112 560C103.2 568.8 88.8 568.8 80 560C71.2 551.2 71.2 536.8 80 528L160 448L160.5 448.5C161.2 447.2 162.1 446 163.2 444.9L320 288C328.8 279.2 328.8 264.8 320 256C311.2 247.2 296.8 247.2 288 256L153.7 390.2C144.8 399.1 129.7 394.6 128.7 382C124.4 328.8 138 258.9 201.3 195.6C292.4 104.5 455.5 70.9 539.2 64.1z";

/**
 * A twisted band of thin lines: each line sits at its own offset across the band, and the band's width swings
 * through zero, so the lines pinch together and fan out again. A second, slower wave per line makes them
 * cross each other instead of running parallel. Coordinates are from the top-left (SVG), x across the page.
 */
const ribbon = (opts: {
    lines: number;
    center: (x: number) => number;
    half: number;
    period: number;
    phase: number;
    drift: number;
    x0?: number;
    x1?: number;
}) => {
    const paths: string[] = [];
    const { x0 = -20, x1 = W + 20 } = opts;
    const w = (2 * Math.PI) / opts.period;
    for (let i = 0; i < opts.lines; i++) {
        const t = (i / (opts.lines - 1)) * 2 - 1;
        const pts: string[] = [];
        for (let x = x0; x <= x1; x += 4) {
            const y =
                opts.center(x) +
                opts.half *
                    (t * Math.sin(w * x + opts.phase) +
                        opts.drift * Math.sin(w * 0.47 * x + opts.phase * 1.7 + t * Math.PI));
            pts.push(`${x.toFixed(1)} ${y.toFixed(1)}`);
        }
        paths.push(`M${pts.join("L")}`);
    }
    return paths;
};

const draw_waves = (page: PDFPage) => {
    const draw = (paths: string[], color = LINE_GOLD, opacity = 0.32, width = 0.3) => {
        for (const p of paths)
            page.drawSvgPath(p, { x: 0, y: H, borderColor: color, borderWidth: width, borderOpacity: opacity });
    };
    // Top right: a broad band curling up out of the header into the corner.
    draw(
        ribbon({
            lines: 52,
            center: (x) => 150 - (x - 300) * 0.5 + 18 * Math.sin(x / 70),
            half: 34,
            period: 240,
            phase: 0.6,
            drift: 0.6,
            x0: 330,
        }),
        LINE_GOLD,
        0.22,
    );
    // Bottom: a long sweep from the left edge, rising on the right into the space under the content.
    draw(
        ribbon({
            lines: 64,
            center: (x) => H + 4 - x * 0.2 - 14 * Math.sin(x / 110),
            half: 38,
            period: 420,
            phase: 2.1,
            drift: 0.5,
        }),
        LINE_GOLD,
        0.24,
    );
    draw(
        ribbon({ lines: 32, center: (x) => H + 6 - x * 0.1, half: 24, period: 280, phase: 4.2, drift: 0.7 }),
        FAINT,
        0.16,
        0.25,
    );
};

// ---- Text -------------------------------------------------------------------------------------------

/** Splits text into lines that fit `width`, at spaces where it can, anywhere where it must (hashes, URLs). */
const wrap = (text: string, font: PDFFont, size: number, width: number): string[] => {
    const fits = (s: string) => font.widthOfTextAtSize(s, size) <= width;
    const lines: string[] = [];
    let line = "";
    for (const word of text.split(/(\s+)/)) {
        if (!word) continue;
        const next = line + word;
        if (fits(next)) {
            line = next;
            continue;
        }
        if (line.trim()) lines.push(line.trimEnd());
        line = word.trimStart();
        while (line && !fits(line)) {
            let n = line.length - 1;
            while (n > 1 && !fits(line.slice(0, n))) n--;
            lines.push(line.slice(0, n));
            line = line.slice(n);
        }
    }
    if (line.trim()) lines.push(line.trimEnd());
    return lines.length ? lines : [""];
};

/** "3f2a9c1b 7e04d2aa …": hex in groups of 8, easier to read aloud and compare. */
const grouped = (hex: string) =>
    hex
        .toLowerCase()
        .replace(/[^0-9a-f]/g, "")
        .replace(/(.{8})(?=.)/g, "$1 ");

const size_text = (n: number, locale: string) => {
    const f = (v: number, unit: string) =>
        `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(v)} ${unit}`;
    return n < 1024 ? `${n} B` : n < 1048576 ? f(n / 1024, "kB") : f(n / 1048576, "MB");
};

// ---- The page ---------------------------------------------------------------------------------------

type Row = { label: string; value: string; mono?: boolean; note?: string };

export const add_evidence_page = async (pdf: Uint8Array, input: EvidenceInput): Promise<Uint8Array> => {
    const doc = await PDFDocument.load(pdf, { updateMetadata: false });
    const original_pages = doc.getPageCount();
    doc.registerFontkit(fontkit);
    const bytes = load_fonts();
    const f: Fonts = {
        regular: await doc.embedFont(bytes.regular, { subset: true }),
        medium: await doc.embedFont(bytes.medium, { subset: true }),
        semibold: await doc.embedFont(bytes.semibold, { subset: true }),
        // Not subset: pdf-lib's subsetter drops glyphs from Plex Mono. All of it is ~170 kB.
        mono: await doc.embedFont(bytes.mono, { subset: false }),
    };
    const { text: t, locale } = input;
    const page = doc.addPage([W, H]);
    draw_waves(page);

    const dt = (d: Date, time = true) =>
        new Intl.DateTimeFormat(locale, {
            dateStyle: "long",
            ...(time ? { timeStyle: "long" } : {}),
            timeZone: "Atlantic/Reykjavik",
        }).format(d);
    const iso = (d: Date) => d.toISOString().replace(".000Z", "Z");

    // ---- Header
    let y = H - 52;
    page.drawSvgPath(TERN, { x: M - 3, y: y + 20, scale: 0.042, color: INK });
    page.drawText("Arctic Tern", { x: M + 26, y: y + 1, size: 13, font: f.semibold, color: INK });
    const kicker = t.kicker.toUpperCase();
    page.drawText(kicker, {
        x: W - M - f.medium.widthOfTextAtSize(kicker, 7.5),
        y: y + 3,
        size: 7.5,
        font: f.medium,
        color: MUTED,
    });

    y -= 50;
    // The site's highlight: a yellow band behind the lower part of the title.
    const title_w = f.semibold.widthOfTextAtSize(t.title, 22);
    page.drawRectangle({ x: M - 2, y: y - 3, width: title_w + 4, height: 9, color: YELLOW, opacity: 0.6 });
    page.drawText(t.title, { x: M, y, size: 22, font: f.semibold, color: INK });
    y -= 20;
    for (const line of wrap(t.intro, f.regular, 9.2, W - 2 * M - 110)) {
        page.drawText(line, { x: M, y, size: 9.2, font: f.regular, color: MUTED });
        y -= 12.5;
    }

    // ---- Sections
    const section = (title: string, rows: Row[]) => {
        y -= 14;
        page.drawText(title, { x: M, y, size: 10, font: f.semibold, color: INK });
        y -= 6;
        page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.6, color: RULE });
        y -= 19;
        const value_w = W - 2 * M - LABEL_W;
        for (const r of rows) {
            const font = r.mono ? f.mono : f.regular;
            const size = r.mono ? 7.9 : 8.8;
            const lines = wrap(r.value || t.none, font, size, value_w);
            page.drawText(r.label, { x: M, y, size: 7.9, font: f.regular, color: MUTED });
            for (const [i, line] of lines.entries()) {
                page.drawText(line, { x: M + LABEL_W, y: y - i * 11, size, font, color: r.value ? INK : FAINT });
            }
            y -= lines.length * 11;
            if (r.note) {
                page.drawText(r.note, { x: M + LABEL_W, y: y + 1.5, size: 7, font: f.regular, color: FAINT });
                y -= 9;
            }
            y -= 3;
        }
    };

    const L = t.labels;
    const s = input.signer;
    section(t.sections.document, [
        { label: L.filename, value: input.document.filename },
        { label: L.pages, value: t.pages(original_pages) },
        { label: L.size, value: size_text(input.document.size, locale) },
        { label: L.sha256, value: grouped(input.document.sha256), mono: true, note: t.original_note },
    ]);
    section(t.sections.signer, [
        { label: L.name, value: s.cn },
        ...(s.ou ? [{ label: L.ou, value: s.ou }] : []),
        ...(s.o ? [{ label: L.o, value: s.o }] : []),
        ...(s.c ? [{ label: L.c, value: s.c }] : []),
        ...(s.email ? [{ label: L.email, value: s.email }] : []),
    ]);
    const c = input.certificate;
    section(t.sections.certificate, [
        { label: L.serial, value: grouped(c.serial), mono: true },
        { label: L.fingerprint, value: grouped(c.fingerprint), mono: true },
        { label: L.validity, value: `${dt(c.not_before, false)} – ${dt(c.not_after, false)}` },
        { label: L.key, value: `${c.key} · ${t.usage}` },
    ]);
    const a = input.authority;
    section(t.sections.authority, [
        { label: L.subject, value: a.subject },
        { label: L.fingerprint, value: grouped(a.fingerprint), mono: true },
        { label: L.valid_to, value: dt(a.not_after, false) },
    ]);
    const e = input.event;
    section(t.sections.event, [
        { label: L.time, value: dt(input.signing_time), note: iso(input.signing_time) },
        { label: L.by, value: e.by ?? "" },
        { label: L.ip, value: e.ip ?? "", mono: true },
        { label: L.user_agent, value: (e.user_agent ?? "").slice(0, 160) },
        { label: L.method, value: t.method },
        { label: L.format, value: t.format(e.signature_algorithm) },
        { label: L.reference, value: input.reference, mono: true },
    ]);

    // ---- Footer: how to check it
    const fy = 70;
    page.drawLine({ start: { x: M, y: fy + 30 }, end: { x: W - M, y: fy + 30 }, thickness: 0.6, color: RULE });
    page.drawText(t.verify_title, { x: M, y: fy + 14, size: 8.4, font: f.medium, color: INK });
    let vy = fy + 2;
    for (const line of wrap(t.verify, f.regular, 7.8, W - 2 * M - 120)) {
        page.drawText(line, { x: M, y: vy, size: 7.8, font: f.regular, color: MUTED });
        vy -= 10.5;
    }
    const right = (s: string, yy: number, font: PDFFont, size: number, color = MUTED) =>
        page.drawText(s, { x: W - M - font.widthOfTextAtSize(s, size), y: yy, size, font, color });
    right("arctictern.is", fy + 14, f.medium, 8.4, INK);
    right(t.footer.replace("{n}", String(original_pages + 1)), fy + 2, f.regular, 7.8);

    return doc.save({ useObjectStreams: false });
};
