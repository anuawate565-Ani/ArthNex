BEGIN;
LOCK TABLE public.cash_inputs,public.goods_receipts,public.workspace_audit,public.invoice_payments IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS(SELECT FROM public.workspace_audit) OR EXISTS(SELECT FROM public.goods_receipts)
 OR EXISTS(SELECT FROM public.cash_inputs) OR EXISTS(SELECT FROM public.invoice_payments WHERE reversed_on IS NOT NULL)
 THEN RAISE EXCEPTION 'Rollback refused: milestone history exists. Preserve it and use a forward repair.'; END IF;
END $$;
DROP FUNCTION public.record_confirmed_payment(uuid,uuid,uuid,date,numeric,text,text,text),public.authorized_alert_recipient(uuid,text),public.record_report_generation(uuid,date,uuid);
DROP FUNCTION public.provision_user_workspace(text),public.seed_judge_sandbox(),public.reset_judge_sandbox();
ALTER FUNCTION public.provision_user_workspace_018(text) RENAME TO provision_user_workspace;
ALTER FUNCTION public.seed_judge_sandbox_018() RENAME TO seed_judge_sandbox;
ALTER FUNCTION public.reset_judge_sandbox_018() RENAME TO reset_judge_sandbox;
GRANT EXECUTE ON FUNCTION public.seed_judge_sandbox(),public.reset_judge_sandbox(),public.provision_user_workspace(text),public.resolve_invoice_discrepancy_atomic(uuid,uuid,uuid,text,text,uuid) TO authenticated;
DROP FUNCTION public.transition_exception(uuid,uuid,uuid,text,text,text,uuid),public.assert_session_kind(boolean);
DROP POLICY verified_company ON public.companies;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['vendors','invoices','purchase_orders','po_line_items','invoice_line_items','invoice_payments','defect_objections','invoice_evidence','invoice_discrepancies','invoice_audit_events'] LOOP
 EXECUTE format('DROP POLICY verified_workspace ON public.%I',t);
 END LOOP;
 FOREACH t IN ARRAY ARRAY['companies','vendors','invoices','purchase_orders','po_line_items','invoice_line_items','invoice_payments','defect_objections','invoice_evidence','invoice_discrepancies','cash_inputs','goods_receipts'] LOOP
 EXECUTE format('DROP TRIGGER capture_business_event ON public.%I',t);
 END LOOP;
END $$;
DROP TABLE public.cash_inputs,public.goods_receipts,public.workspace_audit;
DROP INDEX public.po_line_workspace_key;
DROP TRIGGER stamp_reversal ON public.invoice_payments;
ALTER TABLE public.invoice_payments DROP COLUMN reversed_on;
DROP FUNCTION public.guard_receipt_quantity(),public.capture_business_event(),public.stamp_reversal(),public.workspace_permitted(uuid);
COMMIT;
