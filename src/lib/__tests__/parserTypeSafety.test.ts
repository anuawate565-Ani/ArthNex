import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAmountStructured } from "../amountParser.ts";
import { parseCreditTermStructured } from "../creditTermParser.ts";
import { parseDateStructured } from "../dateParser.ts";

describe("Compile-time type narrowing (Tests 51-53)", () => {
  it("prevents accessing value as non-nullable without narrowing on status", () => {
    const amt = parseAmountStructured("1,234.00");
    // @ts-expect-error value may be null before narrowing on status === "ok"
    const unsafeMinor: number = amt.value.amountMinor;
    void unsafeMinor;

    const dt = parseDateStructured("2026-03-15");
    // @ts-expect-error value may be null before narrowing on status === "ok"
    const unsafeDate: string = dt.value;
    void unsafeDate;

    const term = parseCreditTermStructured("30 days");
    // @ts-expect-error value may be null before narrowing on status === "ok"
    const unsafeDays: number = term.value.days;
    void unsafeDays;

    if (amt.status === "ok" && dt.status === "ok" && term.status === "ok") {
      const okMinor: number = amt.value.amountMinor;
      const okDate: string = dt.value;
      const okDays: number = term.value.days;
      assert.equal(okMinor, 123400);
      assert.equal(okDate, "2026-03-15");
      assert.equal(okDays, 30);
    } else {
      assert.fail("Expected ok results");
    }

    const nonOk = parseAmountStructured(null);
    if (nonOk.status !== "ok") {
      const mustBeNull: null = nonOk.value;
      assert.equal(mustBeNull, null);
    }
  });
});
