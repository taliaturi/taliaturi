// Builds a signed release of Taliaturi and publishes it where installed copies look for updates.
//
//   npm run release:build -- notes.md   builds the installers, signs them and writes latest.json
//   npm run release:publish             uploads them as a release of the public repository
//
// Raise the version in package.json, src-tauri/Cargo.toml and src-tauri/tauri.conf.json first.

import { execFileSync, execSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const REPOSITORY = "taliaturi/taliaturi";
const KEY = process.env.TAURI_SIGNING_PRIVATE_KEY_PATH ?? join(homedir(), ".tauri", "taliaturi.key");
const BUNDLE = "src-tauri/target/release/bundle";
const MANIFEST = join(BUNDLE, "latest.json");

function fail(message) {
  console.error(message);
  process.exit(1);
}

// The version, the same in the three places that carry it.
function version() {
  const app = JSON.parse(readFileSync("package.json", "utf8")).version;
  const tauri = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")).version;
  const cargo = readFileSync("src-tauri/Cargo.toml", "utf8").match(/^version = "(.+)"$/m)?.[1];
  if (app !== tauri || app !== cargo) {
    fail(`The versions differ: package.json ${app}, tauri.conf.json ${tauri}, Cargo.toml ${cargo}.`);
  }
  return app;
}

// Only the setup program is published: one kind of installation, which updates install over.
const setupName = (v) => `Taliaturi_${v}_x64-setup.exe`;
const setupOf = (v) => join(BUNDLE, "nsis", setupName(v));

function build(notesFile) {
  if (!notesFile || !existsSync(notesFile)) fail("Give the file with what changed: npm run release:build -- notes.md");
  if (!existsSync(KEY)) fail(`The signing key isn't at ${KEY}.`);
  const v = version();

  execSync("npm run tauri build", {
    stdio: "inherit",
    env: {
      ...process.env,
      TAURI_SIGNING_PRIVATE_KEY: readFileSync(KEY, "utf8").trim(),
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "",
      CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? "2",
    },
  });

  // Installed copies update with the setup program, which needs no administrator rights.
  const setup = setupOf(v);
  const manifest = {
    version: v,
    notes: readFileSync(notesFile, "utf8").trim(),
    pub_date: new Date().toISOString(),
    platforms: {
      "windows-x86_64": {
        signature: readFileSync(`${setup}.sig`, "utf8").trim(),
        url: `https://github.com/${REPOSITORY}/releases/download/v${v}/${setupName(v)}`,
      },
    },
  };
  writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`\nTaliaturi ${v} is ready to publish: npm run release:publish`);
}

function publish() {
  const v = version();
  const setup = setupOf(v);
  for (const file of [setup, `${setup}.sig`, MANIFEST]) {
    if (!existsSync(file)) fail(`${file} is missing: run npm run release:build first.`);
  }
  const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
  if (manifest.version !== v) fail(`latest.json is for ${manifest.version}, not ${v}: build again.`);

  const notes = join(BUNDLE, "notes.md");
  writeFileSync(notes, manifest.notes);
  execFileSync(
    "gh",
    [
      "release",
      "create",
      `v${v}`,
      "--repo",
      REPOSITORY,
      "--title",
      `Taliaturi ${v}`,
      "--notes-file",
      notes,
      setup,
      `${setup}.sig`,
      MANIFEST,
    ],
    { stdio: "inherit" },
  );
  console.log(`\nPublished: https://github.com/${REPOSITORY}/releases/tag/v${v}`);
}

const [command, argument] = process.argv.slice(2);
if (command === "build") build(argument);
else if (command === "publish") publish();
else fail("Use build or publish.");
