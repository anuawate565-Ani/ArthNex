"use client";

import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { DecisionDesk } from "@/components/DecisionDesk";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Plus } from "lucide-react";
import {
  type AccountType,
  type DashboardSessionState,
  deriveDashboardSessionState,
  evaluateInvoiceExtractionAccess,
  resolveSessionTransitionAction,
  sanitizeWorkspaceNameFallback,
} from "@/lib/authConfig";
import { DashboardView } from "@/components/DashboardView";
import { FloatingSandboxPill } from "@/components/FloatingSandboxPill";
import { type NavTab, SidebarNav } from "@/components/SidebarNav";
import { TopBar } from "@/components/TopBar";

const AddInvoiceDrawer = dynamic(
  () => import("@/components/AddInvoiceDrawer").then((m) => m.AddInvoiceDrawer),
  { ssr: false }
);
const AlertPreviewModal = dynamic(
  () => import("@/components/AlertPreviewModal").then((m) => m.AlertPreviewModal),
  { ssr: false }
);
const AssistantView = dynamic(
  () => import("@/components/AssistantView").then((m) => m.AssistantView),
  { ssr: false }
);
const HelpCenterView = dynamic(
  () => import("@/components/HelpCenterView").then((m) => m.HelpCenterView),
  { ssr: false }
);
const ComplianceReportsView = dynamic(
  () => import("@/components/ComplianceReportsView").then((m) => m.ComplianceReportsView),
  { ssr: false }
);
const InvoiceAuditDrawer = dynamic(
  () => import("@/components/InvoiceAuditDrawer").then((m) => m.InvoiceAuditDrawer),
  { ssr: false }
);
const InvoiceLedgerTable = dynamic(
  () => import("@/components/InvoiceLedgerTable").then((m) => m.InvoiceLedgerTable),
  { ssr: false }
);
const LiquidityOptimizer = dynamic(
  () => import("@/components/LiquidityOptimizer").then((m) => m.LiquidityOptimizer),
  { ssr: false }
);
const PurchaseOrdersView = dynamic(
  () => import("@/components/PurchaseOrdersView").then((m) => m.PurchaseOrdersView),
  { ssr: false }
);
const QualityDisputeModal = dynamic(
  () => import("@/components/QualityDisputeModal").then((m) => m.QualityDisputeModal),
  { ssr: false }
);
const TaxSimulatorDrawer = dynamic(
  () => import("@/components/TaxSimulatorDrawer").then((m) => m.TaxSimulatorDrawer),
  { ssr: false }
);
const VendorsView = dynamic(
  () => import("@/components/VendorsView").then((m) => m.VendorsView),
  { ssr: false }
);
import {
  type ArbitrageSummary,
  DEFAULT_DEMO_AS_OF_DATE,
  diffDaysIso,
  getFyEndDate,
  runLiquidityArbitrage,
} from "@/lib/arbitrage";
import { getFinancialYearForRegime } from "@/lib/financialYear";
import {
  buildFinancialReportCsv,
  buildForm3CdClause22AuditNote,
  buildFormMsme1Csv,
  type ReportExportKind,
  triggerTextDownload,
} from "@/lib/exports";
import { evaluateInvoiceDiscrepancies } from "@/lib/discrepancyEngine";
import { detectDuplicateInvoices } from "@/lib/duplicateDetection";
import { SaveInvoiceError } from "@/lib/invoicePersistence";
import {
  assertInvoiceFinancialMutationAllowed,
  CROSS_VENDOR_PO_LINK_ERROR_MSG,
  isActiveFinancialInvoice,
  resolveCompanyVendorDeterministic,
} from "@/lib/invoicePolicy";
import {
  DEMO_COMPANY_ID,
  ensureJudgeSandbox,
  loadWorkspaceSnapshot,
  resetJudgeSandboxWorkspace,
} from "@/lib/judgeAuth";
import { matchInvoiceToPurchaseOrder } from "@/lib/poMatching";
import {
  assertMutationAffectedRow,
  buildVendorContextForIntake,
  resolveClonedDiscrepancyId,
  resolveClonedPaymentId,
} from "@/lib/sandboxMapping";
import { getSupabaseClient, setTabEphemeralSessionMode } from "@/lib/supabaseClient";
import type {
  Company,
  DiscrepancyStatus,
  DuplicateStatus,
  EvidenceType,
  Invoice,
  InvoiceDiscrepancy,
  InvoicePayment,
  PaymentMode,
  PurchaseOrder,
  RbiBankRate,
  TaxRegime,
  Vendor,
  VerifiedInvoiceSubmission,
} from "@/lib/types";

function toSafeUiError(err: unknown, fallback: string): string {
  if (err instanceof SaveInvoiceError) return err.message;
  if (!(err instanceof Error)) return fallback;
  const msg = err.message;
  if (
    /Sec\. 2\(b\)|overpayment|Session expired|exceeds remaining|Invoice #|Vendor Name|Confirmed duplicate|Cross-vendor PO/i.test(
      msg
    )
  ) {
    return msg;
  }
  return fallback;
}

export default function DashboardPage() {
  const router = useRouter();
  const [activeTab, setActiveTab] = useState<NavTab>("dashboard");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState("");

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearchQuery(searchQuery), 150);
    return () => clearTimeout(t);
  }, [searchQuery]);

  const [authUserId, setAuthUserId] = useState<string | null>(null);
  const [authUserEmail, setAuthUserEmail] = useState<string | null>(null);
  const [authUserName, setAuthUserName] = useState<string | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [isDemoAccount, setIsDemoAccount] = useState(false);
  const [authAccountType, setAuthAccountType] = useState<AccountType>("unknown");
  const [authEmailConfirmed, setAuthEmailConfirmed] = useState(false);

  const [company, setCompany] = useState<Company | null>(null);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [purchaseOrders, setPurchaseOrders] = useState<PurchaseOrder[]>([]);
  const [rbiRates, setRbiRates] = useState<RbiBankRate[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [toastTone, setToastTone] = useState<"success" | "warning">("success");
  const pendingPayment = useRef<{ signature: string; id: string } | null>(null);
  const saveInFlightRef = useRef(false);
  const snapshotRequest = useRef(0);
  const workspaceSyncSeqRef = useRef(0);
  const sessionSnapshotRef = useRef<DashboardSessionState>(
    deriveDashboardSessionState(null)
  );

  // Interactive optimizer state
  const [availableCashBudget, setAvailableCashBudget] = useState<number>(0);
  const [taxSlabRate, setTaxSlabRate] = useState<number>(25.168);
  const [taxRegime, setTaxRegime] = useState<TaxRegime>("ITA_2025_37_2_G");
  const [rbiOverrideRate, setRbiOverrideRate] = useState<number | null>(null);
  const [asOfDate, setAsOfDate] = useState<string>(DEFAULT_DEMO_AS_OF_DATE);

  // Drawers & Modals
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<string | null>(null);
  const [addDrawerOpen, setAddDrawerOpen] = useState(false);
  const [simulatorDrawerOpen, setSimulatorDrawerOpen] = useState(false);
  const [disputeModalOpen, setDisputeModalOpen] = useState(false);
  const [disputeTargetInvoice, setDisputeTargetInvoice] = useState<Invoice | null>(null);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [sandboxBusy, setSandboxBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback(
    (msg: string, tone: "success" | "warning" = "success") => {
      setToastTone(tone);
      setToastMsg(msg);
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
      toastTimerRef.current = setTimeout(() => {
        setToastMsg((prev) => (prev === msg ? null : prev));
        toastTimerRef.current = null;
      }, 4500);
    },
    []
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const runGuardedAction = useCallback(async (fn: () => Promise<void>) => {
    setErrorBanner(null);
    try {
      await fn();
    } catch (err) {
      setErrorBanner(toSafeUiError(err, "Failed to complete workspace action."));
    }
  }, []);

  const refreshWorkspace = useCallback(async (targetCompanyId: string) => {
    const request = ++snapshotRequest.current;
    const generation = workspaceSyncSeqRef.current;
    const identity = sessionSnapshotRef.current;
    const snap = await loadWorkspaceSnapshot(targetCompanyId);
    if (
      request !== snapshotRequest.current ||
      generation !== workspaceSyncSeqRef.current ||
      snap.company.owner_id !== identity.userId ||
      !identity.userId
    )
      return;
    sessionStorage.setItem("arthnex_workspace_" + identity.userId, snap.company.id);
    setCompany((prev) => {
      // H1: Only reset asOfDate when switching to a different company (or initial load),
      // preserving the user's custom asOfDate across mutations in the same workspace.
      if (!prev || prev.id !== snap.company.id) {
        setAsOfDate(
          snap.company.is_sandbox
            ? getFinancialYearForRegime(snap.company.tax_regime).defaultAsOfDate
            : new Intl.DateTimeFormat("en-CA", {
                timeZone: "Asia/Kolkata",
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
              }).format(new Date())
        );
      }
      return snap.company;
    });
    setInvoices(snap.invoices);
    setPurchaseOrders(snap.purchaseOrders);
    setRbiRates(snap.rbiRates);
    setAvailableCashBudget(Number(snap.company.available_cash_budget));
    setTaxSlabRate(Number(snap.company.tax_slab_rate));
    setTaxRegime(snap.company.tax_regime);
    setRbiOverrideRate(
      snap.company.rbi_bank_rate_override !== null
        ? Number(snap.company.rbi_bank_rate_override)
        : null
    );
  }, []);

  useEffect(() => {
    let active = true;
    const supabase = getSupabaseClient();

    const clearSessionUiState = (redirectToLogin: boolean) => {
      workspaceSyncSeqRef.current += 1;
      sessionSnapshotRef.current = deriveDashboardSessionState(null);
      setAddDrawerOpen(false);
      setSelectedInvoiceId(null);
      setAlertsOpen(false);
      setDisputeModalOpen(false);
      setDisputeTargetInvoice(null);
      setSimulatorDrawerOpen(false);
      setAuthUserId(null);
      setAuthUserEmail(null);
      setAuthUserName(null);
      setIsDemoAccount(false);
      setAuthAccountType("unknown");
      setAuthEmailConfirmed(false);
      setCompany(null);
      setInvoices([]);
      setPurchaseOrders([]);
      setErrorBanner(null);
      setAuthChecked(true);
      setLoading(false);
      if (redirectToLogin) {
        router.replace("/login");
      }
    };

    const syncSessionAndWorkspace = async (
      session: { user: Parameters<typeof deriveDashboardSessionState>[0] } | null,
      forceInitialLoad = false
    ) => {
      const nextSnap = deriveDashboardSessionState(session?.user ?? null);
      const prevSnap = sessionSnapshotRef.current;
      const transition = resolveSessionTransitionAction(prevSnap, nextSnap);

      if (transition.signedOut || !session) {
        clearSessionUiState(true);
        return;
      }

      sessionSnapshotRef.current = nextSnap;
      setAuthUserId(nextSnap.userId);
      setAuthUserEmail(nextSnap.email);
      setAuthUserName(nextSnap.fullName);
      setIsDemoAccount(nextSnap.accountType === "anonymous");
      setAuthAccountType(nextSnap.accountType);
      setAuthEmailConfirmed(nextSnap.emailConfirmed);
      setAuthChecked(true);

      if (
        transition.resetDrawer ||
        (prevSnap.emailConfirmed && !nextSnap.emailConfirmed)
      ) {
        setAddDrawerOpen(false);
        setSelectedInvoiceId(null);
        setAlertsOpen(false);
        setDisputeModalOpen(false);
        setDisputeTargetInvoice(null);
        setSimulatorDrawerOpen(false);
        setCompany(null);
        setInvoices([]);
        setPurchaseOrders([]);
      }

      if (!forceInitialLoad && !transition.reloadWorkspace) {
        return;
      }

      const seq = ++workspaceSyncSeqRef.current;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (!active || seq !== workspaceSyncSeqRef.current) return;
      setLoading(true);
      setErrorBanner(null);
      try {
        // P2-01: Unknown / malformed account type fails closed without seeding sandbox
        // or provisioning a production workspace.
        if (
          nextSnap.accountType === "unknown" ||
          (nextSnap.accountType === "registered" && !nextSnap.emailConfirmed)
        ) {
          throw new Error(
            "Unable to verify your account type. Please sign out and sign in again."
          );
        }

        let targetCompanyId: string | null = null;
        if (nextSnap.accountType === "anonymous") {
          const { data: seededId, error: seedErr } =
            await supabase.rpc("seed_judge_sandbox");
          if (seedErr || !seededId) {
            throw new Error(
              seedErr?.message ?? "Failed to initialize isolated Judge Demo workspace."
            );
          }
          targetCompanyId = String(seededId);
        } else {
          const selectedId = sessionStorage.getItem(
            "arthnex_workspace_" + nextSnap.userId
          );
          let ownedQuery = supabase
            .from("companies")
            .select("id")
            .eq("owner_id", nextSnap.userId!);
          ownedQuery = selectedId
            ? ownedQuery.eq("id", selectedId)
            : ownedQuery.eq("is_sandbox", false);
          const { data: existingProd, error: selectionError } = await ownedQuery
            .order("created_at", { ascending: true })
            .limit(1)
            .maybeSingle();

          if (selectionError || (selectedId && !existingProd))
            throw new Error("Selected workspace unavailable.");
          if (existingProd?.id) {
            targetCompanyId = String(existingProd.id);
          } else {
            const meta = ((session.user as { user_metadata?: unknown }).user_metadata ??
              {}) as Record<string, unknown>;
            const pendingCompanyName =
              typeof meta.company_name === "string" && meta.company_name.trim()
                ? meta.company_name.trim()
                : null;
            const fallbackName = sanitizeWorkspaceNameFallback(
              pendingCompanyName,
              nextSnap.fullName
            );
            const { data: provisionedId, error: provErr } = await supabase.rpc(
              "provision_user_workspace",
              { p_company_name: fallbackName }
            );
            if (provErr || !provisionedId) {
              throw new Error(
                provErr?.message?.includes("provision_user_workspace")
                  ? "Workspace provisioning requires migration 016/017 to be applied on this database. Contact the administrator or launch an isolated Judge Demo session."
                  : (provErr?.message ??
                      "Failed to provision your isolated company workspace.")
              );
            }
            targetCompanyId = String(provisionedId);
          }
        }

        if (!active || seq !== workspaceSyncSeqRef.current) return;
        if (targetCompanyId) {
          await refreshWorkspace(targetCompanyId);
        }
      } catch (err) {
        if (active && seq === workspaceSyncSeqRef.current) {
          setErrorBanner(
            err instanceof Error ? err.message : "Failed to load compliance workspace."
          );
        }
      } finally {
        if (active && seq === workspaceSyncSeqRef.current) {
          setLoading(false);
        }
      }
    };

    const { data: authListener } = supabase.auth.onAuthStateChange((event, session) => {
      if (!active) return;
      if (event === "SIGNED_OUT" || !session) {
        clearSessionUiState(true);
        return;
      }
      // P2-02: Synchronize permissions, identity, drawer, and workspace whenever ANY
      // auth transition occurs (including account switching or email verification).
      void syncSessionAndWorkspace(session, false);
    });

    (async () => {
      try {
        const { data: sessionData, error: sessionErr } = await supabase.auth.getSession();
        let session = sessionData.session;

        if (session?.expires_at && session.expires_at * 1000 < Date.now() + 60_000) {
          const { data: refreshed } = await supabase.auth.refreshSession();
          session = refreshed.session ?? null;
        }

        if (sessionErr || !session) {
          if (active) clearSessionUiState(true);
          return;
        }

        await syncSessionAndWorkspace(session, true);
      } catch (err) {
        if (active) {
          setErrorBanner(
            err instanceof Error ? err.message : "Failed to load compliance workspace."
          );
          setLoading(false);
        }
      }
    })();
    return () => {
      active = false;
      workspaceSyncSeqRef.current++;
      authListener.subscription.unsubscribe();
    };
  }, [refreshWorkspace, router]);

  const handleSignOut = useCallback(async () => {
    try {
      const supabase = getSupabaseClient();
      await supabase.auth.signOut({ scope: "local" });
    } catch {
      // ignore network errors during local session cleanup
    } finally {
      workspaceSyncSeqRef.current += 1;
      sessionSnapshotRef.current = deriveDashboardSessionState(null);
      setTabEphemeralSessionMode(false);
      setAddDrawerOpen(false);
      setSelectedInvoiceId(null);
      setAlertsOpen(false);
      setDisputeModalOpen(false);
      setDisputeTargetInvoice(null);
      setSimulatorDrawerOpen(false);
      setCompany(null);
      setInvoices([]);
      setPurchaseOrders([]);
      setAuthUserId(null);
      setAuthUserEmail(null);
      setAuthUserName(null);
      setIsDemoAccount(false);
      setAuthAccountType("unknown");
      setAuthEmailConfirmed(false);
      router.replace("/login");
    }
  }, [router]);

  const isSandboxActive = Boolean(company?.is_sandbox);
  const { allowed: canUseExtraction, reason: extractionAccessReason } =
    evaluateInvoiceExtractionAccess({
      userId: authUserId,
      isAnonymous:
        authAccountType === "anonymous"
          ? true
          : authAccountType === "registered"
            ? false
            : null,
      accountType: authAccountType,
      emailConfirmed: authEmailConfirmed,
      companyId: company?.id,
      companyOwnerId: company?.owner_id,
      companyIsSandbox: company?.is_sandbox,
      allowAnonymousDemoSimulation: true,
    });

  const ensureEditableSandbox = useCallback(async () => {
    // Verified users already working inside their own non-sandbox company stay inside it
    if (
      company &&
      company.id !== DEMO_COMPANY_ID &&
      company.owner_id !== null &&
      authUserId !== null &&
      company.owner_id === authUserId
    ) {
      const supabase = getSupabaseClient();
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData.session?.access_token;
      if (
        !accessToken ||
        sessionData.session?.user.id !== company.owner_id ||
        !canUseExtraction
      ) {
        throw new Error("Session expired. Reinitialize your sandbox.");
      }
      return { companyId: company.id, accessToken };
    }

    throw new Error("Open an authorized workspace first.");
  }, [authUserId, company, canUseExtraction]);

  const handleLaunchSandbox = async () => {
    setErrorBanner(null);
    setSandboxBusy(true);
    try {
      const res = await ensureJudgeSandbox();
      if (res.companyId !== company?.id) {
        await refreshWorkspace(res.companyId);
        showToast("Switched to isolated Judge Demo Sandbox.");
      }
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "Failed to launch judge sandbox."
      );
    } finally {
      setSandboxBusy(false);
    }
  };

  const handleResetSandbox = async () => {
    setSandboxBusy(true);
    setErrorBanner(null);
    try {
      const newId = await resetJudgeSandboxWorkspace();
      setSelectedInvoiceId(null);
      await refreshWorkspace(newId);
      setAsOfDate(DEFAULT_DEMO_AS_OF_DATE);
      showToast("Judge Sandbox reset to clean 5-scenario baseline.");
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "Failed to reset judge sandbox."
      );
    } finally {
      setSandboxBusy(false);
    }
  };

  const persistCompanyPatch = useCallback(
    async (patch: Partial<Company>) => {
      if (
        !company ||
        company.id === DEMO_COMPANY_ID ||
        !company.owner_id ||
        company.owner_id !== authUserId
      ) {
        return;
      }
      const supabase = getSupabaseClient();
      const { error } = await supabase
        .from("companies")
        .update(patch)
        .eq("id", company.id)
        .eq("owner_id", authUserId);
      if (error) {
        setErrorBanner("Could not persist updated workspace configuration.");
      }
    },
    [authUserId, company]
  );

  const handleBudgetChange = (val: number) => {
    setAvailableCashBudget(val);
    void persistCompanyPatch({ available_cash_budget: val });
  };

  const handleTaxRateChange = (val: number) => {
    setTaxSlabRate(val);
    void persistCompanyPatch({ tax_slab_rate: val });
  };

  const handleAsOfDateChange = (nextDate: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) return;
    setAsOfDate(nextDate);
  };

  const handleTaxRegimeChange = (regime: TaxRegime) => {
    const fyConfig = getFinancialYearForRegime(regime);
    setTaxRegime(regime);
    if (isSandboxActive) handleAsOfDateChange(fyConfig.defaultAsOfDate);
    void persistCompanyPatch({ tax_regime: regime });
  };

  const handleRbiOverrideChange = (val: number | null) => {
    if (val !== null && (!Number.isFinite(val) || val <= 0 || val >= 1000)) {
      setErrorBanner("Enter a positive rate below 1,000%.");
      return;
    }
    setRbiOverrideRate(val);
    void persistCompanyPatch({ rbi_bank_rate_override: val });
  };

  const filteredInvoices = useMemo(() => {
    const q = debouncedSearchQuery.trim().toLowerCase();
    if (!q) return invoices;
    return invoices.filter(
      (inv) =>
        inv.invoice_number.toLowerCase().includes(q) ||
        (inv.vendor?.name ?? "").toLowerCase().includes(q) ||
        (inv.vendor?.udyam_number ?? "").toLowerCase().includes(q)
    );
  }, [invoices, debouncedSearchQuery]);

  const arbitrageResult = useMemo((): {
    summary: ArbitrageSummary;
    error: string | null;
  } => {
    try {
      return {
        summary: runLiquidityArbitrage({
          invoices,
          availableCashBudget,
          taxSlabRate,
          taxRegime,
          rbiRates,
          rbiOverrideRate,
          asOfDate,
        }),
        error: null,
      };
    } catch (err) {
      return {
        summary: {
          allocations: {},
          fyEndDate: getFyEndDate(asOfDate),
          taxRegime,
          totalPayables: 0,
          cashAllocated: 0,
          cashRemaining: Math.max(0, availableCashBudget),
          unfundedPrincipal: 0,
          estimatedTaxImpactProtected: 0,
          unfundedTaxExposure: 0,
          workingCapitalPreserved: 0,
          actualAccruedInterestTotal: null,
          projectedInterestTotal: null,
          totalEstimatedInterestExposure: null,
          rateStatus: "unavailable",
          activeRbiRatePercent: null,
          nominalSec16RatePercent: null,
          effectiveSec16RatePercent: null,
          rateEffectiveFrom: null,
          rateSourceUrl: null,
          isRbiOverride: false,
        },
        error:
          err instanceof Error
            ? err.message
            : "Unable to compute arbitrage summary because one or more invoice records are invalid.",
      };
    }
  }, [
    invoices,
    availableCashBudget,
    taxSlabRate,
    taxRegime,
    rbiRates,
    rbiOverrideRate,
    asOfDate,
  ]);
  const summary = arbitrageResult.summary;
  const arbitrageError = arbitrageResult.error;

  const alertCount = useMemo(() => {
    return invoices.filter((inv) => {
      if (
        !isActiveFinancialInvoice(inv) ||
        inv.status !== "Pending" ||
        !inv.vendor?.is_43bh_eligible ||
        !inv.final_statutory_payment_deadline
      ) {
        return false;
      }
      const daysLeft = diffDaysIso(asOfDate, inv.final_statutory_payment_deadline);
      if (daysLeft <= 5 && !inv.alert_5d_sent) return true;
      if (daysLeft > 5 && daysLeft <= 15 && !inv.alert_15d_sent) return true;
      return false;
    }).length;
  }, [invoices, asOfDate]);

  const selectedInvoice = useMemo(
    () => invoices.find((i) => i.id === selectedInvoiceId) ?? null,
    [invoices, selectedInvoiceId]
  );

  const findInvoiceTargetId = async (
    targetCompanyId: string,
    origInvoice: Invoice
  ): Promise<string> => {
    if (targetCompanyId === origInvoice.company_id) return origInvoice.id;
    const supabase = getSupabaseClient();
    const { data, error } = await supabase
      .from("invoices")
      .select("id, amount, delivery_date, duplicate_status, vendor:vendors(name)")
      .eq("company_id", targetCompanyId)
      .eq("invoice_number", origInvoice.invoice_number);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as Array<{
      id: string;
      amount: number;
      delivery_date: string;
      duplicate_status?: string;
      vendor?: { name?: string } | Array<{ name?: string }> | null;
    }>;
    if (rows.length === 0) {
      throw new Error("Could not locate cloned invoice in sandbox.");
    }
    if (rows.length === 1) return rows[0].id;

    const origVendorName = (origInvoice.vendor?.name ?? "").trim().toLowerCase();
    const exactMatch = rows.find((r) => {
      const rVendor = Array.isArray(r.vendor) ? r.vendor[0]?.name : r.vendor?.name;
      const sameVendor =
        !origVendorName || (rVendor ?? "").trim().toLowerCase() === origVendorName;
      const sameAmt = Math.abs(Number(r.amount) - Number(origInvoice.amount)) <= 0.01;
      const sameDate = r.delivery_date === origInvoice.delivery_date;
      const sameDup =
        (r.duplicate_status ?? "none") === (origInvoice.duplicate_status ?? "none");
      return sameVendor && sameAmt && sameDate && sameDup;
    });
    if (!exactMatch) {
      throw new Error(
        `Multiple cloned invoices share #${origInvoice.invoice_number}; refusing ambiguous lookup.`
      );
    }
    return exactMatch.id;
  };

  const assertRemoteInvoiceNotDuplicate = async (
    companyId: string,
    invoiceId: string,
    actionLabel: string
  ) => {
    const supabase = getSupabaseClient();
    const { data: liveRow, error: liveErr } = await supabase
      .from("invoices")
      .select("duplicate_status")
      .eq("id", invoiceId)
      .eq("company_id", companyId)
      .maybeSingle();
    if (liveErr) throw new Error(liveErr.message);
    if (!liveRow) {
      throw new Error("Target invoice not found in workspace.");
    }
    assertInvoiceFinancialMutationAllowed(
      { duplicate_status: liveRow.duplicate_status },
      actionLabel
    );
  };

  const handleLogObjection = async (
    invoice: Invoice,
    objectionDate: string,
    reason: string
  ) => {
    assertInvoiceFinancialMutationAllowed(invoice, "Log defect objection");
    setActionBusy(true);
    try {
      const ctx = await ensureEditableSandbox();
      const targetInvId = await findInvoiceTargetId(ctx.companyId, invoice);
      await assertRemoteInvoiceNotDuplicate(
        ctx.companyId,
        targetInvId,
        "Log defect objection"
      );
      const supabase = getSupabaseClient();

      const { error } = await supabase.from("defect_objections").insert({
        company_id: ctx.companyId,
        invoice_id: targetInvId,
        objection_date: objectionDate,
        reason,
      });

      if (error) throw new Error(error.message);

      await refreshWorkspace(ctx.companyId);
      if (selectedInvoiceId) setSelectedInvoiceId(targetInvId);
      showToast(`Quality dispute logged for ${invoice.invoice_number}.`);
    } finally {
      setActionBusy(false);
    }
  };

  const handleResolveObjection = async (invoice: Invoice, resolvedDate: string) => {
    setActionBusy(true);
    try {
      const ctx = await ensureEditableSandbox();
      const targetInvId = await findInvoiceTargetId(ctx.companyId, invoice);
      const supabase = getSupabaseClient();

      const { data: openRows, error: findErr } = await supabase
        .from("defect_objections")
        .select("id")
        .eq("company_id", ctx.companyId)
        .eq("invoice_id", targetInvId)
        .is("resolved_date", null);
      if (findErr) throw new Error(findErr.message);

      if (openRows && openRows.length > 0) {
        const { data: updRows, error } = await supabase
          .from("defect_objections")
          .update({ resolved_date: resolvedDate })
          .eq("id", openRows[0].id)
          .eq("company_id", ctx.companyId)
          .select("id");
        assertMutationAffectedRow({
          error,
          rows: updRows,
          actionLabel: "Resolve defect objection",
        });
      } else {
        const { data: updRows, error } = await supabase
          .from("invoices")
          .update({ objection_resolution_date: resolvedDate, status: "Pending" })
          .eq("id", targetInvId)
          .eq("company_id", ctx.companyId)
          .select("id");
        assertMutationAffectedRow({
          error,
          rows: updRows,
          actionLabel: "Resolve invoice dispute",
        });
      }

      await refreshWorkspace(ctx.companyId);
      if (selectedInvoiceId) setSelectedInvoiceId(targetInvId);
      showToast(
        `Quality dispute resolved for ${invoice.invoice_number}; due date updated.`
      );
    } finally {
      setActionBusy(false);
    }
  };

  const uniqueVendors = useMemo(() => {
    const map = new Map<string, Vendor>();
    for (const inv of invoices) {
      if (inv.vendor) map.set(inv.vendor.id, inv.vendor);
    }
    for (const po of purchaseOrders) {
      if (po.vendor) map.set(po.vendor.id, po.vendor);
    }
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [invoices, purchaseOrders]);

  const handleRecordPayment = async (
    invoice: Invoice,
    input: {
      amount: number;
      paymentDate: string;
      paymentMode: PaymentMode;
      referenceNumber: string | null;
      notes: string | null;
    }
  ) => {
    assertInvoiceFinancialMutationAllowed(invoice, "Record payment");
    setActionBusy(true);
    try {
      const ctx = await ensureEditableSandbox();
      const targetInvId = await findInvoiceTargetId(ctx.companyId, invoice);
      await assertRemoteInvoiceNotDuplicate(ctx.companyId, targetInvId, "Record payment");
      const supabase = getSupabaseClient();

      const signature = JSON.stringify([ctx.companyId, targetInvId, input]);
      if (pendingPayment.current?.signature !== signature)
        pendingPayment.current = { signature, id: crypto.randomUUID() };
      const { error } = await supabase.rpc("record_confirmed_payment", {
        p_company: ctx.companyId,
        p_invoice: targetInvId,
        p_request: pendingPayment.current.id,
        p_date: input.paymentDate,
        p_amount: input.amount,
        p_method: input.paymentMode,
        p_reference: input.referenceNumber,
        p_notes: input.notes,
      });
      if (error) throw new Error(error.message);
      await refreshWorkspace(ctx.companyId);
      pendingPayment.current = null;
      if (selectedInvoiceId) setSelectedInvoiceId(targetInvId);
      showToast(
        `Recorded payment of ₹${input.amount.toLocaleString("en-IN")} on ${invoice.invoice_number}.`
      );
    } finally {
      setActionBusy(false);
    }
  };

  const handleReversePayment = async (invoice: Invoice, paymentId: string) => {
    setActionBusy(true);
    try {
      const ctx = await ensureEditableSandbox();
      const targetInvId = await findInvoiceTargetId(ctx.companyId, invoice);
      const supabase = getSupabaseClient();

      const { data: targetPayments, error: fetchErr } = await supabase
        .from("invoice_payments")
        .select("*")
        .eq("company_id", ctx.companyId)
        .eq("invoice_id", targetInvId);
      if (fetchErr) throw new Error(fetchErr.message);

      const targetPaymentId = resolveClonedPaymentId({
        origInvoice: invoice,
        origPaymentId: paymentId,
        targetCompanyId: ctx.companyId,
        targetInvoiceId: targetInvId,
        targetPayments: (targetPayments ?? []) as InvoicePayment[],
      });

      if (!targetPaymentId) {
        throw new Error("Could not locate target sandbox payment record to reverse.");
      }

      const { data: updatedRows, error } = await supabase
        .from("invoice_payments")
        .update({ status: "Reversed" })
        .eq("id", targetPaymentId)
        .eq("company_id", ctx.companyId)
        .select("id");
      assertMutationAffectedRow({
        error,
        rows: updatedRows,
        actionLabel: "Reverse payment",
      });

      await refreshWorkspace(ctx.companyId);
      if (selectedInvoiceId) setSelectedInvoiceId(targetInvId);
      showToast("Payment reversed and invoice balance updated.");
    } finally {
      setActionBusy(false);
    }
  };

  const handleCreatePurchaseOrder = async (input: {
    vendorId: string;
    poNumber: string;
    poDate: string;
    agreedCreditDays: number | null;
    subtotal: number;
    taxAmount: number;
    totalAmount: number;
    notes: string;
    lineDescription: string;
    quantity: number;
    unitPrice: number;
    taxRate: number;
  }) => {
    setActionBusy(true);
    try {
      const ctx = await ensureEditableSandbox();
      const supabase = getSupabaseClient();

      // Remap demo vendor ID to sandbox vendor ID if triggered before first sandbox edit
      let resolvedVendorId = input.vendorId;
      const origVendor = uniqueVendors.find((v) => v.id === input.vendorId);
      if (origVendor && origVendor.company_id !== ctx.companyId) {
        const { data: matchVen, error: venLookupErr } = await supabase
          .from("vendors")
          .select("id")
          .eq("company_id", ctx.companyId)
          .ilike("name", origVendor.name)
          .limit(1)
          .maybeSingle();
        if (venLookupErr) throw new Error(venLookupErr.message);
        if (matchVen?.id) resolvedVendorId = matchVen.id;
      }

      const { data: createdPoId, error: rpcErr } = await supabase.rpc(
        "create_purchase_order_atomic",
        {
          p_company_id: ctx.companyId,
          p_vendor_id: resolvedVendorId,
          p_po_number: input.poNumber,
          p_po_date: input.poDate,
          p_agreed_credit_days: input.agreedCreditDays,
          p_has_written_agreement: input.agreedCreditDays !== null,
          p_subtotal: input.subtotal,
          p_tax_amount: input.taxAmount,
          p_total_amount: input.totalAmount,
          p_notes: input.notes || null,
          p_line_items: [
            {
              line_number: 1,
              description: input.lineDescription,
              quantity: input.quantity,
              unit: "NOS",
              unit_price: input.unitPrice,
              tax_rate: input.taxRate,
              line_total: input.totalAmount,
            },
          ],
        }
      );

      if (rpcErr || !createdPoId) {
        throw new Error(rpcErr?.message ?? "Failed to create Purchase Order atomically.");
      }

      await refreshWorkspace(ctx.companyId);
      showToast(`Created Purchase Order ${input.poNumber}.`);
    } finally {
      setActionBusy(false);
    }
  };

  const handleLinkInvoiceToPo = async (invoice: Invoice, po: PurchaseOrder) => {
    setActionBusy(true);
    try {
      const ctx = await ensureEditableSandbox();
      const targetInvId = await findInvoiceTargetId(ctx.companyId, invoice);
      const supabase = getSupabaseClient();

      // Always fetch the invoice's real vendor_id in the target workspace (F-04)
      const { data: realInvRow, error: invLookupErr } = await supabase
        .from("invoices")
        .select("vendor_id, vendor:vendors(name)")
        .eq("id", targetInvId)
        .eq("company_id", ctx.companyId)
        .single();
      if (invLookupErr || !realInvRow) {
        throw new Error(invLookupErr?.message ?? "Target invoice not found in sandbox.");
      }

      let targetPoId = po.id;
      let targetPoVendorId = po.vendor_id;
      if (po.company_id !== ctx.companyId) {
        const { data: poMatchRow, error: poLookupErr } = await supabase
          .from("purchase_orders")
          .select("id, vendor_id")
          .eq("company_id", ctx.companyId)
          .eq("vendor_id", realInvRow.vendor_id)
          .eq("po_number", po.po_number)
          .limit(1)
          .maybeSingle();
        if (poLookupErr || !poMatchRow?.id) {
          throw new Error(poLookupErr?.message ?? CROSS_VENDOR_PO_LINK_ERROR_MSG);
        }
        targetPoId = poMatchRow.id;
        targetPoVendorId = poMatchRow.vendor_id;
      }

      if (String(realInvRow.vendor_id) !== String(targetPoVendorId)) {
        throw new Error(CROSS_VENDOR_PO_LINK_ERROR_MSG);
      }

      // Preserve genuine invoice vendor identity during PO matching (never spoof po.vendor_id!)
      const matchRes = matchInvoiceToPurchaseOrder({
        invoice: {
          ...invoice,
          company_id: ctx.companyId,
          vendor_id: String(realInvRow.vendor_id),
          po_number: po.po_number,
        },
        purchaseOrder: {
          ...po,
          id: targetPoId,
          company_id: ctx.companyId,
          vendor_id: String(targetPoVendorId),
        },
        poLineItems: po.line_items,
        invoiceLineItems: invoice.line_items,
      });

      const { data: linkedId, error: linkErr } = await supabase.rpc(
        "link_invoice_to_po_atomic",
        {
          p_company_id: ctx.companyId,
          p_invoice_id: targetInvId,
          p_po_id: targetPoId,
          p_po_number: po.po_number,
          p_po_match_status: matchRes.status,
          p_discrepancies: matchRes.findings.map((f) => ({
            category: "po_mismatch",
            severity: f.severity,
            title: `PO Mismatch (${po.po_number})`,
            explanation: f.message,
            expected_value: f.expectedValue ?? null,
            actual_value: f.actualValue ?? null,
          })),
          p_score: matchRes.score,
        }
      );
      if (linkErr || !linkedId) {
        throw new Error(linkErr?.message ?? "Failed to link invoice to Purchase Order.");
      }

      await refreshWorkspace(ctx.companyId);
      showToast(
        `Linked ${invoice.invoice_number} to ${po.po_number} (${matchRes.status}).`
      );
    } finally {
      setActionBusy(false);
    }
  };

  const handleUpdateDiscrepancyStatus = async (
    invoice: Invoice,
    discrepancyId: string,
    status: DiscrepancyStatus,
    reason?: string
  ) => {
    const cleanReason = (reason ?? "").trim();
    if ((status === "resolved" || status === "dismissed") && cleanReason.length < 8) {
      throw new Error(
        "A resolution or dismissal reason of at least 8 characters is required."
      );
    }
    setActionBusy(true);
    try {
      const ctx = await ensureEditableSandbox();
      const targetInvId = await findInvoiceTargetId(ctx.companyId, invoice);
      const supabase = getSupabaseClient();

      const { data: targetDiscrepancies, error: fetchErr } = await supabase
        .from("invoice_discrepancies")
        .select("*")
        .eq("company_id", ctx.companyId)
        .eq("invoice_id", targetInvId);
      if (fetchErr) throw new Error(fetchErr.message);

      const targetDiscrepancyId = resolveClonedDiscrepancyId({
        origInvoice: invoice,
        origDiscrepancyId: discrepancyId,
        targetCompanyId: ctx.companyId,
        targetDiscrepancies: (targetDiscrepancies ?? []) as InvoiceDiscrepancy[],
      });

      if (!targetDiscrepancyId) {
        throw new Error("Could not locate target sandbox discrepancy record to update.");
      }

      const { data: updatedId, error: rpcErr } = await supabase.rpc(
        "transition_exception",
        {
          p_company_id: ctx.companyId,
          p_invoice_id: targetInvId,
          p_discrepancy_id: targetDiscrepancyId,
          p_status: status,
          p_expected:
            invoice.discrepancies?.find((d) => d.id === discrepancyId)?.status ?? null,
          p_reason: cleanReason,
          p_evidence_id: null,
        }
      );

      if (rpcErr || !updatedId) {
        throw new Error(
          rpcErr?.message ?? "Failed to update discrepancy status atomically."
        );
      }

      await refreshWorkspace(ctx.companyId);
      if (selectedInvoiceId) setSelectedInvoiceId(targetInvId);
      showToast(`Discrepancy marked ${status} (audit reason recorded).`);
    } finally {
      setActionBusy(false);
    }
  };

  const handleUpdateDuplicateStatus = async (
    invoice: Invoice,
    status: DuplicateStatus
  ) => {
    setActionBusy(true);
    try {
      const ctx = await ensureEditableSandbox();
      const targetInvId = await findInvoiceTargetId(ctx.companyId, invoice);
      const supabase = getSupabaseClient();
      const { data: updatedRows, error } = await supabase
        .from("invoices")
        .update({ duplicate_status: status })
        .eq("id", targetInvId)
        .eq("company_id", ctx.companyId)
        .select("id");
      assertMutationAffectedRow({
        error,
        rows: updatedRows,
        actionLabel: "Update duplicate review status",
      });

      await refreshWorkspace(ctx.companyId);
      if (selectedInvoiceId) setSelectedInvoiceId(targetInvId);
      showToast(`Duplicate status updated to ${status.replace(/_/g, " ")}.`);
    } finally {
      setActionBusy(false);
    }
  };

  const handleAddEvidence = async (
    invoice: Invoice,
    input: {
      evidenceType: EvidenceType;
      fileName: string | null;
      mimeType: string | null;
      fileSizeBytes: number | null;
      sha256Hash: string | null;
      notes: string | null;
    }
  ) => {
    setActionBusy(true);
    try {
      const ctx = await ensureEditableSandbox();
      const targetInvId = await findInvoiceTargetId(ctx.companyId, invoice);
      const supabase = getSupabaseClient();
      const { error } = await supabase.from("invoice_evidence").insert({
        company_id: ctx.companyId,
        invoice_id: targetInvId,
        evidence_type: input.evidenceType,
        file_name: input.fileName,
        mime_type: input.mimeType,
        file_size_bytes: input.fileSizeBytes,
        sha256_hash: input.sha256Hash,
        notes: input.notes,
      });
      if (error) throw new Error(error.message);

      await refreshWorkspace(ctx.companyId);
      if (selectedInvoiceId) setSelectedInvoiceId(targetInvId);
      showToast("Supporting evidence recorded in audit trail.");
    } finally {
      setActionBusy(false);
    }
  };

  const handleDownloadAuditNote = useCallback(
    (inv: Invoice) => {
      const note = buildForm3CdClause22AuditNote({
        company,
        invoice: inv,
        allocation: summary.allocations[inv.id],
        taxRegime,
        taxSlabRate,
        fyEndDate: summary.fyEndDate,
        asOfDate,
      });
      triggerTextDownload(
        `Form_3CD_Clause22_Working_Note_${inv.invoice_number}.txt`,
        note,
        "text/plain;charset=utf-8"
      );
      showToast(`Downloaded Form 3CD Clause 22 voucher for ${inv.invoice_number}.`);
    },
    [company, summary, taxRegime, taxSlabRate, asOfDate, showToast]
  );

  const handleVerifyVendor = async (invoice: Invoice) => {
    if (!invoice.vendor) return;
    setActionBusy(true);
    try {
      const ctx = await ensureEditableSandbox();
      const targetInvId = await findInvoiceTargetId(ctx.companyId, invoice);
      const supabase = getSupabaseClient();

      const { data: invRow, error: invErr } = await supabase
        .from("invoices")
        .select("vendor_id")
        .eq("id", targetInvId)
        .eq("company_id", ctx.companyId)
        .maybeSingle();

      if (invErr || !invRow?.vendor_id) {
        throw new Error(invErr?.message ?? "Vendor record not found.");
      }

      const { data: updRows, error } = await supabase
        .from("vendors")
        .update({
          eligibility_verified_at: new Date().toISOString(),
          eligibility_source: "Manual Udyam Portal Confirmation (Sandbox)",
        })
        .eq("id", invRow.vendor_id)
        .eq("company_id", ctx.companyId)
        .select("id");

      assertMutationAffectedRow({
        error,
        rows: updRows,
        actionLabel: "Confirm vendor Udyam portal check",
      });

      await refreshWorkspace(ctx.companyId);
      if (selectedInvoiceId) setSelectedInvoiceId(targetInvId);
      showToast(`Vendor ${invoice.vendor.name} portal check confirmed.`);
    } finally {
      setActionBusy(false);
    }
  };

  const handleSaveParsedInvoice = async (payload: VerifiedInvoiceSubmission) => {
    if (saveInFlightRef.current) return;
    saveInFlightRef.current = true;
    setActionBusy(true);
    try {
      const ctx = await ensureEditableSandbox();
      const supabase = getSupabaseClient();

      // Resolve existing vendor context FIRST in ctx.companyId before PO lookup (F-05 / NEW-01 / F-10)
      // Uses exact same deterministic (created_at ASC, id ASC) ordering as create_invoice_bundle_atomic.
      const { data: existingVendors, error: vendLookupErr } = await supabase
        .from("vendors")
        .select("*")
        .eq("company_id", ctx.companyId);
      if (vendLookupErr) throw new Error(vendLookupErr.message);

      const vendorResolution = resolveCompanyVendorDeterministic({
        companyId: ctx.companyId,
        vendorName: payload.vendorName,
        udyamNumber: payload.udyamNumber,
        vendors: (existingVendors ?? []) as Vendor[],
      });
      const matchedVendor =
        vendorResolution.status === "matched" ? vendorResolution.vendor : undefined;

      // I1: Scope PO lookup strictly to the verified vendor_id & refuse ambiguous multi-row hits
      let resolvedPoId: string | null = null;
      let resolvedPoObj: PurchaseOrder | null = null;
      let crossVendorPoWarning: string | null = null;
      if (payload.poNumber) {
        if (vendorResolution.status === "ambiguous") {
          crossVendorPoWarning = `Vendor identity is ambiguous across ${vendorResolution.matches.length} records; PO ${payload.poNumber} was NOT auto-linked and requires review.`;
        } else if (matchedVendor) {
          const { data: vendorPos, error: poErr } = await supabase
            .from("purchase_orders")
            .select("*, vendor:vendors(*), line_items:po_line_items(*)")
            .eq("company_id", ctx.companyId)
            .eq("vendor_id", matchedVendor.id)
            .eq("po_number", payload.poNumber);
          if (poErr) throw new Error(poErr.message);
          if (Array.isArray(vendorPos) && vendorPos.length === 1) {
            resolvedPoId = String(vendorPos[0].id);
            resolvedPoObj = vendorPos[0] as PurchaseOrder;
          } else if (Array.isArray(vendorPos) && vendorPos.length > 1) {
            crossVendorPoWarning = `Multiple Purchase Orders match ${payload.poNumber} for this supplier; refusing ambiguous auto-link.`;
          } else {
            // Check whether another vendor owns that PO number purely to emit an explicit audit warning
            const { data: otherPos, error: otherErr } = await supabase
              .from("purchase_orders")
              .select("id")
              .eq("company_id", ctx.companyId)
              .eq("po_number", payload.poNumber)
              .neq("vendor_id", matchedVendor.id)
              .limit(1);
            if (otherErr) throw new Error(otherErr.message);
            if (Array.isArray(otherPos) && otherPos.length > 0) {
              crossVendorPoWarning = `Referenced PO ${payload.poNumber} belongs to a different supplier and was NOT linked.`;
            }
          }
        }
      }

      let resolvedDuplicateOfId: string | null = null;
      if (payload.duplicateOfInvoiceNumber) {
        const { data: dupRow, error: dupErr } = await supabase
          .from("invoices")
          .select("id")
          .eq("company_id", ctx.companyId)
          .eq("invoice_number", payload.duplicateOfInvoiceNumber)
          .limit(1)
          .maybeSingle();
        if (dupErr) throw new Error(dupErr.message);
        if (dupRow?.id) resolvedDuplicateOfId = String(dupRow.id);
      }

      const evalVendor = buildVendorContextForIntake({
        companyId: ctx.companyId,
        vendorId: matchedVendor?.id ?? "pending-intake-vendor",
        payload,
        existingVendor: matchedVendor ?? null,
      });

      const syntheticForEval: Invoice = {
        id: "pending-intake-invoice",
        company_id: ctx.companyId,
        vendor_id: evalVendor.id,
        vendor: evalVendor,
        invoice_number: payload.invoiceNumber,
        po_id: resolvedPoId,
        po_number: payload.poNumber ?? null,
        amount: payload.amount,
        subtotal: payload.subtotal ?? null,
        tax_amount: payload.taxAmount ?? null,
        cgst_amount: payload.cgstAmount ?? null,
        sgst_amount: payload.sgstAmount ?? null,
        igst_amount: payload.igstAmount ?? null,
        other_charges: payload.otherCharges ?? null,
        round_off: payload.roundOff ?? null,
        discount_amount: payload.discountAmount ?? null,
        delivery_date: payload.deliveryDate,
        written_objection_date: payload.defectObjectionDate,
        objection_resolution_date: null,
        deemed_acceptance_date: null,
        acceptance_date: null,
        statutory_appointed_day: null,
        has_written_agreement: payload.hasWrittenAgreement,
        agreed_credit_days: payload.agreedCreditDays,
        final_statutory_payment_deadline: null,
        interest_commencement_date: null,
        rule_applied_note: null,
        status: payload.hasDefectObjection ? "Disputed" : "Pending",
        paid_date: null,
        alert_15d_sent: false,
        alert_15d_claimed_at: null,
        alert_5d_sent: false,
        alert_5d_claimed_at: null,
        created_at: new Date().toISOString(),
        line_items: payload.lineItems?.map((li, idx) => ({
          id: `tmp-${idx}`,
          company_id: ctx.companyId,
          invoice_id: "pending-intake-invoice",
          created_at: new Date().toISOString(),
          ...li,
        })),
      };

      const poMatchRes = resolvedPoObj
        ? matchInvoiceToPurchaseOrder({
            invoice: syntheticForEval,
            purchaseOrder: resolvedPoObj,
            poLineItems: resolvedPoObj.line_items,
            invoiceLineItems: syntheticForEval.line_items,
          })
        : null;

      const duplicateMatchesForAudit = detectDuplicateInvoices({
        candidate: {
          vendorName: payload.vendorName,
          invoiceNumber: payload.invoiceNumber,
          amount: payload.amount,
          deliveryDate: payload.deliveryDate,
          documentHash: payload.documentHash ?? null,
        },
        existingInvoices: invoices,
      });

      const detectedDiscrepancies = evaluateInvoiceDiscrepancies({
        invoice: syntheticForEval,
        poMatch: poMatchRes,
        duplicateMatches: duplicateMatchesForAudit,
        historicalInvoices: invoices,
      });
      if (crossVendorPoWarning) {
        detectedDiscrepancies.push({
          category: "po_mismatch",
          severity: "high",
          title: `Cross-vendor PO reference ignored (${payload.poNumber})`,
          explanation: crossVendorPoWarning,
          expectedValue: payload.vendorName,
          actualValue: payload.poNumber ?? undefined,
        });
      }

      const { data: bundleRes, error: rpcErr } = await supabase.rpc(
        "create_invoice_bundle_atomic",
        {
          p_company_id: ctx.companyId,
          p_vendor_name: payload.vendorName,
          p_udyam_number: payload.udyamNumber,
          p_udyam_registration_date: payload.udyamRegistrationDate,
          p_vendor_gstin: payload.vendorGstin ?? null,
          p_enterprise_tier: payload.enterpriseTier,
          p_activity_type: payload.activityType,
          p_udyam_verified: payload.udyamVerified,
          p_po_id: resolvedPoId,
          p_po_number: payload.poNumber ?? null,
          p_invoice_number: payload.invoiceNumber,
          p_amount: payload.amount,
          p_subtotal: payload.subtotal ?? null,
          p_tax_amount: payload.taxAmount ?? null,
          p_discount_amount: payload.discountAmount ?? null,
          p_currency: payload.currency ?? "INR",
          p_delivery_date: payload.deliveryDate,
          p_has_written_agreement: payload.hasWrittenAgreement,
          p_agreed_credit_days: payload.agreedCreditDays,
          p_credit_term_basis: payload.creditTermBasis ?? "unknown",
          p_document_hash: payload.documentHash ?? null,
          p_duplicate_status: payload.duplicateStatus ?? "none",
          p_duplicate_of_invoice_id: resolvedDuplicateOfId,
          p_po_match_status:
            poMatchRes?.status ?? (crossVendorPoWarning ? "mismatch" : "unmatched"),
          p_defect_objection:
            payload.hasDefectObjection &&
            payload.defectObjectionDate &&
            payload.defectReason
              ? {
                  objection_date: payload.defectObjectionDate,
                  reason: payload.defectReason,
                }
              : null,
          p_line_items: payload.lineItems ?? [],
          p_evidence: payload.evidenceFile
            ? {
                evidence_type: "invoice_document",
                file_name: payload.evidenceFile.fileName,
                mime_type: payload.evidenceFile.mimeType,
                file_size_bytes: payload.evidenceFile.fileSizeBytes,
                sha256_hash: payload.evidenceFile.sha256Hash,
                notes: JSON.stringify({
                  version: "intake-v1",
                  fields: payload.fieldEvidence ?? [],
                }),
              }
            : null,
          p_discrepancies: detectedDiscrepancies.map((d) => ({
            category: d.category,
            severity: d.severity,
            title: d.title,
            explanation: d.explanation,
            expected_value: d.expectedValue ?? null,
            actual_value: d.actualValue ?? null,
          })),
          p_cgst_amount: payload.cgstAmount ?? null,
          p_sgst_amount: payload.sgstAmount ?? null,
          p_igst_amount: payload.igstAmount ?? null,
          p_other_charges: payload.otherCharges ?? null,
          p_round_off: payload.roundOff ?? null,
        }
      );

      if (rpcErr || !bundleRes) {
        throw new Error(rpcErr?.message ?? "Failed to save invoice bundle atomically.");
      }

      await refreshWorkspace(ctx.companyId);
      showToast(`Saved ${payload.invoiceNumber} to statutory ledger.`);
    } finally {
      saveInFlightRef.current = false;
      setActionBusy(false);
    }
  };

  const handleExportMsme1 = () => {
    const csv = buildFormMsme1Csv({
      companyName: company?.name ?? "ArthNex Workspace",
      invoices,
      asOfDate,
    });
    triggerTextDownload("Form_MSME1_HalfYearly_Draft.csv", csv, "text/csv;charset=utf-8");
    showToast("Downloaded Form_MSME1_HalfYearly_Draft.csv.");
  };

  const handleExportReport = (kind: ReportExportKind) => {
    const csv = buildFinancialReportCsv({
      kind,
      companyName: company?.name ?? "ArthNex Workspace",
      invoices,
      purchaseOrders,
      vendors: uniqueVendors,
      asOfDate,
    });
    triggerTextDownload(`ArthNex_${kind}_${asOfDate}.csv`, csv, "text/csv;charset=utf-8");
    showToast(`Exported ${kind.replace(/_/g, " ")} CSV.`);
  };

  const handleTriggerAlerts = async () => {
    if (isDemoAccount || isSandboxActive) {
      throw new Error(
        "Outbound email alerts are disabled in the public Judge Demo workspace."
      );
    }
    const supabase = getSupabaseClient();
    const ctx = await ensureEditableSandbox();
    const targetCompanyId = ctx.companyId;
    const accessToken = ctx.accessToken;

    const sendWithToken = async (token: string) =>
      fetch("/api/send-alerts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          companyId: targetCompanyId,
          asOfDate,
        }),
      });

    let res = await sendWithToken(accessToken);

    if (res.status === 401) {
      const { data: refreshedData } = await supabase.auth.getSession();
      const retryToken = refreshedData.session?.access_token ?? null;
      if (!retryToken) {
        throw new Error("Session expired. Reinitialize your sandbox.");
      }
      res = await sendWithToken(retryToken);
      if (res.status === 401) {
        throw new Error("Session expired. Reinitialize your sandbox.");
      }
    }

    const json = await res.json();
    if (!res.ok) {
      const categories = Array.isArray(json.failed)
        ? Array.from(
            new Set(
              json.failed
                .map((f: { failureCategory?: string }) => f.failureCategory)
                .filter(
                  (c: unknown): c is string => typeof c === "string" && c.length > 0
                )
            )
          )
        : [];
      const catSuffix = categories.length > 0 ? ` [${categories.join(", ")}]` : "";
      const baseMsg =
        json.error ??
        (res.status === 502
          ? "Email alert delivery failed upstream."
          : "Failed to send deadline alerts.");
      throw new Error(`${baseMsg}${catSuffix}`);
    }
    await refreshWorkspace(targetCompanyId);
    return json;
  };

  useEffect(() => {
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (alertsOpen) setAlertsOpen(false);
      else if (disputeModalOpen) {
        setDisputeModalOpen(false);
        setDisputeTargetInvoice(null);
      } else if (simulatorDrawerOpen) setSimulatorDrawerOpen(false);
      else if (addDrawerOpen) setAddDrawerOpen(false);
      else if (selectedInvoiceId) setSelectedInvoiceId(null);
      else if (mobileNavOpen) setMobileNavOpen(false);
    };
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [
    alertsOpen,
    disputeModalOpen,
    simulatorDrawerOpen,
    addDrawerOpen,
    selectedInvoiceId,
    mobileNavOpen,
  ]);

  if (loading || !authChecked || !authUserId) {
    return (
      <div
        aria-busy="true"
        aria-label="Checking ArthNex session"
        className="arthnex-bg-mesh min-h-screen overflow-x-clip lg:pl-56 xl:pl-60"
      >
        <div className="h-16 border-b border-white/10 bg-[#080C21]/80 px-6 py-4">
          <div className="h-8 w-72 max-w-full animate-pulse rounded-full bg-white/10" />
        </div>
        <div className="mx-auto max-w-[1600px] space-y-5 px-4 py-6 sm:px-6 lg:px-8">
          <div className="h-9 w-56 animate-pulse rounded-xl bg-white/10" />
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 xl:grid-cols-4">
            {[0, 1, 2, 3].map((k) => (
              <div key={k} className="saas-card h-32 animate-pulse p-5" />
            ))}
          </div>
          <div className="grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-12">
            <div className="saas-card h-64 animate-pulse md:col-span-2 xl:col-span-5" />
            <div className="saas-card h-64 animate-pulse xl:col-span-4" />
            <div className="saas-card h-64 animate-pulse xl:col-span-3" />
          </div>
        </div>
      </div>
    );
  }

  if (!company)
    return (
      <main className="p-8" role="status">
        {errorBanner ?? "Workspace unavailable."}{" "}
        <button onClick={() => void handleSignOut()}>Sign out</button>
      </main>
    );

  return (
    <div className="arthnex-bg-mesh min-h-screen overflow-x-clip lg:pl-56 xl:pl-60">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-xl focus:bg-[#6D28D9] focus:px-4 focus:py-2 focus:text-xs focus:font-semibold focus:text-white"
      >
        Skip to main content
      </a>
      <SidebarNav
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        isSandboxActive={isSandboxActive}
        sandboxBusy={sandboxBusy}
        onLaunchSandbox={() => void handleLaunchSandbox()}
        onResetSandbox={() => void handleResetSandbox()}
        onOpenLegalGuide={() => setActiveTab("help")}
        onOpenAssistant={() => setActiveTab("assistant")}
        onSignOut={() => void handleSignOut()}
        mobileOpen={mobileNavOpen}
        onCloseMobile={() => setMobileNavOpen(false)}
      />

      <TopBar
        searchQuery={searchQuery}
        onSearchChange={(q) => {
          setSearchQuery(q);
          if (q.trim() && activeTab === "dashboard") {
            setActiveTab("invoices");
          }
        }}
        taxRegime={taxRegime}
        onTaxRegimeChange={handleTaxRegimeChange}
        alertCount={alertCount}
        alertSending={false}
        onTriggerBellAlerts={() => setAlertsOpen(true)}
        isSandboxActive={isSandboxActive}
        companyName={company?.name ?? "ArthNex Workspace"}
        userEmail={authUserEmail}
        userDisplayName={authUserName}
        onSignOut={() => void handleSignOut()}
        onOpenMobileNav={() => setMobileNavOpen(true)}
      />

      <main
        id="main-content"
        className="mx-auto w-full max-w-[1600px] space-y-5 px-4 pt-6 pb-20 sm:px-6 lg:px-8"
      >
        {arbitrageError && (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-2 rounded-2xl border border-amber-500/40 bg-amber-500/15 px-4 py-3 text-xs text-amber-100 backdrop-blur"
          >
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-300" />
            <span className="break-words">
              Financial calculation paused due to invalid invoice data: {arbitrageError}
            </span>
          </div>
        )}
        {errorBanner && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-rose-500/40 bg-rose-500/15 px-4 py-3 text-xs text-rose-200 backdrop-blur">
            <div className="flex min-w-0 items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-rose-300" />
              <span className="break-words">{errorBanner}</span>
            </div>
            <button
              type="button"
              onClick={() => setErrorBanner(null)}
              className="shrink-0 cursor-pointer font-semibold underline"
            >
              Dismiss
            </button>
          </div>
        )}

        {toastMsg && (
          <div
            className={`flex items-center gap-2 rounded-2xl border px-4 py-2.5 text-xs font-medium backdrop-blur ${
              toastTone === "warning"
                ? "border-amber-500/45 bg-amber-500/15 text-amber-200"
                : "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
            }`}
          >
            {toastTone === "warning" ? (
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-300" />
            ) : (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-300" />
            )}
            <span>{toastMsg}</span>
          </div>
        )}

        {activeTab === "dashboard" && (
          <>
            {debouncedSearchQuery.trim() && (
              <div className="rounded-xl border border-[#8B5CF6]/40 bg-[#6D28D9]/15 px-3.5 py-2 text-xs text-[#E2E8F0]">
                Invoice list is filtered by{" "}
                <strong className="text-white">&quot;{debouncedSearchQuery}&quot;</strong>
                ; portfolio summary metrics reflect the full active workspace.
              </div>
            )}
            <DashboardView
              invoices={filteredInvoices}
              summary={summary}
              taxRegime={taxRegime}
              taxSlabRate={taxSlabRate}
              asOfDate={asOfDate}
              actionBusy={actionBusy || sandboxBusy}
              onNavigateTab={setActiveTab}
              onOpenAddInvoice={() => setAddDrawerOpen(true)}
              onOpenSimulator={() => setSimulatorDrawerOpen(true)}
              onOpenDisputeModal={(inv) => {
                setDisputeTargetInvoice(inv ?? null);
                setDisputeModalOpen(true);
              }}
              onExportMsme1={handleExportMsme1}
              onMarkPaidAndVoucher={(inv) => setSelectedInvoiceId(inv.id)}
              onQuickResolveDispute={(inv) =>
                void runGuardedAction(() => handleResolveObjection(inv, asOfDate))
              }
              onDownloadAuditNote={handleDownloadAuditNote}
              onViewBreakdown={(inv) => setSelectedInvoiceId(inv.id)}
            />
          </>
        )}

        {activeTab === "invoices" && (
          <div className="animate-page-enter space-y-5">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h1 className="text-2xl font-bold tracking-tight text-white">Invoices</h1>
                <p className="mt-0.5 text-sm text-[#94A3B8]">
                  Full searchable ledger with Sec. 15 statutory caps and Sec. 2(b) dispute
                  tracking
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAddDrawerOpen(true)}
                className="arthnex-btn-primary inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold sm:w-auto"
              >
                <Plus className="h-4 w-4" />
                Add Invoice
              </button>
            </div>

            <InvoiceLedgerTable
              invoices={filteredInvoices}
              allocations={summary.allocations}
              fyEndDate={summary.fyEndDate}
              asOfDate={asOfDate}
              taxSlabRate={taxSlabRate}
              actionBusy={actionBusy || sandboxBusy}
              selectedInvoiceId={selectedInvoiceId}
              onSelectInvoice={(inv) => setSelectedInvoiceId(inv.id)}
              onMarkPaidAndVoucher={(inv) => setSelectedInvoiceId(inv.id)}
              onQuickResolveDispute={(inv) =>
                void runGuardedAction(() => handleResolveObjection(inv, asOfDate))
              }
              onDownloadAuditNote={handleDownloadAuditNote}
            />
          </div>
        )}

        {activeTab === "vendors" && (
          <VendorsView
            asOfDate={asOfDate}
            invoices={filteredInvoices}
            isBusy={actionBusy || sandboxBusy}
            onVerifyVendor={(inv) => runGuardedAction(() => handleVerifyVendor(inv))}
            onSelectInvoice={(inv) => setSelectedInvoiceId(inv.id)}
          />
        )}

        {activeTab === "purchase_orders" && (
          <PurchaseOrdersView
            purchaseOrders={purchaseOrders}
            invoices={invoices}
            vendors={uniqueVendors}
            isBusy={actionBusy || sandboxBusy}
            searchQuery={debouncedSearchQuery}
            onClearSearch={() => {
              setSearchQuery("");
              setDebouncedSearchQuery("");
            }}
            onCreatePurchaseOrder={handleCreatePurchaseOrder}
            onLinkInvoiceToPo={handleLinkInvoiceToPo}
            onInspectInvoice={(inv) => setSelectedInvoiceId(inv.id)}
          />
        )}

        {activeTab === "optimizer" && (
          <div className="animate-page-enter space-y-5">
            <div>
              <h1 className="text-2xl font-bold tracking-tight text-white">
                Tax Optimizer
              </h1>
              <p className="mt-0.5 text-sm text-[#94A3B8]">
                Interactive March 31 Cash-vs-Tax Arbitrage Simulator (0/1 Knapsack)
              </p>
            </div>

            <DecisionDesk
              company={company}
              invoices={invoices}
              orders={purchaseOrders}
              cutoff={asOfDate}
              inspect={setSelectedInvoiceId}
              onRefreshWorkspace={() => refreshWorkspace(company.id)}
              key={company.id}
            />
            <LiquidityOptimizer
              availableCashBudget={availableCashBudget}
              taxSlabRate={taxSlabRate}
              taxRegime={taxRegime}
              rbiOverrideRate={rbiOverrideRate}
              asOfDate={asOfDate}
              isSandboxActive={isSandboxActive}
              summary={summary}
              onChangeBudget={handleBudgetChange}
              onChangeTaxRate={handleTaxRateChange}
              onChangeTaxRegime={handleTaxRegimeChange}
              onChangeRbiOverride={handleRbiOverrideChange}
              onChangeAsOfDate={handleAsOfDateChange}
            />

            <InvoiceLedgerTable
              invoices={filteredInvoices}
              allocations={summary.allocations}
              fyEndDate={summary.fyEndDate}
              asOfDate={asOfDate}
              taxSlabRate={taxSlabRate}
              actionBusy={actionBusy || sandboxBusy}
              selectedInvoiceId={selectedInvoiceId}
              onSelectInvoice={(inv) => setSelectedInvoiceId(inv.id)}
              onMarkPaidAndVoucher={(inv) => setSelectedInvoiceId(inv.id)}
              onQuickResolveDispute={(inv) =>
                void runGuardedAction(() => handleResolveObjection(inv, asOfDate))
              }
              onDownloadAuditNote={handleDownloadAuditNote}
            />
          </div>
        )}

        {activeTab === "reports" && (
          <ComplianceReportsView
            invoices={invoices}
            purchaseOrders={purchaseOrders}
            taxRegime={taxRegime}
            asOfDate={asOfDate}
            onExportMsme1={handleExportMsme1}
            onExportReport={handleExportReport}
            onDownloadAuditNote={handleDownloadAuditNote}
          />
        )}

        {activeTab === "assistant" && (
          <AssistantView
            companyId={company?.id ?? null}
            companyName={
              company?.name ??
              (isSandboxActive ? "Judge Demo Sandbox" : "ArthNex Workspace")
            }
            asOfDate={asOfDate}
            isSandboxActive={isSandboxActive}
            invoices={invoices}
            summary={summary}
            taxRegime={taxRegime}
            onLaunchSandbox={ensureEditableSandbox}
            onNavigateTab={setActiveTab}
            onExportMsme1={handleExportMsme1}
          />
        )}

        {activeTab === "help" && (
          <HelpCenterView
            isWorkspaceLoaded={Boolean(company)}
            isSandboxActive={isSandboxActive}
            workspaceMode={
              isSandboxActive ? "sandbox" : isDemoAccount ? "demo" : "production"
            }
            onNavigateTab={setActiveTab}
            onOpenAssistant={() => setActiveTab("assistant")}
            onOpenAddInvoice={() => setAddDrawerOpen(true)}
          />
        )}
      </main>

      {addDrawerOpen && (
        <AddInvoiceDrawer
          key={`${authUserId ?? "none"}:${authAccountType}:${authEmailConfirmed ? "1" : "0"}:${company?.id ?? "none"}`}
          isOpen={addDrawerOpen}
          isSaving={actionBusy || sandboxBusy}
          isSandboxActive={isSandboxActive}
          canUseExtraction={canUseExtraction}
          extractionAccessReason={extractionAccessReason}
          sandboxBusy={sandboxBusy}
          companyId={company?.id ?? null}
          vendors={uniqueVendors}
          existingInvoices={invoices}
          purchaseOrders={purchaseOrders}
          onLaunchSandbox={() => void handleLaunchSandbox()}
          onClose={() => setAddDrawerOpen(false)}
          onSaveInvoice={handleSaveParsedInvoice}
        />
      )}

      {simulatorDrawerOpen && (
        <TaxSimulatorDrawer
          isOpen={simulatorDrawerOpen}
          onClose={() => setSimulatorDrawerOpen(false)}
          invoices={invoices}
          availableCashBudget={availableCashBudget}
          taxSlabRate={taxSlabRate}
          taxRegime={taxRegime}
          rbiOverrideRate={rbiOverrideRate}
          asOfDate={asOfDate}
          summary={summary}
          onChangeBudget={handleBudgetChange}
          onChangeTaxRate={handleTaxRateChange}
          onChangeTaxRegime={handleTaxRegimeChange}
          onChangeRbiOverride={handleRbiOverrideChange}
          onChangeAsOfDate={handleAsOfDateChange}
        />
      )}

      {disputeModalOpen && (
        <QualityDisputeModal
          isOpen={disputeModalOpen}
          invoices={invoices}
          initialInvoice={disputeTargetInvoice}
          asOfDate={asOfDate}
          isBusy={actionBusy || sandboxBusy}
          onClose={() => {
            setDisputeModalOpen(false);
            setDisputeTargetInvoice(null);
          }}
          onLogObjection={handleLogObjection}
          onResolveObjection={handleResolveObjection}
        />
      )}

      {selectedInvoice && (
        <InvoiceAuditDrawer
          key={selectedInvoice.id}
          invoice={selectedInvoice}
          purchaseOrders={purchaseOrders}
          allocation={summary.allocations[selectedInvoice.id]}
          taxRegime={taxRegime}
          fyEndDate={summary.fyEndDate}
          asOfDate={asOfDate}
          isBusy={actionBusy || sandboxBusy}
          onClose={() => setSelectedInvoiceId(null)}
          onLogObjection={handleLogObjection}
          onResolveObjection={handleResolveObjection}
          onRecordPayment={handleRecordPayment}
          onReversePayment={handleReversePayment}
          onUpdateDiscrepancyStatus={handleUpdateDiscrepancyStatus}
          onUpdateDuplicateStatus={handleUpdateDuplicateStatus}
          onAddEvidence={handleAddEvidence}
          onVerifyVendor={(inv) => runGuardedAction(() => handleVerifyVendor(inv))}
          onDownloadAuditNote={handleDownloadAuditNote}
        />
      )}

      {alertsOpen && (
        <AlertPreviewModal
          isOpen={alertsOpen}
          invoices={invoices}
          asOfDate={asOfDate}
          taxSlabRate={taxSlabRate}
          isSandboxActive={isSandboxActive || isDemoAccount}
          onClose={() => setAlertsOpen(false)}
          onTriggerAlerts={handleTriggerAlerts}
        />
      )}

      <FloatingSandboxPill
        isSandboxActive={isSandboxActive}
        isBusy={sandboxBusy}
        onResetDemo={() => void handleResetSandbox()}
      />
    </div>
  );
}
