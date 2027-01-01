-- Rollback for 024_service_role_explicit_grants.sql
BEGIN;

REVOKE SELECT, UPDATE ON TABLE public.invoices FROM service_role;
REVOKE SELECT ON TABLE
  public.companies,
  public.vendors,
  public.purchase_orders,
  public.po_line_items,
  public.defect_objections,
  public.invoice_line_items,
  public.invoice_payments,
  public.invoice_discrepancies,
  public.rbi_bank_rates
FROM service_role;

COMMIT;
