import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const packageVersion = JSON.parse(
  readFileSync("package.json", "utf8"),
).version;
const tauriVersion = JSON.parse(
  readFileSync("src-tauri/tauri.conf.json", "utf8"),
).version;
const cargoVersion = readFileSync("src-tauri/Cargo.toml", "utf8").match(
  /^version\s*=\s*"([^"]+)"/m,
)?.[1];
const expectedVersion = process.argv[2]?.replace(/^v/, "");

assert(packageVersion, "package.json is missing a version");
assert(tauriVersion, "src-tauri/tauri.conf.json is missing a version");
assert(cargoVersion, "src-tauri/Cargo.toml is missing a package version");

const versions = {
  "package.json": packageVersion,
  "src-tauri/tauri.conf.json": tauriVersion,
  "src-tauri/Cargo.toml": cargoVersion,
};
const uniqueVersions = new Set(Object.values(versions));
assert.equal(
  uniqueVersions.size,
  1,
  `Version mismatch: ${JSON.stringify(versions)}`,
);

if (expectedVersion) {
  assert.equal(
    expectedVersion,
    tauriVersion,
    `Release tag v${expectedVersion} does not match app version ${tauriVersion}`,
  );
}

console.log(`Version verified: ${tauriVersion}`);
