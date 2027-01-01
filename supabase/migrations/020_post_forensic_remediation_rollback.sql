-- Safe rollback for Migration 020 (refuses to drop if match allocation history exists)
BEGIN;

LOCK TABLE public.three_way_match_allocations IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.three_way_match_allocations) THEN
    RAISE EXCEPTION 'Rollback refused: three_way_match_allocations history exists. Preserve it and use a forward repair.';
  END IF;
END;
$$;

DROP FUNCTION IF EXISTS public.allocate_three_way_match(uuid, uuid, uuid, uuid, text, text, numeric, numeric, numeric, text, integer);
DROP TRIGGER IF EXISTS capture_business_event ON public.three_way_match_allocations;
DROP TRIGGER IF EXISTS trg_guard_match_allocation ON public.three_way_match_allocations;
DROP FUNCTION IF EXISTS public.guard_match_allocation();
DROP INDEX IF EXISTS public.idx_workspace_audit_filter_cursor;
DROP TABLE IF EXISTS public.three_way_match_allocations;

COMMIT;
