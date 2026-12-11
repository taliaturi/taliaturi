// Runs the integration tests against several versions of the MongoDB server, each as a standalone
// server and as a one-member replica set.
//
//   npm run test:servers -- 6.0 7.0 8.0 9.0       every version given, both ways
//   npm run test:servers -- 7.0 --replica-set     one way only (or --standalone)
//
// Each version is the latest release of that series, found in MongoDB's list of downloads. Only the
// server binary is kept, in a cache outside the repository (TALIATURI_TEST_CACHE to choose it):
// from the Windows archives, which are large, it is read alone with ranged requests; on Linux, the
// archive for the closest Ubuntu release is downloaded and the binary taken out of it.

import { execFileSync, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, inflateRawSync } from "node:zlib";

const DOWNLOADS = "https://downloads.mongodb.org/full.json";
const WINDOWS = process.platform === "win32";
const BINARY = WINDOWS ? "mongod.exe" : "mongod";
const CACHE =
  process.env.TALIATURI_TEST_CACHE ??
  (WINDOWS
    ? join(process.env.LOCALAPPDATA ?? homedir(), "Taliaturi", "test-servers")
    : join(homedir(), ".cache", "taliaturi", "test-servers"));

function fail(message) {
  console.error(message);
  process.exit(1);
}

// MongoDB's list of every release, kept for a day.
async function releases() {
  const file = join(CACHE, "full.json");
  if (!existsSync(file) || Date.now() - statSync(file).mtimeMs > 24 * 3600 * 1000) {
    const response = await fetch(DOWNLOADS);
    if (!response.ok) fail(`Could not read the list of MongoDB releases: ${response.status}`);
    mkdirSync(CACHE, { recursive: true });
    writeFileSync(file, await response.text());
  }
  return JSON.parse(readFileSync(file, "utf8")).versions;
}

// "ubuntu2204" on Ubuntu 22.04; the server is built for a few Ubuntu releases only.
function ubuntuRelease() {
  const osRelease = existsSync("/etc/os-release") ? readFileSync("/etc/os-release", "utf8") : "";
  const id = osRelease.match(/^ID=(.*)$/m)?.[1];
  const version = osRelease.match(/^VERSION_ID="?([\d.]+)"?$/m)?.[1];
  if (id !== "ubuntu" || !version) fail("On Linux, only Ubuntu is handled.");
  return Number(version.replace(".", ""));
}

// The latest release of a series ("7.0") and its archive for this machine.
function pick(versions, series) {
  const numbers = (version) => version.split(".").map(Number);
  const candidates = versions
    .filter((release) => release.production_release && release.version.startsWith(`${series}.`) && /^\d+\.\d+\.\d+$/.test(release.version))
    .sort((a, b) => numbers(b.version)[2] - numbers(a.version)[2]);
  if (candidates.length === 0) fail(`MongoDB has no release ${series}.`);

  const release = candidates[0];
  const forThisMachine = release.downloads.filter((download) => download.arch === "x86_64" && ["base", "targeted"].includes(download.edition));
  let download;
  if (WINDOWS) {
    download = forThisMachine.find((candidate) => candidate.target?.startsWith("windows"));
  } else {
    // The newest Ubuntu build not newer than this machine.
    const own = ubuntuRelease();
    download = forThisMachine
      .filter((candidate) => /^ubuntu\d{4}$/.test(candidate.target ?? "") && Number(candidate.target.slice(6)) <= own)
      .sort((a, b) => Number(b.target.slice(6)) - Number(a.target.slice(6)))[0];
  }
  if (!download) fail(`MongoDB ${release.version} has no server for this machine.`);
  return { version: release.version, url: download.archive.url };
}

async function bytes(url, from, to) {
  const response = await fetch(url, { headers: { Range: `bytes=${from}-${to}` } });
  if (response.status !== 206) fail(`The server of ${url} doesn't answer ranged requests (${response.status}).`);
  return Buffer.from(await response.arrayBuffer());
}

// Reads one file out of a ZIP archive on the web, without downloading the rest: the directory at the
// end of the archive says where the file is, then only its compressed bytes are fetched.
async function fromZip(url, endsWith) {
  const size = Number((await fetch(url, { method: "HEAD" })).headers.get("content-length"));
  const tail = await bytes(url, Math.max(0, size - 65_557), size - 1);
  const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) fail(`${url} doesn't look like a ZIP archive.`);
  const directorySize = tail.readUInt32LE(end + 12);
  const directoryStart = tail.readUInt32LE(end + 16);
  if (directoryStart === 0xffffffff) fail(`${url} is a ZIP64 archive, which isn't handled.`);

  const directory = await bytes(url, directoryStart, directoryStart + directorySize - 1);
  for (let at = 0; at < directory.length && directory.readUInt32LE(at) === 0x02014b50; ) {
    const method = directory.readUInt16LE(at + 10);
    const crc = directory.readUInt32LE(at + 16);
    const compressed = directory.readUInt32LE(at + 20);
    const nameLength = directory.readUInt16LE(at + 28);
    const extraLength = directory.readUInt16LE(at + 30);
    const commentLength = directory.readUInt16LE(at + 32);
    const header = directory.readUInt32LE(at + 42);
    const name = directory.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (!name.endsWith(endsWith)) continue;

    const local = await bytes(url, header, header + 29);
    const dataStart = header + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
    const data = await bytes(url, dataStart, dataStart + compressed - 1);
    const content = method === 8 ? inflateRawSync(data) : data;
    if (crc32(content) !== crc) fail(`${name} came out of ${url} damaged.`);
    return content;
  }
  fail(`${url} has no file ending in ${endsWith}.`);
}

// The path of the server binary of a series, downloaded the first time.
async function server(versions, series) {
  const { version, url } = pick(versions, series);
  const directory = join(CACHE, version);
  const binary = join(directory, BINARY);
  if (existsSync(binary)) return { version, binary };

  console.log(`Downloading the server of MongoDB ${version}…`);
  mkdirSync(directory, { recursive: true });
  if (WINDOWS) {
    writeFileSync(binary, await fromZip(url, `/bin/${BINARY}`));
  } else {
    const archive = join(tmpdir(), `mongodb-${version}.tgz`);
    const response = await fetch(url);
    if (!response.ok) fail(`Could not download ${url}: ${response.status}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(archive));
    execFileSync("tar", ["-xzf", archive, "-C", directory, "--strip-components=2", "--wildcards", `*/bin/${BINARY}`]);
    rmSync(archive);
  }
  return { version, binary };
}

const args = process.argv.slice(2);
const series = args.filter((arg) => /^\d+\.\d+$/.test(arg));
const unknown = args.filter((arg) => !series.includes(arg) && !["--standalone", "--replica-set"].includes(arg));
if (series.length === 0 || unknown.length > 0) fail("Give the versions to test, such as: npm run test:servers -- 7.0 8.0 [--standalone | --replica-set]");
const ways = args.includes("--standalone") ? [false] : args.includes("--replica-set") ? [true] : [false, true];

const versions = await releases();
const results = [];
for (const wanted of series) {
  const { version, binary } = await server(versions, wanted);
  for (const replicaSet of ways) {
    const label = `MongoDB ${version}, ${replicaSet ? "replica set" : "standalone"}`;
    console.log(`\n=== ${label}`);
    const run = spawnSync(
      "cargo",
      ["test", "--manifest-path", "src-tauri/Cargo.toml", "--features", "integration-tests", "integration_tests"],
      {
        stdio: "inherit",
        env: { ...process.env, TALIATURI_TEST_MONGOD: binary, TALIATURI_TEST_REPLICA_SET: replicaSet ? "1" : "0" },
      },
    );
    results.push({ label, passed: run.status === 0 });
  }
}

console.log();
for (const { label, passed } of results) console.log(`${passed ? "passed" : "FAILED"}  ${label}`);
if (results.some((result) => !result.passed)) process.exit(1);
