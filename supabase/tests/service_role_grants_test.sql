-- pgTAP suite for 024_service_role_explicit_grants.sql
BEGIN;
SELECT plan(6);

SELECT ok(
  has_table_privilege('service_role', 'public.companies', 'SELECT'),
  'service_role can SELECT public.companies'
);
SELECT ok(
  has_table_privilege('service_role', 'public.invoices', 'SELECT')
  AND has_table_privilege('service_role', 'public.invoices', 'UPDATE'),
  'service_role can SELECT and UPDATE public.invoices'
);
SELECT ok(
  has_table_privilege('service_role', 'public.vendors', 'SELECT')
  AND has_table_privilege('service_role', 'public.purchase_orders', 'SELECT')
  AND has_table_privilege('service_role', 'public.rbi_bank_rates', 'SELECT'),
  'service_role can SELECT vendors, purchase_orders, and rbi_bank_rates'
);
SELECT ok(
  has_table_privilege('service_role', 'public.invoice_line_items', 'SELECT')
  AND has_table_privilege('service_role', 'public.invoice_payments', 'SELECT')
  AND has_table_privilege('service_role', 'public.invoice_discrepancies', 'SELECT')
  AND has_table_privilege('service_role', 'public.defect_objections', 'SELECT')
  AND has_table_privilege('service_role', 'public.po_line_items', 'SELECT'),
  'service_role can SELECT invoice/PO child tables for embedded joins'
);
SELECT ok(
  NOT has_table_privilege('anon', 'public.ai_usage_budgets', 'SELECT')
  AND NOT has_table_privilege('authenticated', 'public.ai_usage_budgets', 'SELECT'),
  'anon and authenticated remain blocked from internal AI budget tables'
);
SELECT ok(
  NOT has_table_privilege('anon', 'public.rbi_bank_rates', 'DELETE')
  AND NOT has_table_privilege('authenticated', 'public.rbi_bank_rates', 'DELETE'),
  'anon and authenticated cannot DELETE from rbi_bank_rates'
);

SELECT * FROM finish();
ROLLBACK;
