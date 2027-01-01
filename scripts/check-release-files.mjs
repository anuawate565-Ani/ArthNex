#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const manifestPath = path.join(root, "RELEASE_MANIFEST.md");
const ciPath = path.join(root, ".github/workflows/ci.yml");

const manifest = fs.readFileSync(manifestPath, "utf8");
const listedFiles = Array.from(manifest.matchAll(/^- `([^`]+)`$/gm)).map((m) => m[1]);
const listedSet = new Set(listedFiles);

// Enumerate all source, test, migration, and script files on disk (excluding supabase/.temp/)
function walk(dirRel) {
  const full = path.join(root, dirRel);
  if (!fs.existsSync(full)) return [];
  const results = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const rel = path.posix.join(dirRel, entry.name);
    if (rel.startsWith("supabase/.temp")) continue;
    if (entry.isDirectory()) {
      results.push(...walk(rel));
    } else {
      results.push(rel);
    }
  }
  return results;
}

const diskFiles = [
  ...walk("src"),
  ...walk("supabase/migrations"),
  ...walk("supabase/tests"),
  ...walk("scripts"),
].sort();

const unmanifested = diskFiles.filter((f) => !listedSet.has(f));
const missing = listedFiles.filter((rel) => !fs.existsSync(path.join(root, rel)));

let trackedSet = new Set();
try {
  const out = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" });
  trackedSet = new Set(
    out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
  );
} catch {
  trackedSet = new Set();
}

const tracked = [];
const untracked = [];
for (const rel of listedFiles) {
  if (!fs.existsSync(path.join(root, rel))) continue;
  if (trackedSet.has(rel)) tracked.push(rel);
  else untracked.push(rel);
}

const ci = fs.readFileSync(ciPath, "utf8");
const migFiles = fs
  .readdirSync(path.join(root, "supabase/migrations"))
  .filter((f) => /^\d{3}_.+\.sql$/.test(f) && !f.endsWith("_rollback.sql"))
  .sort();
const testFiles = fs
  .readdirSync(path.join(root, "supabase/tests"))
  .filter((f) => f.endsWith(".sql"))
  .sort();

const missingInCiMigrations = migFiles.filter((m) => !ci.includes(m));
const missingInCiTests = testFiles.filter((t) => !ci.includes(t));

// Verify rollback coverage for migrations 006+
const missingRollbacks = migFiles
  .filter((m) => Number(m.slice(0, 3)) >= 6)
  .filter((m) => {
    const rb = m.replace(/\.sql$/, "_rollback.sql");
    return !fs.existsSync(path.join(root, "supabase/migrations", rb));
  });

console.log(
  `Manifest summary: ${listedFiles.length} listed | ${tracked.length} GIT_TRACKED | ${untracked.length} UNTRACKED | ${missing.length} MISSING | ${unmanifested.length} UNMANIFESTED`
);
console.log(
  `CI coverage: ${migFiles.length - missingInCiMigrations.length}/${migFiles.length} migrations | ${testFiles.length - missingInCiTests.length}/${testFiles.length} pgTAP suites`
);

if (
  missing.length ||
  unmanifested.length ||
  missingInCiMigrations.length ||
  missingInCiTests.length ||
  missingRollbacks.length
) {
  console.error("Release manifest check FAILED:");
  if (missing.length) console.error("MISSING on disk:", missing);
  if (unmanifested.length) console.error("UNMANIFESTED on disk:", unmanifested);
  if (missingInCiMigrations.length) {
    console.error("Migrations missing from CI:", missingInCiMigrations);
  }
  if (missingInCiTests.length) {
    console.error("pgTAP suites missing from CI:", missingInCiTests);
  }
  if (missingRollbacks.length) {
    console.error("Migrations missing rollback script:", missingRollbacks);
  }
  process.exit(1);
}

if (untracked.length > 0) {
  console.log(
    `NOTE: ${untracked.length} manifest file(s) exist locally but are UNTRACKED in Git — a clean checkout is NOT ready until reviewed and committed by a human.`
  );
} else {
  console.log("All manifest files are tracked in Git.");
}
