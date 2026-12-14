// Writes src/generated/third-party-licenses.txt: the licence of every crate and npm package built into the
// application, which the installers must carry and the settings show. Run before every build (npm run build).
//
// The crates are those of the platforms the application is built for, without the ones used only to build or
// test it; the npm packages are the dependencies, with the two build tools whose code ends up in the bundle.
// A package's own licence files are used; one that ships none gets the standard text of its licence (the first
// of MIT, Apache-2.0, BSD-3-Clause, MPL-2.0 its expression allows), with its authors as the copyright holders.

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STANDARD = join(ROOT, "scripts", "licenses");
const OUT = join(ROOT, "src", "generated", "third-party-licenses.txt");

const PLATFORMS = ["x86_64-pc-windows-msvc", "x86_64-unknown-linux-gnu", "x86_64-apple-darwin", "aarch64-apple-darwin"];
const LICENCE_FILE = /^(licen[cs]e|copying|notice|unlicense|copyright)(?!.*\.spdx$)/i;
const FALLBACK_ORDER = ["MIT", "Apache-2.0", "BSD-3-Clause", "MPL-2.0"];

const normalize = (text) => text.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();

function licenceFiles(dir) {
  return readdirSync(dir)
    .filter((name) => LICENCE_FILE.test(name) && statSync(join(dir, name)).isFile())
    .sort()
    .map((name) => normalize(readFileSync(join(dir, name), "utf8")));
}

// The standard text of one licence the expression allows, the copyright line filled in with the authors.
function standardText(pkg) {
  const id = FALLBACK_ORDER.find((candidate) => new RegExp(`(^|[^\\w.-])${candidate}($|[^\\w.-])`).test(pkg.license));
  if (!id) throw new Error(`${pkg.name} ${pkg.version} has no licence file and no licence with a standard text: ${pkg.license}`);
  const holders = pkg.authors.length > 0 ? pkg.authors.join(", ") : `the ${pkg.name} authors`;
  return normalize(readFileSync(join(STANDARD, `${id}.txt`), "utf8"))
    .replace("Copyright (c) <year> <copyright holders>", `Copyright (c) ${holders}`)
    .replace("Copyright (c) <year> <owner>.", `Copyright (c) ${holders}.`);
}

const withoutEmails = (authors) => authors.map((author) => author.replace(/\s*<[^>]*>/g, "").trim()).filter(Boolean);

function crates() {
  const args = ["metadata", "--format-version", "1", "--locked", "--manifest-path", join(ROOT, "src-tauri", "Cargo.toml")];
  for (const platform of PLATFORMS) args.push("--filter-platform", platform);
  const metadata = JSON.parse(execFileSync("cargo", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }));
  const packages = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));

  // From the application, through the dependencies it is built with (not those of build scripts or tests).
  const reached = new Set();
  const pending = [metadata.resolve.root];
  while (pending.length > 0) {
    const id = pending.pop();
    if (reached.has(id)) continue;
    reached.add(id);
    for (const dep of nodes.get(id).deps) {
      if (dep.dep_kinds.some((kind) => kind.kind === null)) pending.push(dep.pkg);
    }
  }

  return [...reached]
    .map((id) => packages.get(id))
    .filter((pkg) => pkg.source !== null)
    .map((pkg) => ({
      name: pkg.name,
      version: pkg.version,
      license: pkg.license ?? "",
      authors: withoutEmails(pkg.authors ?? []),
      dir: dirname(pkg.manifest_path),
    }));
}

function npmPackages() {
  const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"));
  const bundled = new Set(["node_modules/tailwindcss", "node_modules/vite"]);
  return Object.entries(lock.packages)
    .filter(([path, entry]) => path !== "" && ((!entry.dev && !entry.devOptional) || bundled.has(path)))
    .map(([path, entry]) => {
      const dir = join(ROOT, path);
      const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      const author = typeof manifest.author === "string" ? manifest.author : manifest.author?.name;
      return {
        name: manifest.name,
        version: manifest.version,
        license: entry.license ?? manifest.license ?? "",
        authors: withoutEmails(author ? [author] : []),
        dir,
      };
    });
}

// Vite's licence file goes on with the licences of what its command line bundles, none of which is in the
// application.
function texts(pkg) {
  const files = licenceFiles(pkg.dir);
  if (pkg.name === "vite") return [files[0].split(/\n# Licenses of bundled dependencies/)[0].trim()];
  return files.length > 0 ? files : [standardText(pkg)];
}

const rustStd = {
  name: "Rust standard library",
  version: "",
  license: "MIT OR Apache-2.0",
  texts: [
    normalize(readFileSync(join(STANDARD, "MIT.txt"), "utf8")).replace(
      "Copyright (c) <year> <copyright holders>",
      "Copyright (c) The Rust Project Contributors",
    ),
    normalize(readFileSync(join(STANDARD, "Apache-2.0.txt"), "utf8")),
  ],
};

const all = [
  rustStd,
  ...[...crates(), ...npmPackages()]
    .sort((a, b) => a.name.localeCompare(b.name, "en") || a.version.localeCompare(b.version, "en"))
    .map((pkg) => ({ ...pkg, texts: texts(pkg) })),
];

// Each text once, after the packages that carry it; texts differing only in how their lines are wrapped are
// the same text.
const byText = new Map();
for (const pkg of all) {
  for (const text of pkg.texts) {
    const key = text.replace(/\s+/g, " ");
    if (!byText.has(key)) byText.set(key, { text, packages: [] });
    byText.get(key).packages.push(pkg);
  }
}

const label = (pkg) => (pkg.version ? `${pkg.name} ${pkg.version}` : pkg.name);
const rule = "=".repeat(80);
const lines = [
  "Third-party software in Taliaturi",
  "",
  "Taliaturi is free software under the GNU General Public License, version 3. It is built with the",
  "software listed below, each under its own licence, whose text follows the list.",
  "",
  ...all.map((pkg) => `${label(pkg)}  (${pkg.license || "see its licence below"})`),
];
for (const { text, packages } of byText.values()) {
  lines.push("", rule, "", `Used by: ${packages.map(label).join(", ")}`, "", text);
}

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, `${lines.join("\n")}\n`);
console.log(`${all.length} packages, ${byText.size} licence texts: ${OUT}`);
