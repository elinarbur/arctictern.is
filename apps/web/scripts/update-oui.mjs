// Rebuilds data/oui.tsv (MAC address prefix -> vendor) from the IEEE MA-L registry.
//
//   pnpm --filter @arctictern/web oui:update            downloads https://standards-oui.ieee.org/oui/oui.csv
//   pnpm --filter @arctictern/web oui:update oui.csv    or uses a file you've downloaded
//
// The output is one "OUI<TAB>Organization" line per assignment, sorted, for src/dcim/oui.ts to load.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SOURCE = "https://standards-oui.ieee.org/oui/oui.csv";
const out = fileURLToPath(new URL("../data/oui.tsv", import.meta.url));

const text = process.argv[2]
    ? readFileSync(process.argv[2], "utf8")
    : await fetch(SOURCE, { headers: { "User-Agent": "Mozilla/5.0 (compatible; oui-update)" } }).then((r) => {
          if (!r.ok) throw new Error(`${SOURCE}: HTTP ${r.status}`);
          return r.text();
      });

/** Minimal CSV: quoted fields with "" escapes, one record per line (the registry has no line breaks in fields). */
const parse = (line) => {
    const fields = [];
    let cur = "";
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (quoted) {
            if (c === '"' && line[i + 1] === '"') (cur += '"'), i++;
            else if (c === '"') quoted = false;
            else cur += c;
        } else if (c === '"') quoted = true;
        else if (c === ",") fields.push(cur), (cur = "");
        else cur += c;
    }
    fields.push(cur);
    return fields;
};

const rows = new Map();
for (const line of text.split(/\r?\n/).slice(1)) {
    if (!line.trim()) continue;
    const [registry, assignment, name] = parse(line);
    if (registry !== "MA-L" || !/^[0-9A-F]{6}$/.test(assignment)) continue;
    rows.set(assignment, name.replace(/\s+/g, " ").trim());
}

const lines = [...rows].sort(([a], [b]) => a.localeCompare(b)).map(([oui, name]) => `${oui}\t${name}`);
writeFileSync(out, `# IEEE MA-L assignments (${SOURCE}), ${new Date().toISOString().slice(0, 10)}. Rebuild: pnpm oui:update\n${lines.join("\n")}\n`);
console.log(`${lines.length} OUIs -> ${out}`);
