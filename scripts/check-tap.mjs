#!/usr/bin/env node
/**
 * Strict TAP (pgTAP) output validator.
 * Rejects failing assertions (including whitespace-prefixed), incomplete or
 * mismatched plans, duplicate/out-of-order test numbers, unexpected skips,
 * bailouts, failure diagnostics, SQL errors, and malformed lines.
 *
 * Usage:
 *   psql -q -t -A -v ON_ERROR_STOP=1 -f test.sql | node scripts/check-tap.mjs --suite test.sql
 *   node scripts/check-tap.mjs --file path/to/output.tap --suite test.sql
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function validateTapOutput(rawText, options = {}) {
  const suite = options.suite ?? "<tap>";
  const allowSkip = options.allowSkip === true;
  const errors = [];
  const rawLines = String(rawText ?? "").split(/\r?\n/);

  let planCount = null;
  let planOccurrences = 0;
  let planLineIndex = -1;
  let bailOut = false;
  let okCount = 0;
  let notOkCount = 0;
  let skipCount = 0;
  let seenAssertionNumbers = new Set();
  let lastAssertionNum = 0;

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i];
    const line = rawLine.trim();
    if (line === "") continue;

    // SQL / psql errors that might appear on stdout
    if (/^(?:ERROR|FATAL|PANIC|psql:)\s*:/i.test(line)) {
      errors.push(`${suite}:${i + 1}: SQL error output detected: ${line}`);
      continue;
    }

    // TAP version header (optional)
    if (/^TAP version \d+$/i.test(line)) {
      continue;
    }

    // Bail out
    if (/^Bail out!/i.test(line)) {
      bailOut = true;
      errors.push(`${suite}:${i + 1}: TAP bailout detected: ${line}`);
      continue;
    }

    // Plan line (1..N)
    const planMatch = line.match(/^1\.\.(\d+)(?:\s*#.*)?$/);
    if (planMatch) {
      planOccurrences++;
      const n = Number(planMatch[1]);
      if (planOccurrences > 1) {
        errors.push(`${suite}:${i + 1}: Duplicate TAP plan line: ${line}`);
      } else {
        planCount = n;
        planLineIndex = i;
      }
      continue;
    }

    // Assertion line: "ok ..." or "not ok ..." (catches leading whitespace after trim!)
    const assertionMatch = line.match(/^(not ok|ok)(?:\s+(\d+))?(?:\s+(.*))?$/);
    if (assertionMatch) {
      const status = assertionMatch[1];
      const explicitNum = assertionMatch[2] ? Number(assertionMatch[2]) : null;
      const rest = assertionMatch[3] ?? "";

      const num = explicitNum ?? lastAssertionNum + 1;
      if (explicitNum === null) {
        errors.push(`${suite}:${i + 1}: Missing assertion number: ${line}`);
      } else if (seenAssertionNumbers.has(explicitNum)) {
        errors.push(`${suite}:${i + 1}: Duplicate assertion number ${explicitNum}: ${line}`);
      } else if (explicitNum !== lastAssertionNum + 1) {
        errors.push(
          `${suite}:${i + 1}: Out-of-order assertion number ${explicitNum} (expected ${lastAssertionNum + 1}): ${line}`
        );
      }
      seenAssertionNumbers.add(num);
      lastAssertionNum = Math.max(lastAssertionNum, num);

      const isSkip = /#\s*SKIP\b/i.test(rest);
      const isTodo = /#\s*TODO\b/i.test(rest);
      if (isSkip) {
        skipCount++;
        if (!allowSkip) {
          errors.push(`${suite}:${i + 1}: Unexpected SKIP directive: ${line}`);
        }
      }
      if (isTodo) {
        errors.push(`${suite}:${i + 1}: Unexpected TODO directive: ${line}`);
      }

      if (status === "not ok") {
        notOkCount++;
        errors.push(`${suite}:${i + 1}: Failed assertion: ${line}`);
      } else {
        okCount++;
      }
      continue;
    }

    // Diagnostic comments
    if (line.startsWith("#")) {
      if (
        /^#\s*Looks like you (?:planned|failed)\b/i.test(line) ||
        /^#\s*Failed test\b/i.test(line)
      ) {
        errors.push(`${suite}:${i + 1}: Failure diagnostic: ${line}`);
      }
      continue;
    }

    // Reject anything else as malformed TAP (catches stray psql output, alignment borders, unparseable rows)
    errors.push(`${suite}:${i + 1}: Malformed TAP line: ${rawLine}`);
  }

  const totalAssertions = okCount + notOkCount;

  if (planOccurrences === 0 || planCount === null) {
    errors.push(`${suite}: Missing TAP plan line (expected 1..N)`);
  } else {
    if (planCount === 0) {
      errors.push(`${suite}: Empty TAP plan (1..0) is not permitted`);
    }
    if (totalAssertions !== planCount) {
      errors.push(
        `${suite}: Plan/count mismatch: planned ${planCount}, executed ${totalAssertions}`
      );
    }
    if (planLineIndex >= 0 && seenAssertionNumbers.size > 0) {
      for (let expected = 1; expected <= planCount; expected++) {
        if (!seenAssertionNumbers.has(expected)) {
          errors.push(`${suite}: Missing assertion #${expected}`);
        }
      }
    }
  }

  return {
    ok: errors.length === 0 && !bailOut && notOkCount === 0 && totalAssertions > 0,
    suite,
    planned: planCount,
    executed: totalAssertions,
    passed: okCount,
    failed: notOkCount,
    skipped: skipCount,
    bailOut,
    errors,
  };
}

function parseCliArgs(argv) {
  let suite = "<stdin>";
  let file = null;
  let allowSkip = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--suite" && argv[i + 1]) {
      suite = argv[++i];
    } else if (a === "--file" && argv[i + 1]) {
      file = argv[++i];
    } else if (a === "--allow-skip") {
      allowSkip = true;
    }
  }
  return { suite, file, allowSkip };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  const input = args.file
    ? fs.readFileSync(args.file, "utf8")
    : fs.readFileSync(0, "utf8");
  const result = validateTapOutput(input, {
    suite: args.suite === "<stdin>" && args.file ? path.basename(args.file) : args.suite,
    allowSkip: args.allowSkip,
  });
  if (!result.ok) {
    console.error(
      `TAP FAIL [${result.suite}]: planned=${result.planned ?? "missing"} executed=${result.executed} passed=${result.passed} failed=${result.failed} skipped=${result.skipped}`
    );
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `TAP OK [${result.suite}]: ${result.passed}/${result.planned} assertions passed`
  );
}
