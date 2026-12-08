import { LOGO_TERN, LOGO_TERN_PATH, LOGO_WORDMARK_PATHS } from "@/src/signing/logo";
import fontkit from "@pdf-lib/fontkit";
import { readFileSync } from "fs";
import path from "path";
import { PDFDocument, PDFFont, PDFPage, PDFString, rgb } from "pdf-lib";
import QRCode from "qrcode";

/**
 * The evidence page ("Sönnunarsíða"): one A4 page added to the end of a PDF before it's signed, with what the
 * signature is about: the document, the signer and their certificate, the CA, and where and when it was signed.
 * The signature covers the page too, so it can't be changed afterwards without breaking the signature.
 *
 * IBM Plex Sans and Mono (data/fonts, SIL Open Font License) like the website, with the thin wave lines
 * ("guilloche") that signing and banking documents often have, in the yellow of the site's top bar. At the
 * bottom, a QR code to the public verification page.
 */

/** Where the QR code goes: redirects to the verification page under arctictern.is/rafraen-undirritun. */
export const VERIFY_URL = "https://arctictern.is/stadfesta-undirritun";

const TIME_ZONE = "Atlantic/Reykjavik";

export type EvidenceText = {
    kicker: string;
    title: string;
    intro: string;
    sections: { document: string; signer: string; certificate: string; authority: string; event: string };
    labels: Record<string, string>;
    method: string;
    pages: (n: number) => string;
    verify: { title: string; text: (url: string) => string };
    /** Small print under the verify panel: what this is not (a qualified signature or seal under eIDAS). */
    disclaimer: string;
    none: string;
};

/**
 * signature: "Staðfesting rafrænnar undirritunar", about a person signing.
 * seal: "Rafrænt innsigli", about an organisation sealing a document (invoices, quotes, often made automatically):
 * the same checks, but nothing about a person, so it doesn't read as if someone signed it.
 */
export type EvidenceKind = "signature" | "seal";

export type EvidenceInput = {
    kind: EvidenceKind;
    text: EvidenceText;
    locale: string;
    reference: string;
    signing_time: Date;
    document: { filename: string; size: number; sha256: string };
    signer: {
        cn: string;
        ou: string | null;
        o: string | null;
        c: string | null;
        email: string | null;
        /** Kennitala, formatted (010130-2989). */
        person_id: string | null;
        organization_id: string | null;
    };
    certificate: { serial: string; fingerprint: string; not_before: Date; not_after: Date; key: string };
    authority: {
        cn: string | null;
        ou: string | null;
        o: string | null;
        c: string | null;
        organization_id: string | null;
        key: string;
        fingerprint: string;
        not_after: Date;
    };
    event: { by: string | null; ip: string | null; user_agent: string | null };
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
const LABEL_W = 126;
/** The verify panel at the bottom: QR code size, padding, and where it sits. */
const QR = 56;
const PAD = 13;
const PANEL_Y = 38;
const PANEL_H = QR + 2 * PAD;

const INK = rgb(0.07, 0.07, 0.07);
const MUTED = rgb(0.42, 0.42, 0.42);
const FAINT = rgb(0.6, 0.6, 0.6);
const RULE = rgb(0.88, 0.88, 0.88);
/** Tailwind gray-100, the panels on the site. */
const PANEL = rgb(0.953, 0.957, 0.965);
/** Tailwind yellow-300, the site's top bar. */
const YELLOW = rgb(1, 0.875, 0.125);
/** A deeper yellow for thin lines, which would vanish in yellow-300 on white. */
const LINE_GOLD = rgb(0.88, 0.69, 0.05);

/**
 * A twisted band of thin lines: each line sits at its own offset across the band, and the band's width swings
 * through zero, so the lines pinch together and fan out again. A second, slower wave per line makes them
 * cross each other instead of running parallel. Coordinates are from the top-left (SVG), x across the page.
 */
export const ribbon = (opts: {
    lines: number;
    center: (x: number) => number;
    /** Half the band's width; a function of x makes it taper. */
    half: number | ((x: number) => number);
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
            const half = typeof opts.half === "number" ? opts.half : opts.half(x);
            const y =
                opts.center(x) +
                half *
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
    // From the top right corner, a broad band sweeps down behind the title and narrows as it leaves the page
    // on the left, through the gap between the intro and the first section.
    draw(
        ribbon({
            lines: 52,
            center: (x) => 152 - 178 * Math.pow(Math.max(x, 0) / W, 1.2) + 6 * Math.sin(x / 60),
            half: (x) => 9 + 27 * Math.pow(Math.max(x, 0) / W, 1.4),
            period: 240,
            phase: 0.6,
            drift: 0.6,
        }),
        LINE_GOLD,
        0.055,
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
        0.12,
    );
    draw(
        ribbon({ lines: 32, center: (x) => H + 6 - x * 0.1, half: 24, period: 280, phase: 4.2, drift: 0.7 }),
        FAINT,
        0.08,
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

/** `max_lines`: cut a long value there with "…", so the page can't run into the verify panel. */
type Row = { label: string; value: string; mono?: boolean; note?: string; max_lines?: number };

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
    // Producer: what made this file. Creator ("Application" in readers): what made the document; kept when it
    // names the real one (Word, say), set when it's empty or just the library.
    doc.setProducer("arctictern.is");
    const creator = doc.getCreator();
    if (!creator || /pdf-lib/i.test(creator)) doc.setCreator("arctictern.is");
    doc.setModificationDate(input.signing_time);
    const { text: t, locale } = input;
    const page = doc.addPage([W, H]);
    draw_waves(page);

    const date = (d: Date) => new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: TIME_ZONE }).format(d);
    /** "8. desember 2026 kl. 14:05:12 (UTC)", or "(UTC+1)" where the zone has an offset. */
    const date_time = (d: Date) => {
        const local = new Intl.DateTimeFormat(locale, {
            dateStyle: "long",
            timeStyle: "medium",
            timeZone: TIME_ZONE,
        }).format(d);
        const zone =
            new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, timeZoneName: "shortOffset" })
                .formatToParts(d)
                .find((p) => p.type === "timeZoneName")?.value ?? "GMT";
        // "GMT" or "GMT+0" → "UTC"; "GMT+1" → "UTC+1".
        const offset = zone.replace(/^GMT/, "").replace(/^[+-]0(?::00)?$/, "");
        return `${local} (UTC${offset})`;
    };

    // ---- Header: the logo (arctictern-logo-transparent.svg) and the page's name on the right
    const LOGO = 0.72; // points per logo unit: small, like the header on arctictern.is
    const logo_x = M - 16 * LOGO; // the tern's left edge (≈16 units in) on the margin
    const logo_y = H - 36 + 16 * LOGO; // the tern's top edge (16 units down) 36 pt from the top
    page.drawSvgPath(LOGO_TERN_PATH, {
        x: logo_x + LOGO_TERN.x * LOGO,
        y: logo_y - LOGO_TERN.y * LOGO,
        scale: LOGO_TERN.scale * LOGO,
        color: INK,
    });
    for (const d of LOGO_WORDMARK_PATHS) page.drawSvgPath(d, { x: logo_x, y: logo_y, scale: LOGO, color: INK });
    const kicker = t.kicker.toUpperCase();
    page.drawText(kicker, {
        x: W - M - f.medium.widthOfTextAtSize(kicker, 7.5),
        y: logo_y - 30.75 * LOGO, // the wordmark's baseline
        size: 7.5,
        font: f.medium,
        color: MUTED,
    });

    let y = H - 100;
    // The site's highlight: a yellow band behind the lower part of the title.
    const title_w = f.semibold.widthOfTextAtSize(t.title, 22);
    page.drawRectangle({ x: M - 2, y: y - 3, width: title_w + 4, height: 9, color: YELLOW, opacity: 0.6 });
    page.drawText(t.title, { x: M, y, size: 22, font: f.semibold, color: INK });
    y -= 20;
    for (const line of wrap(t.intro, f.regular, 9.2, W - 2 * M - 110)) {
        page.drawText(line, { x: M, y, size: 9.2, font: f.regular, color: MUTED });
        y -= 12.5;
    }

    // ---- Sections. Laid out twice: once only to measure, then for real, with tighter spacing if the
    // content would otherwise run into the verify panel (many fields, long names).
    const NORMAL = { before: 12, after_rule: 19, line: 11, row_gap: 2 };
    const TIGHT = { before: 9, after_rule: 14, line: 10.4, row_gap: 1.2 };
    let sp = NORMAL;
    let dry = true;
    const section = (title: string, rows: Row[]) => {
        y -= sp.before;
        if (!dry) page.drawText(title, { x: M, y, size: 10, font: f.semibold, color: INK });
        y -= 6;
        if (!dry) page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.6, color: RULE });
        y -= sp.after_rule;
        const value_w = W - 2 * M - LABEL_W;
        for (const r of rows) {
            const font = r.mono ? f.mono : f.regular;
            const size = r.mono ? 7.9 : 8.8;
            let lines = wrap(r.value || t.none, font, size, value_w);
            if (r.max_lines && lines.length > r.max_lines) {
                lines = lines.slice(0, r.max_lines);
                let last = lines[r.max_lines - 1];
                while (last && font.widthOfTextAtSize(`${last}…`, size) > value_w) last = last.slice(0, -1);
                lines[r.max_lines - 1] = `${last.trimEnd()}…`;
            }
            if (!dry) {
                page.drawText(r.label, { x: M, y, size: 7.9, font: f.regular, color: MUTED });
                for (const [i, line] of lines.entries()) {
                    page.drawText(line, {
                        x: M + LABEL_W,
                        y: y - i * sp.line,
                        size,
                        font,
                        color: r.value ? INK : FAINT,
                    });
                }
            }
            y -= lines.length * sp.line;
            if (r.note) {
                if (!dry) page.drawText(r.note, { x: M + LABEL_W, y: y + 1.5, size: 7, font: f.regular, color: FAINT });
                y -= 9;
            }
            y -= sp.row_gap;
        }
    };
    const optional = (label: string, value: string | null): Row[] => (value ? [{ label, value }] : []);

    const content = () => {
        const L = t.labels;
        const s = input.signer;
        section(t.sections.document, [
            { label: L.filename, value: input.document.filename, max_lines: 2 },
            { label: L.pages, value: t.pages(original_pages) },
            { label: L.size, value: size_text(input.document.size, locale) },
            // The uploaded document's hash. The signed file's can't be here: this page is part of what's signed.
            { label: L.sha256, value: grouped(input.document.sha256), mono: true },
        ]);
        if (input.kind === "seal") {
            // The organisation, and the seal's name (the certificate's CN): no person, no email.
            section(t.sections.signer, [
                ...optional(L.o, s.o),
                ...optional(L.organization_id, s.organization_id),
                ...optional(L.ou, s.ou),
                ...optional(L.c, s.c),
                { label: L.seal_name, value: s.cn },
            ]);
        } else {
            section(t.sections.signer, [
                { label: L.name, value: s.cn },
                ...optional(L.person_id, s.person_id),
                ...optional(L.ou, s.ou),
                ...optional(L.o, s.o),
                ...optional(L.organization_id, s.organization_id),
                ...optional(L.c, s.c),
                ...optional(L.email, s.email),
            ]);
        }
        const c = input.certificate;
        section(t.sections.certificate, [
            { label: L.serial, value: grouped(c.serial), mono: true },
            { label: L.fingerprint, value: grouped(c.fingerprint), mono: true },
            { label: L.validity, value: `${date(c.not_before)} – ${date(c.not_after)}` },
            { label: L.key, value: c.key },
        ]);
        const a = input.authority;
        section(t.sections.authority, [
            ...optional(L.ca_name, a.cn),
            ...optional(L.ou, a.ou),
            ...optional(L.o, a.o),
            ...optional(L.organization_id, a.organization_id),
            ...optional(L.c, a.c),
            { label: L.key, value: a.key },
            { label: L.fingerprint, value: grouped(a.fingerprint), mono: true },
            { label: L.valid_to, value: date(a.not_after) },
        ]);
        const e = input.event;
        section(
            t.sections.event,
            input.kind === "seal"
                ? // A seal says nothing about who pressed the button.
                  [
                      { label: L.time, value: date_time(input.signing_time) },
                      { label: L.reference, value: input.reference, mono: true },
                  ]
                : [
                      { label: L.time, value: date_time(input.signing_time) },
                      { label: L.by, value: e.by ?? "" },
                      { label: L.ip, value: e.ip ?? "", mono: true },
                      { label: L.user_agent, value: e.user_agent ?? "", max_lines: 2 },
                      { label: L.method, value: t.method },
                      { label: L.reference, value: input.reference, mono: true },
                  ],
        );
    };
    // Step from NORMAL towards TIGHT only as far as needed: most pages keep the normal spacing.
    const top = y;
    const mix = (k: number) =>
        Object.fromEntries(
            Object.entries(NORMAL).map(([key, v]) => [key, v + (TIGHT[key as keyof typeof TIGHT] - v) * k]),
        ) as typeof NORMAL;
    for (const k of [0, 0.25, 0.5, 0.75, 1]) {
        sp = mix(k);
        y = top;
        content();
        if (y >= PANEL_Y + PANEL_H + 12) break;
    }
    y = top;
    dry = false;
    content();

    // ---- Verify panel: a QR code to the verification page, like the card payment box on Icelandic invoices
    const panel = { x: M - PAD, y: PANEL_Y, width: W - 2 * M + 2 * PAD, height: PANEL_H };
    page.drawRectangle({ ...panel, color: PANEL });
    const qr = QRCode.create(VERIFY_URL, { errorCorrectionLevel: "M" });
    const n = qr.modules.size;
    const quiet = 2; // modules of white around the code
    const unit = QR / (n + 2 * quiet);
    const qx = panel.x + PAD;
    const qy = panel.y + PAD;
    page.drawRectangle({ x: qx, y: qy, width: QR, height: QR, color: rgb(1, 1, 1) });
    for (let row = 0; row < n; row++) {
        // One rectangle per run of dark modules in a row.
        for (let col = 0; col < n;) {
            if (!qr.modules.get(row, col)) {
                col++;
                continue;
            }
            let end = col;
            while (end < n && qr.modules.get(row, end)) end++;
            page.drawRectangle({
                x: qx + (quiet + col) * unit,
                y: qy + QR - (quiet + row + 1) * unit,
                width: (end - col) * unit + 0.05, // a hair wider, so runs don't show seams
                height: unit + 0.05,
                color: INK,
            });
            col = end;
        }
    }
    /** A clickable area that opens the verification page. */
    const link = (x: number, y0: number, width: number, height: number) => {
        const annot = doc.context.obj({
            Type: "Annot",
            Subtype: "Link",
            Rect: [x, y0, x + width, y0 + height],
            Border: [0, 0, 0],
            A: { Type: "Action", S: "URI", URI: PDFString.of(VERIFY_URL) },
        });
        page.node.addAnnot(doc.context.register(annot));
    };
    link(qx, qy, QR, QR);

    const tx = qx + QR + 18;
    const mid = qy + QR / 2;
    page.drawText(t.verify.title, { x: tx, y: mid + 3, size: 10.5, font: f.semibold, color: INK });
    // The address without "https://"; the link still goes to the full URL.
    const shown = VERIFY_URL.replace(/^https:\/\//, "");
    const text_size = 8.4;
    let vy = mid - 12;
    for (const line of wrap(t.verify.text(shown), f.regular, text_size, panel.x + panel.width - PAD - tx)) {
        page.drawText(line, { x: tx, y: vy, size: text_size, font: f.regular, color: MUTED });
        const at = line.indexOf(shown);
        if (at >= 0) {
            link(
                tx + f.regular.widthOfTextAtSize(line.slice(0, at), text_size),
                vy - 2.5,
                f.regular.widthOfTextAtSize(shown, text_size),
                text_size + 3,
            );
        }
        vy -= 11;
    }

    // ---- Small print under the panel, like the fine print on an invoice
    let dy = panel.y - 12;
    for (const line of wrap(t.disclaimer, f.regular, 6.8, panel.width)) {
        page.drawText(line, { x: panel.x, y: dy, size: 6.8, font: f.regular, color: FAINT });
        dy -= 8.5;
    }

    return doc.save({ useObjectStreams: false });
};
