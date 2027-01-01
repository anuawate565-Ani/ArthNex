"use client";

import { X } from "lucide-react";
import type { ArbitrageSummary } from "@/lib/arbitrage";
import type { Invoice, TaxRegime } from "@/lib/types";
import { LiquidityOptimizer } from "./LiquidityOptimizer";

interface TaxSimulatorDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  invoices: Invoice[];
  availableCashBudget: number;
  taxSlabRate: number;
  taxRegime: TaxRegime;
  rbiOverrideRate: number | null;
  asOfDate: string;
  summary: ArbitrageSummary;
  onChangeBudget: (val: number) => void;
  onChangeTaxRate: (val: number) => void;
  onChangeTaxRegime: (regime: TaxRegime) => void;
  onChangeRbiOverride: (val: number | null) => void;
  onChangeAsOfDate: (isoDate: string) => void;
}

export function TaxSimulatorDrawer({
  isOpen,
  onClose,
  availableCashBudget,
  taxSlabRate,
  taxRegime,
  rbiOverrideRate,
  asOfDate,
  summary,
  onChangeBudget,
  onChangeTaxRate,
  onChangeTaxRegime,
  onChangeRbiOverride,
  onChangeAsOfDate,
}: TaxSimulatorDrawerProps) {
  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="March 31 Cash-vs-Tax Arbitrage Simulator"
      className="fixed inset-0 z-50 flex justify-end bg-[#040714]/75 backdrop-blur-sm"
    >
      <div className="flex h-full w-full max-w-4xl flex-col border-l border-white/10 bg-[#060918] text-white shadow-2xl">
        <div className="flex items-center justify-between gap-2 border-b border-white/10 bg-[#080C21] px-4 py-3.5 sm:px-6 sm:py-4">
          <div>
            <h3 className="text-lg font-bold text-white">
              March 31 Cash-vs-Tax Arbitrage Simulator
            </h3>
            <p className="text-xs text-[#94A3B8]">
              Slide your available cash to see the optimal 0/1 Knapsack payment plan.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close simulator drawer"
            className="cursor-pointer rounded-xl p-1.5 text-[#94A3B8] hover:bg-white/10 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-3 sm:p-6">
          <LiquidityOptimizer
            availableCashBudget={availableCashBudget}
            taxSlabRate={taxSlabRate}
            taxRegime={taxRegime}
            rbiOverrideRate={rbiOverrideRate}
            asOfDate={asOfDate}
            summary={summary}
            onChangeBudget={onChangeBudget}
            onChangeTaxRate={onChangeTaxRate}
            onChangeTaxRegime={onChangeTaxRegime}
            onChangeRbiOverride={onChangeRbiOverride}
            onChangeAsOfDate={onChangeAsOfDate}
          />
        </div>
      </div>
    </div>
  );
}
