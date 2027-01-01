# ArthNex — Complete Release File Manifest

This manifest enumerates every required runtime module, component, API route, test suite, migration, rollback script, script, and config file for ArthNex (`001`–`024`).

> Note: Optional browser QA artifacts under `qa-evidence/` are preserved as audit evidence and are **not** required for runtime builds or clean-checkout deployments.

Verify disk existence, manifest completeness, CI coverage, and Git tracking status with: `node scripts/check-release-files.mjs`

> **Clean-Checkout Notice:** Listing a file here does NOT mean it is committed in Git. Run `node scripts/check-release-files.mjs` to inspect exact `GIT_TRACKED` vs `UNTRACKED` counts.

## Root, Config & CI

- `.env.example`
- `.github/workflows/ci.yml`
- `.gitignore`
- `.gitleaks.toml`
- `.prettierignore`
- `.prettierrc.json`
- `eslint.config.mjs`
- `LICENSE`
- `next.config.ts`
- `package.json`
- `package-lock.json`
- `postcss.config.mjs`
- `README.md`
- `tsconfig.json`
- `vercel.json`
- `RELEASE_READINESS.md`
- `RELEASE_MANIFEST.md`
- `ARTHANEX_HYBRID_AI_V3_FINAL_QA_REPORT.md`
- `ARTHANEX_V4_FINAL_PRE_DEPLOYMENT_ACCEPTANCE_REPORT.md`
- `ARTHANEX_V4_1_ACCEPTANCE_REPORT.md`
- `ARTHANEX_V5_HOSTED_SUPABASE_ACCEPTANCE_REPORT.md`
- `scripts/check-release-files.mjs`
- `scripts/check-tap.mjs`

## Public Screenshots (Synthetic Demo Data)

- `assets/screenshots/ai-copilot-grounded.png`
- `assets/screenshots/dashboard-desktop.png`
- `assets/screenshots/dashboard-mobile.png`
- `assets/screenshots/decision-desk-3way-match.png`
- `assets/screenshots/invoice-audit-payment-ledger.png`
- `assets/screenshots/invoice-audit-payment-reversed.png`
- `assets/screenshots/purchase-orders.png`
- `assets/screenshots/tax-optimizer-budget.png`
- `assets/screenshots/v3_copilot_1280x720.png`
- `assets/screenshots/v3_copilot_1440x900.png`
- `assets/screenshots/v3_copilot_1920x1080.png`
- `assets/screenshots/v3_copilot_360x800.png`
- `assets/screenshots/v3_copilot_390x844.png`
- `assets/screenshots/v3_copilot_768x1024.png`
- `assets/screenshots/v4_copilot_1440x900.png`
- `assets/screenshots/v4_copilot_1920x1080.png`
- `assets/screenshots/v4_copilot_360x800.png`
- `assets/screenshots/v4_copilot_390x844.png`
- `assets/screenshots/v4_copilot_768x1024.png`
- `assets/screenshots/v4_dashboard_1440x900.png`
- `assets/screenshots/v41_copilot_natural_1440x900.png`
- `assets/screenshots/workspace-audit-history.png`

## App Routes & Styles

- `src/app/api/assistant/route.ts`
- `src/app/api/extract-invoice/route.ts`
- `src/app/api/process-alert-retries/route.ts`
- `src/app/api/send-alerts/route.ts`
- `src/app/forgot-password/page.tsx`
- `src/app/globals.css`
- `src/app/icon.svg`
- `src/app/layout.tsx`
- `src/app/login/page.tsx`
- `src/app/page.tsx`
- `src/app/reset-password/page.tsx`
- `src/app/signup/page.tsx`

## Components

- `src/components/AddInvoiceDrawer.tsx`
- `src/components/AlertPreviewModal.tsx`
- `src/components/AnimatedNumber.tsx`
- `src/components/AssistantDrawer.tsx`
- `src/components/AssistantView.tsx`
- `src/components/AuthShell.tsx`
- `src/components/ComplianceReportsView.tsx`
- `src/components/DashboardView.tsx`
- `src/components/DecisionDesk.tsx`
- `src/components/EvidenceReview.tsx`
- `src/components/FloatingSandboxPill.tsx`
- `src/components/HelpCenterView.tsx`
- `src/components/InvoiceAuditDrawer.tsx`
- `src/components/InvoiceLedgerTable.tsx`
- `src/components/LiquidityOptimizer.tsx`
- `src/components/PurchaseOrdersView.tsx`
- `src/components/QualityDisputeModal.tsx`
- `src/components/SafeMarkdown.tsx`
- `src/components/SidebarNav.tsx`
- `src/components/TaxSimulatorDrawer.tsx`
- `src/components/TopBar.tsx`
- `src/components/VendorsView.tsx`

## Runtime Libraries & Security Modules

- `src/lib/amountParser.ts`
- `src/lib/arbitrage.ts`
- `src/lib/arthnexProductKnowledge.ts`
- `src/lib/assistantRequest.ts`
- `src/lib/authConfig.ts`
- `src/lib/copilotTools.ts`
- `src/lib/creditTermParser.ts`
- `src/lib/dateParser.ts`
- `src/lib/decisionSupport.ts`
- `src/lib/discrepancyEngine.ts`
- `src/lib/duplicateDetection.ts`
- `src/lib/exports.ts`
- `src/lib/extractSanitizer.ts`
- `src/lib/fieldEvidence.ts`
- `src/lib/financialAssistant.ts`
- `src/lib/financialYear.ts`
- `src/lib/formatters.ts`
- `src/lib/invoiceFormValidation.ts`
- `src/lib/invoicePersistence.ts`
- `src/lib/invoicePolicy.ts`
- `src/lib/invoiceStatus.ts`
- `src/lib/judgeAuth.ts`
- `src/lib/parserTypes.ts`
- `src/lib/paymentLedger.ts`
- `src/lib/poMatching.ts`
- `src/lib/rateLimit.ts`
- `src/lib/ruleParser.ts`
- `src/lib/sandboxMapping.ts`
- `src/lib/supabaseClient.ts`
- `src/lib/threeWayMatchClient.ts`
- `src/lib/types.ts`
- `src/lib/security/alertsHandler.ts`
- `src/lib/security/assistantHandler.ts`
- `src/lib/security/auth.ts`
- `src/lib/security/distributedRateLimit.ts`
- `src/lib/security/errors.ts`
- `src/lib/security/extractHandler.ts`
- `src/lib/security/groqConfig.ts`
- `src/lib/security/promptEscape.ts`
- `src/lib/security/retryQueue.ts`
- `src/lib/security/ai/adapters/gemini.ts`
- `src/lib/security/ai/adapters/groq.ts`
- `src/lib/security/ai/config.ts`
- `src/lib/security/ai/distributedBudget.ts`
- `src/lib/security/ai/health.ts`
- `src/lib/security/ai/router.ts`
- `src/lib/security/ai/types.ts`

## Node Unit & Route Tests

- `src/lib/__tests__/aiProviderRouter.test.ts`
- `src/lib/__tests__/arbitrage.test.ts`
- `src/lib/__tests__/assistantRoute.test.ts`
- `src/lib/__tests__/authConfig.test.ts`
- `src/lib/__tests__/criticalRemediation.test.ts`
- `src/lib/__tests__/decisionSupport.test.ts`
- `src/lib/__tests__/defRemediation.test.ts`
- `src/lib/__tests__/demoIsolation.test.ts`
- `src/lib/__tests__/exports.test.ts`
- `src/lib/__tests__/extractInvoiceRoute.test.ts`
- `src/lib/__tests__/extractSanitizer.test.ts`
- `src/lib/__tests__/finalHardening.test.ts`
- `src/lib/__tests__/finalRemediation20261231.test.ts`
- `src/lib/__tests__/financialIntegrityPhase1.test.ts`
- `src/lib/__tests__/hybridAiEvaluation.test.ts`
- `src/lib/__tests__/invoiceStatus.test.ts`
- `src/lib/__tests__/masterRemediation.test.ts`
- `src/lib/__tests__/parserTypeSafety.test.ts`
- `src/lib/__tests__/parsers.test.ts`
- `src/lib/__tests__/phase2InvoiceFlow.test.ts`
- `src/lib/__tests__/postForensicRemediation.test.ts`
- `src/lib/__tests__/productEngines.test.ts`
- `src/lib/__tests__/rateLimit.test.ts`
- `src/lib/__tests__/round3Remediation.test.ts`
- `src/lib/__tests__/ruleParser.test.ts`
- `src/lib/__tests__/securityAuth.test.ts`
- `src/lib/__tests__/securityRound2.test.ts`
- `src/lib/__tests__/sendAlertsRoute.test.ts`
- `src/lib/__tests__/targetedRemediation.test.ts`
- `src/lib/__tests__/v41NaturalLanguageCopilot.test.ts`

## Supabase Migrations & Rollbacks

- `supabase/migrations/001_initial_schema.sql`
- `supabase/migrations/002_rls_security.sql`
- `supabase/migrations/003_p0_security_hardening.sql`
- `supabase/migrations/004_p0_alert_claim_tokens.sql`
- `supabase/migrations/005_product_expansion.sql`
- `supabase/migrations/006_adversarial_hardening.sql`
- `supabase/migrations/006_adversarial_hardening_rollback.sql`
- `supabase/migrations/007_financial_integrity_duplicate_po_guards.sql`
- `supabase/migrations/007_financial_integrity_duplicate_po_guards_rollback.sql`
- `supabase/migrations/008_discrepancy_resolution_audit_guards.sql`
- `supabase/migrations/008_discrepancy_resolution_audit_guards_rollback.sql`
- `supabase/migrations/009_discrepancy_status_write_guard.sql`
- `supabase/migrations/009_discrepancy_status_write_guard_rollback.sql`
- `supabase/migrations/010_notification_retry_queue.sql`
- `supabase/migrations/010_notification_retry_queue_rollback.sql`
- `supabase/migrations/011_invoice_gst_component_persistence.sql`
- `supabase/migrations/011_invoice_gst_component_persistence_rollback.sql`
- `supabase/migrations/012_distributed_rate_limit.sql`
- `supabase/migrations/012_distributed_rate_limit_rollback.sql`
- `supabase/migrations/013_notification_lifecycle_and_security_guards.sql`
- `supabase/migrations/013_notification_lifecycle_and_security_guards_rollback.sql`
- `supabase/migrations/014_targeted_remediation_guards.sql`
- `supabase/migrations/014_targeted_remediation_guards_rollback.sql`
- `supabase/migrations/015_seed_judge_sandbox_gst_components.sql`
- `supabase/migrations/015_seed_judge_sandbox_gst_components_rollback.sql`
- `supabase/migrations/016_user_workspace_provisioning.sql`
- `supabase/migrations/016_user_workspace_provisioning_rollback.sql`
- `supabase/migrations/017_verified_email_enforcement.sql`
- `supabase/migrations/017_verified_email_enforcement_rollback.sql`
- `supabase/migrations/018_gst_nonneg_and_sandbox_temp_qual.sql`
- `supabase/migrations/018_gst_nonneg_and_sandbox_temp_qual_rollback.sql`
- `supabase/migrations/019_decision_support.sql`
- `supabase/migrations/019_decision_support_rollback.sql`
- `supabase/migrations/020_post_forensic_remediation.sql`
- `supabase/migrations/020_post_forensic_remediation_rollback.sql`
- `supabase/migrations/021_three_way_match_hardening.sql`
- `supabase/migrations/021_three_way_match_hardening_rollback.sql`
- `supabase/migrations/022_three_way_match_invoice_integrity.sql`
- `supabase/migrations/022_three_way_match_invoice_integrity_rollback.sql`
- `supabase/migrations/023_durable_ai_budgets.sql`
- `supabase/migrations/023_durable_ai_budgets_rollback.sql`
- `supabase/migrations/024_service_role_explicit_grants.sql`
- `supabase/migrations/024_service_role_explicit_grants_rollback.sql`

## SQL pgTAP Suites

- `supabase/tests/decision_support_test.sql`
- `supabase/tests/post_forensic_remediation_test.sql`
- `supabase/tests/three_way_match_hardening_test.sql`
- `supabase/tests/three_way_match_invoice_integrity_test.sql`
- `supabase/tests/discrepancy_integrity_test.sql`
- `supabase/tests/discrepancy_write_guard_test.sql`
- `supabase/tests/distributed_rate_limit_test.sql`
- `supabase/tests/durable_ai_budgets_test.sql`
- `supabase/tests/financial_integrity_test.sql`
- `supabase/tests/gst_components_test.sql`
- `supabase/tests/notification_lifecycle_test.sql`
- `supabase/tests/notification_retry_queue_test.sql`
- `supabase/tests/product_expansion_test.sql`
- `supabase/tests/r3_hardening_test.sql`
- `supabase/tests/rls_test.sql`
- `supabase/tests/seed_gst_components_test.sql`
- `supabase/tests/service_role_grants_test.sql`
- `supabase/tests/targeted_remediation_test.sql`
- `supabase/tests/user_workspace_provisioning_test.sql`
- `supabase/tests/verified_email_enforcement_test.sql`
