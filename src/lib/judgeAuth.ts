import { getSupabaseClient } from "./supabaseClient";
import type { Company, Invoice, PurchaseOrder, RbiBankRate } from "./types";

export const DEMO_COMPANY_ID = "00000000-0000-0000-0000-000000000001";

export interface SandboxSessionResult {
  companyId: string;
  userId: string;
  accessToken: string;
}

export async function ensureJudgeSandbox(): Promise<SandboxSessionResult> {
  const supabase = getSupabaseClient();
  const { data: sessionData } = await supabase.auth.getSession();
  let session = sessionData.session;

  if (session?.expires_at && session.expires_at * 1000 < Date.now() + 60_000) {
    const { data: refreshed } = await supabase.auth.refreshSession();
    session = refreshed.session ?? null;
  }

  if (!session) {
    const { data: signInData, error: signInErr } =
      await supabase.auth.signInAnonymously();
    if (signInErr || !signInData.session) {
      throw new Error(
        signInErr?.message ??
          "Anonymous sign-in failed. Confirm Anonymous Sign-Ins are enabled in Supabase Auth."
      );
    }
    session = signInData.session;
  }

  const { data: companyId, error: rpcErr } = await supabase.rpc("seed_judge_sandbox");
  if (rpcErr || !companyId) {
    throw new Error(rpcErr?.message ?? "Failed to initialize isolated judge sandbox.");
  }

  return {
    companyId: String(companyId),
    userId: session.user.id,
    accessToken: session.access_token,
  };
}

export async function resetJudgeSandboxWorkspace(): Promise<string> {
  const supabase = getSupabaseClient();
  const { data: sessionData } = await supabase.auth.getSession();
  if (!sessionData.session) {
    const seeded = await ensureJudgeSandbox();
    return seeded.companyId;
  }

  const { data: companyId, error } = await supabase.rpc("reset_judge_sandbox");
  if (error || !companyId) {
    throw new Error(error?.message ?? "Failed to reset judge sandbox.");
  }
  return String(companyId);
}

export async function loadWorkspaceSnapshot(companyId: string): Promise<{
  company: Company;
  invoices: Invoice[];
  purchaseOrders: PurchaseOrder[];
  rbiRates: RbiBankRate[];
}> {
  const supabase = getSupabaseClient();

  const [compRes, invRes, poRes, ratesRes] = await Promise.all([
    supabase.from("companies").select("*").eq("id", companyId).maybeSingle(),
    supabase
      .from("invoices")
      .select(
        "*, vendor:vendors(*), defect_objections(*), line_items:invoice_line_items(*), payments:invoice_payments(*), audit_events:invoice_audit_events(*), evidence:invoice_evidence(*), discrepancies:invoice_discrepancies(*)"
      )
      .eq("company_id", companyId)
      .order("final_statutory_payment_deadline", {
        ascending: true,
        nullsFirst: false,
      })
      .order("created_at", { ascending: true }),
    supabase
      .from("purchase_orders")
      .select("*, vendor:vendors(*), line_items:po_line_items(*)")
      .eq("company_id", companyId)
      .order("po_date", { ascending: false }),
    supabase
      .from("rbi_bank_rates")
      .select("*")
      .order("effective_from", { ascending: false }),
  ]);

  if (compRes.error || !compRes.data) {
    throw new Error(compRes.error?.message ?? "Company workspace not found.");
  }
  if (invRes.error) {
    throw new Error(invRes.error.message);
  }
  if (poRes.error) {
    throw new Error(poRes.error.message);
  }
  if (ratesRes.error) {
    throw new Error(ratesRes.error.message);
  }

  return {
    company: compRes.data as Company,
    invoices: (invRes.data ?? []) as Invoice[],
    purchaseOrders: (poRes.data ?? []) as PurchaseOrder[],
    rbiRates: (ratesRes.data ?? []) as RbiBankRate[],
  };
}
