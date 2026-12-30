// ASCII searchlight across the homepage hero (views/content/home.ejs).
//
// A small 3D scene drawn in characters on a grid that covers the whole hero:
//   - the hero background is a wall at z = 0, and the camera looks at it from z = CAM_DIST, so wall points land
//     on the grid one to one (units are character widths; y grows upwards);
//   - the lamp (base, yoke, drum, two bolts, lens) stands near the bottom right, LAMP_Z in front of the wall, and
//     is ray-marched against signed distance functions and shaded by a fixed key light;
//   - the beam is a cone from the lens to the wall, faint in the air and a bright spot where it lands.
// The spot wanders over the hero, text included; while the cursor moves over the hero the spot follows it, and it
// drifts back to wandering when the cursor stops or leaves. With reduced motion it is one still frame.
(() => {
    const CAM_DIST = 170;
    const LAMP_Z = 32;
    const LAMP_RIGHT = 30; // columns from the right edge to the lamp's centre, on screen
    const LAMP_BOTTOM = 4; // rows from the bottom edge to the base, on screen

    // Lamp dimensions, in lamp space (y up, origin at the centre of the base's underside)
    const S = 1.4; // overall size
    const BASE_R = 11 * S, BASE_H = 1.6 * S; // shallow plinth
    const TABLE_R = 7.5 * S, TABLE_H = 1 * S; // turntable on top of it, turns with the yoke
    const ARM_X = 7.6 * S, ARM_W = 0.9 * S, ARM_D = 1.6 * S; // yoke arms
    const PIVOT_Y = 11.5 * S;
    const DRUM_R = 5.8 * S, DRUM_HALF = 6.8 * S;
    const LIP_R = 6.7 * S, LIP_LEN = 1.6 * S; // the hood flares at the front
    const BOLT_R = 1.4 * S, BOLT_LEN = 0.8 * S;
    const BOUND_R = 16 * S; // a sphere round the pivot that holds the whole lamp

    const CONE = Math.tan(0.075); // the beam widens by this much per unit of length
    const KEY = norm([-0.55, 0.75, 0.6]); // key light: from the upper left, in front
    const LAMP_RAMP = ".,-~:;=!*#$@";
    const LIGHT_RAMP = " .:-=+*#%@";

    function norm(v) {
        const l = Math.hypot(v[0], v[1], v[2]);
        return [v[0] / l, v[1] / l, v[2] / l];
    }
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

    // Capped cylinder: u along its axis, r the distance from the axis
    const cyl = (u, r, radius, half) => {
        const qx = r - radius;
        const qy = Math.abs(u) - half;
        return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
    };
    const box = (x, y, z, hx, hy, hz) => {
        const qx = Math.abs(x) - hx, qy = Math.abs(y) - hy, qz = Math.abs(z) - hz;
        return Math.min(Math.max(qx, qy, qz), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0));
    };

    // The scene for one frame. aim: a wall point [x, y] the beam points at.
    const scene = (cols, rows, aspect, aim) => {
        const cx = cols / 2;
        const cy = (rows * aspect) / 2;
        const k = CAM_DIST / (CAM_DIST - LAMP_Z); // how much bigger things at the lamp's depth look
        const lamp = [cx + (cols - LAMP_RIGHT - cx) / k, cy + (LAMP_BOTTOM * aspect - cy) / k, LAMP_Z];
        const pivot = [lamp[0], lamp[1] + PIVOT_Y, lamp[2]];

        let d = norm([aim[0] - pivot[0], aim[1] - pivot[1], -pivot[2]]);
        if (d[1] < 0.05) d = norm([d[0], 0.05, d[2]]); // never below the horizon
        const a = norm([-d[2], 0, d[0]]); // tilt axis, through both bolts
        const w = [d[1] * a[2] - d[2] * a[1], d[2] * a[0] - d[0] * a[2], d[0] * a[1] - d[1] * a[0]];
        const f = [-a[2], 0, a[0]]; // the yoke's forward, level

        const lens = [pivot[0] + d[0] * DRUM_HALF, pivot[1] + d[1] * DRUM_HALF, pivot[2] + d[2] * DRUM_HALF];
        const to_wall = -lens[2] / d[2];

        return { cols, rows, aspect, cam: [cx, cy, CAM_DIST], lamp, pivot, d, a, w, f, lens, to_wall };
    };

    // Distance from p to the lamp, and what was hit
    const lamp_sdf = (s, p) => {
        const lx = p[0] - s.lamp[0], ly = p[1] - s.lamp[1], lz = p[2] - s.lamp[2];
        let best = cyl(ly - BASE_H / 2, Math.hypot(lx, lz), BASE_R, BASE_H / 2) - 0.3;
        let mat = "base";
        const table = cyl(ly - BASE_H - TABLE_H / 2, Math.hypot(lx, lz), TABLE_R, TABLE_H / 2);
        if (table < best) (best = table), (mat = "table");

        // Yoke, in its own frame
        const ya = lx * s.a[0] + lz * s.a[2];
        const yf = lx * s.f[0] + lz * s.f[2];
        const arm_y0 = BASE_H + TABLE_H;
        const arm_half = (PIVOT_Y - arm_y0) / 2 + 0.6;
        const arms = box(Math.abs(ya) - ARM_X, ly - arm_y0 - arm_half, yf, ARM_W, arm_half, ARM_D);
        if (arms < best) (best = arms), (mat = "yoke");

        // Drum and bolts, in the drum's frame
        const px = p[0] - s.pivot[0], py = p[1] - s.pivot[1], pz = p[2] - s.pivot[2];
        const u = px * s.d[0] + py * s.d[1] + pz * s.d[2];
        const v = px * s.a[0] + py * s.a[1] + pz * s.a[2];
        const t = px * s.w[0] + py * s.w[1] + pz * s.w[2];
        const r = Math.hypot(v, t);
        const drum = cyl(u, r, DRUM_R, DRUM_HALF);
        if (drum < best) (best = drum), (mat = u > DRUM_HALF - 0.25 && r < DRUM_R - 0.6 ? "lens" : "drum");
        const lip = cyl(u - (DRUM_HALF - LIP_LEN / 2), r, LIP_R, LIP_LEN / 2);
        if (lip < best) (best = lip), (mat = "lip");
        const bolts = cyl(Math.abs(v) - ARM_X - ARM_W - BOLT_LEN / 2, Math.hypot(u, t), BOLT_R, BOLT_LEN / 2);
        if (bolts < best) (best = bolts), (mat = "bolt");

        return { dist: best, mat, u };
    };

    // March a camera ray (from s.cam along dir) through the lamp; returns a character or null
    const march_lamp = (s, dir) => {
        const oc = [s.cam[0] - s.pivot[0], s.cam[1] - s.pivot[1], s.cam[2] - s.pivot[2]];
        const b = dot(oc, dir);
        const disc = b * b - (dot(oc, oc) - BOUND_R * BOUND_R);
        if (disc < 0) return null;
        let t = -b - Math.sqrt(disc);
        const t_end = -b + Math.sqrt(disc);
        for (let i = 0; i < 64 && t < t_end; i++) {
            const p = [s.cam[0] + dir[0] * t, s.cam[1] + dir[1] * t, s.cam[2] + dir[2] * t];
            const hit = lamp_sdf(s, p);
            if (hit.dist < 0.05) {
                if (hit.mat === "lens") return "@";
                const e = 0.05;
                const n = norm([
                    lamp_sdf(s, [p[0] + e, p[1], p[2]]).dist - lamp_sdf(s, [p[0] - e, p[1], p[2]]).dist,
                    lamp_sdf(s, [p[0], p[1] + e, p[2]]).dist - lamp_sdf(s, [p[0], p[1] - e, p[2]]).dist,
                    lamp_sdf(s, [p[0], p[1], p[2] + e]).dist - lamp_sdf(s, [p[0], p[1], p[2] - e]).dist,
                ]);
                let lit = 0.22 + 0.78 * Math.max(0, dot(n, KEY));
                if (hit.mat === "drum" && Math.abs(((hit.u + DRUM_HALF) % (2.6 * S)) - 1.3 * S) > 1.0 * S) lit *= 0.55; // cooling ribs
                if (hit.mat === "bolt") lit = Math.max(lit, 0.85);
                return LAMP_RAMP[clamp(Math.floor(lit * LAMP_RAMP.length), 0, LAMP_RAMP.length - 1)];
            }
            t += hit.dist;
        }
        return null;
    };

    // How much light a camera ray through wall point wp sees: the spot on the wall, and the beam in the air
    const light = (s, wp, dir, time) => {
        // Spot: a circle round where the beam meets the wall. A real slanted beam would stretch it into an ellipse,
        // but on a hero this small that reads as warping, so it stays round and only its size follows the distance.
        const hit_x = s.lens[0] + s.d[0] * s.to_wall;
        const hit_y = s.lens[1] + s.d[1] * s.to_wall;
        const q = Math.hypot(wp[0] - hit_x, wp[1] - hit_y) / (DRUM_R + s.to_wall * CONE);
        let spot = 0;
        if (q < 1.08) {
            const edge = clamp((1.08 - q) / 0.16, 0, 1); // soft rim
            spot = (0.5 + 0.38 * Math.pow(Math.min(q, 1), 6)) * edge; // brighter towards the rim
            spot += 0.05 * Math.sin(q * 9 - time * 2.2);
        }

        // Beam: the closest the ray comes to the beam's axis
        const w0 = [s.cam[0] - s.lens[0], s.cam[1] - s.lens[1], s.cam[2] - s.lens[2]];
        const b = dot(dir, s.d);
        const dd = dot(dir, w0);
        const e = dot(s.d, w0);
        const den = 1 - b * b;
        let beam = 0;
        if (den > 1e-6) {
            const tr = (b * e - dd) / den;
            const sa = clamp((e - b * dd) / den, 0, s.to_wall);
            const gap = Math.hypot(
                s.cam[0] + dir[0] * tr - (s.lens[0] + s.d[0] * sa),
                s.cam[1] + dir[1] * tr - (s.lens[1] + s.d[1] * sa),
                s.cam[2] + dir[2] * tr - (s.lens[2] + s.d[2] * sa),
            );
            const q = gap / (DRUM_R + sa * CONE);
            if (q < 1) {
                const fade = 1 - 0.65 * (sa / s.to_wall);
                beam = Math.pow(1 - q * q, 1.4) * 0.55 * fade;
                beam += 0.06 * fade * Math.sin(sa * 0.35 - time * 3 + q * 2);
            }
        }
        return { spot, beam };
    };

    // How each kind of cell is coloured: the spot reads stronger than the haze of the beam, and both fade almost
    // away behind text so the hero stays readable.
    const INK = {
        lamp: "text-black",
        spot: "text-black/45",
        beam: "text-black/20",
        spot_behind_text: "text-black/12",
        beam_behind_text: "text-black/8",
    };

    // Rows of cells; each cell is [char, ink]. behind_text(col, row): whether text covers that cell.
    const render = (cols, rows, aspect, aim, time, behind_text = () => false) => {
        const s = scene(cols, rows, aspect, aim);
        const grid = [];
        for (let row = 0; row < rows; row++) {
            const cells = [];
            for (let col = 0; col < cols; col++) {
                const wp = [col + 0.5, (rows - row - 0.5) * aspect]; // where this cell sits on the wall
                const dir = norm([wp[0] - s.cam[0], wp[1] - s.cam[1], -s.cam[2]]);
                const ch = march_lamp(s, dir);
                if (ch) {
                    cells.push([ch, INK.lamp]);
                    continue;
                }
                const { spot, beam } = light(s, wp, dir, time);
                const i = clamp(Math.max(spot, beam), 0, 1);
                const kind = spot >= beam ? "spot" : "beam";
                const ink = behind_text(col, row) ? INK[kind + "_behind_text"] : INK[kind];
                cells.push([LIGHT_RAMP[Math.floor(i * (LIGHT_RAMP.length - 1) + 0.3)], ink]);
            }
            grid.push(cells);
        }
        return grid;
    };

    // Where the spot wanders when nobody is steering it, as a wall point
    const wander = (cols, rows, aspect, time) => [
        cols * (0.42 + 0.3 * Math.sin(time * 0.21) + 0.08 * Math.sin(time * 0.53 + 1)),
        rows * aspect * (0.6 + 0.2 * Math.sin(time * 0.33 + 2)),
    ];

    if (typeof document === "undefined") {
        module.exports = { render, wander };
        return;
    }

    const pre = document.querySelector("[data-floodlight]");
    if (!pre || pre.dataset.started) return;
    pre.dataset.started = "1";
    const hero = pre.parentElement;

    const esc = (ch) => (ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === "&" ? "&amp;" : ch);
    const to_html = (grid) =>
        grid
            .map((cells) => {
                let html = "";
                let open = null;
                for (const [ch, ink] of cells) {
                    if (ch === " ") {
                        html += ch; // blank cells need no colour, so runs stay long
                        continue;
                    }
                    if (ink !== open) {
                        if (open !== null) html += "</span>";
                        html += `<span class="${ink}">`;
                        open = ink;
                    }
                    html += esc(ch);
                }
                return open === null ? html : html + "</span>";
            })
            .join("\n");

    // Grid size from the font: a probe run of characters gives a cell's width, the line height its height
    let cols = 0, rows = 0, aspect = 2, cell_w = 7, cell_h = 14;
    const measure = () => {
        const probe = document.createElement("span");
        probe.textContent = "M".repeat(50);
        pre.replaceChildren(probe);
        const width = probe.getBoundingClientRect().width;
        pre.replaceChildren();
        if (!width) return (cols = 0), false; // hidden on this screen size
        cell_w = width / 50;
        cell_h = parseFloat(getComputedStyle(pre).lineHeight) || cell_w * 2;
        aspect = cell_h / cell_w;
        cols = Math.ceil(hero.clientWidth / cell_w);
        rows = Math.ceil(hero.clientHeight / cell_h);
        map_text();
        return true;
    };

    // Which cells the hero's text, logo and links cover: every line box of every text node, plus the svgs,
    // with a cell of margin left and right
    let text_cells = new Uint8Array(0);
    const map_text = () => {
        text_cells = new Uint8Array(cols * rows);
        const origin = hero.getBoundingClientRect();
        const mark = (r) => {
            if (!r.width || !r.height) return;
            const c0 = Math.max(0, Math.floor((r.left - origin.left) / cell_w) - 1);
            const c1 = Math.min(cols - 1, Math.ceil((r.right - origin.left) / cell_w));
            const r0 = Math.max(0, Math.floor((r.top - origin.top) / cell_h));
            const r1 = Math.min(rows - 1, Math.ceil((r.bottom - origin.top) / cell_h) - 1);
            for (let row = r0; row <= r1; row++) text_cells.fill(1, row * cols + c0, row * cols + c1 + 1);
        };
        const walker = document.createTreeWalker(hero, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (!node.textContent.trim() || pre.contains(node) || node.parentElement.closest("script")) continue;
            range.selectNodeContents(node);
            for (const r of range.getClientRects()) mark(r);
        }
        for (const svg of hero.querySelectorAll("svg")) mark(svg.getBoundingClientRect());
        for (const button of hero.querySelectorAll("a[class*='bg-']")) mark(button.getBoundingClientRect());
    };
    const behind_text = (col, row) => text_cells[row * cols + col] === 1;
    document.fonts?.ready.then(() => cols && map_text()); // line boxes move once the web font arrives

    const draw = (aim, time) => (pre.innerHTML = to_html(render(cols, rows, aspect, aim, time, behind_text)));

    // Paused: the loop stops and the lamp rests aimed at the open space between the text and the lamp.
    // Remembered between visits; with reduced motion it starts paused.
    const neutral = () => [cols * 0.62, rows * aspect * 0.74];
    const STORE = "floodlight-paused";
    let paused = matchMedia("(prefers-reduced-motion: reduce)").matches;
    try {
        const stored = localStorage.getItem(STORE);
        if (stored !== null) paused = stored === "1";
    } catch {} // storage can be off

    const toggle = hero.querySelector("[data-floodlight-toggle]");
    const ICON_PAUSE = '<svg viewBox="0 0 16 16" class="size-3" fill="currentColor"><rect x="3" y="2" width="3.5" height="12"/><rect x="9.5" y="2" width="3.5" height="12"/></svg>';
    const ICON_PLAY = '<svg viewBox="0 0 16 16" class="size-3" fill="currentColor"><path d="M4 2l10 6-10 6z"/></svg>';
    const show_state = () => {
        if (!toggle) return;
        const label = paused ? toggle.dataset.labelPlay : toggle.dataset.labelPause;
        toggle.innerHTML = paused ? ICON_PLAY : ICON_PAUSE;
        toggle.setAttribute("aria-label", label);
        toggle.title = label; // the tooltip
    };
    if (toggle) {
        toggle.hidden = false; // only useful with the script running, so the page ships it hidden
        show_state();
    }

    measure();

    let cursor = null;
    let last_move = 0;
    hero.addEventListener("pointermove", (e) => {
        const r = pre.getBoundingClientRect();
        cursor = [(e.clientX - r.left) / cell_w, rows * aspect - (e.clientY - r.top) / cell_w];
        last_move = performance.now();
    });
    hero.addEventListener("pointerleave", () => (cursor = null));
    let visible = true;
    new IntersectionObserver(([entry]) => (visible = entry.isIntersecting)).observe(pre);

    let aim = paused ? neutral() : wander(cols, rows, aspect, performance.now() / 1000);
    let drawn = 0;
    let running = false;

    const tick = (now) => {
        if (!pre.isConnected) return removeEventListener("resize", on_resize); // navigated away (htmx boost)
        if (now - drawn < 33) return requestAnimationFrame(tick); // about 30 fps is plenty
        const dt = Math.min(0.1, (now - drawn) / 1000);
        drawn = now;
        if (!visible || document.hidden || !cols) return requestAnimationFrame(tick);

        const time = now / 1000;
        const following = !paused && cursor !== null && now - last_move < 2500;
        const target = paused ? neutral() : following ? cursor : wander(cols, rows, aspect, time);
        const ease = 1 - Math.exp(-dt * (paused ? 3 : following ? 7 : 1.5));
        aim = [aim[0] + (target[0] - aim[0]) * ease, aim[1] + (target[1] - aim[1]) * ease];
        draw(aim, time);

        // Once paused and settled, stop the loop: nothing runs until play
        if (paused && Math.hypot(target[0] - aim[0], target[1] - aim[1]) < 0.3) return (running = false);
        requestAnimationFrame(tick);
    };
    const start = () => {
        if (running) return;
        running = true;
        drawn = performance.now() - 33;
        requestAnimationFrame(tick);
    };

    const on_resize = () => {
        if (!measure()) return pre.replaceChildren();
        if (paused && !running) draw((aim = neutral()), 0); // the still frame, redrawn for the new size
    };
    addEventListener("resize", on_resize);

    toggle?.addEventListener("click", () => {
        paused = !paused;
        try {
            localStorage.setItem(STORE, paused ? "1" : "0");
        } catch {}
        show_state();
        start(); // playing: runs on; pausing: eases to the neutral aim, then stops
    });

    if (paused) {
        if (cols) draw(aim, 0);
    } else start();
})();
