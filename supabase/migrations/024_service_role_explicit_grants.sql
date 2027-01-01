-- ArthaNex V5.0 — Explicit Least-Privilege service_role Table Grants
-- Fixes hosted Supabase projects created with Automatic API access grants disabled.
-- Historical migrations 001–023 remain untouched.
-- Does NOT grant any new permissions to PUBLIC, anon, or authenticated.
-- Does NOT disable or weaken Row Level Security.

BEGIN;

-- Read-only server-side access required by src/app/api/* routes (including PostgREST embedded joins)
GRANT SELECT ON TABLE
  public.companies,
  public.vendors,
  public.purchase_orders,
  public.po_line_items,
  public.defect_objections,
  public.invoice_line_items,
  public.invoice_payments,
  public.invoice_discrepancies,
  public.rbi_bank_rates
TO service_role;

-- Server-side alert claim/finalization/release updates required by /api/send-alerts & /api/process-alert-retries
GRANT SELECT, UPDATE ON TABLE
  public.invoices
TO service_role;

COMMIT;
