import type { TaxRegime } from "./types.ts";

export interface FinancialYearConfig {
  regime: TaxRegime;
  label: string;
  shortLabel: string;
  fyStart: string;
  fyEnd: string;
  defaultAsOfDate: string;
  statutoryProvision: string;
}

const FY_CONFIG_BY_REGIME: Record<TaxRegime, FinancialYearConfig> = {
  ITA_1961_43BH: {
    regime: "ITA_1961_43BH",
    label: "FY 2025–26",
    shortLabel: "FY 2025–26 (Sec 43B(h))",
    fyStart: "2025-04-01",
    fyEnd: "2026-03-31",
    defaultAsOfDate: "2026-03-23",
    statutoryProvision: "Income-tax Act, 1961 — Sec. 43B(h)",
  },
  ITA_2025_37_2_G: {
    regime: "ITA_2025_37_2_G",
    label: "FY 2026–27",
    shortLabel: "FY 2026–27 (Sec 37(2)(g))",
    fyStart: "2026-04-01",
    fyEnd: "2027-03-31",
    defaultAsOfDate: "2027-03-23",
    statutoryProvision: "Income-tax Act, 2025 — Sec. 37(2)(g) & Sec. 37(3)",
  },
};

/**
 * Authoritative financial-year mapping for the selected tax regime (BUG-08).
 * Ensures FY start, FY end, labels, and default cutoff dates stay synchronized
 * across TopBar, Dashboard, Tax Optimizer, and Compliance Reports.
 */
export function getFinancialYearForRegime(regime: TaxRegime): FinancialYearConfig {
  return FY_CONFIG_BY_REGIME[regime];
}

export function getFinancialYearForDate(isoDate: string): {
  label: string;
  fyStart: string;
  fyEnd: string;
} {
  const year = Number(isoDate.slice(0, 4));
  const month = Number(isoDate.slice(5, 7));
  if (!Number.isFinite(year) || !Number.isFinite(month)) {
    return {
      label: FY_CONFIG_BY_REGIME.ITA_2025_37_2_G.label,
      fyStart: FY_CONFIG_BY_REGIME.ITA_2025_37_2_G.fyStart,
      fyEnd: FY_CONFIG_BY_REGIME.ITA_2025_37_2_G.fyEnd,
    };
  }
  const startYear = month >= 4 ? year : year - 1;
  const endYear = startYear + 1;
  return {
    label: `FY ${startYear}–${String(endYear).slice(-2)}`,
    fyStart: `${startYear}-04-01`,
    fyEnd: `${endYear}-03-31`,
  };
}

export function isDateWithinFinancialYear(isoDate: string, regime: TaxRegime): boolean {
  const cfg = getFinancialYearForRegime(regime);
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(isoDate) && isoDate >= cfg.fyStart && isoDate <= cfg.fyEnd
  );
}
