export type TaxRegime = "ITA_1961_43BH" | "ITA_2025_37_2_G";

export type EnterpriseTier = "Micro" | "Small" | "Medium" | "Unregistered" | "Unknown";

export type ActivityType =
  "Manufacturing" | "Service" | "Trader" | "Mixed_Unverified" | "Unknown";

export type SupplierEligibilityStatus =
  "Eligible" | "Not_Eligible" | "Pending_Verification" | "Historical_Status_Review";

export type InvoiceStatus = "Pending" | "Disputed" | "Paid";

export type VerificationStatus = "VERIFIED" | "UNVERIFIED" | "REQUIRES_LEGAL_REVIEW";

export type RbiRateStatus = "verified" | "override" | "unavailable";

export interface RbiBankRate {
  id: string;
  rate_percent: number;
  effective_from: string;
  effective_to: string | null;
  source_url: string;
  verified_at: string;
  verification_status: VerificationStatus;
}

export interface Company {
  id: string;
  owner_id: string | null;
  is_sandbox: boolean;
  name: string;
  tax_regime: TaxRegime;
  tax_slab_rate: number;
  available_cash_budget: number;
  rbi_bank_rate_override: number | null;
  created_at: string;
}

export interface Vendor {
  id: string;
  company_id: string;
  name: string;
  udyam_number: string | null;
  udyam_format_valid: boolean;
  udyam_registration_date: string | null;
  gstin?: string | null;
  enterprise_tier: EnterpriseTier;
  activity_type: ActivityType;
  supplier_eligibility_status: SupplierEligibilityStatus;
  eligibility_reason: string | null;
  eligibility_source: string | null;
  eligibility_verified_at: string | null;
  is_43bh_eligible: boolean;
  created_at: string;
}

export type PurchaseOrderStatus = "Open" | "Partially_Billed" | "Closed" | "Cancelled";
export type PoMatchStatus = "unmatched" | "matched" | "partial_mismatch" | "mismatch";
export type DuplicateStatus =
  "none" | "suspected" | "confirmed_duplicate" | "confirmed_distinct";
export type PaymentMode =
  "NEFT" | "RTGS" | "IMPS" | "UPI" | "Cheque" | "Bank_Transfer" | "Other";
export type PaymentRecordStatus = "Confirmed" | "Reversed" | "Pending";
export type AuditEventActor = "user" | "system" | "ai_extraction" | "cron";
export type EvidenceType =
  | "invoice_document"
  | "purchase_order"
  | "delivery_proof"
  | "defect_notice"
  | "payment_receipt"
  | "udyam_certificate"
  | "other";
export type DiscrepancyCategory =
  | "po_mismatch"
  | "math_error"
  | "tax_mismatch"
  | "duplicate_invoice"
  | "price_anomaly"
  | "credit_term_conflict"
  | "udyam_compliance"
  | "overpayment_risk";
export type DiscrepancySeverity = "low" | "medium" | "high" | "critical";
export type DiscrepancyStatus = "open" | "acknowledged" | "resolved" | "dismissed";

export interface PoLineItem {
  id: string;
  company_id: string;
  po_id: string;
  line_number: number;
  description: string;
  sku: string | null;
  quantity: number;
  unit: string | null;
  unit_price: number;
  tax_rate: number;
  line_total: number;
  created_at: string;
}

export interface PurchaseOrder {
  id: string;
  company_id: string;
  vendor_id: string;
  po_number: string;
  po_date: string;
  expected_delivery_date: string | null;
  agreed_credit_days: number | null;
  has_written_agreement: boolean;
  currency: string;
  subtotal: number;
  tax_amount: number;
  total_amount: number;
  status: PurchaseOrderStatus;
  notes: string | null;
  created_at: string;
  vendor?: Vendor;
  line_items?: PoLineItem[];
}

export interface InvoiceLineItem {
  id: string;
  company_id: string;
  invoice_id: string;
  line_number: number;
  description: string;
  sku: string | null;
  quantity: number;
  unit: string | null;
  unit_price: number;
  discount_amount: number;
  tax_rate: number;
  line_total: number;
  created_at: string;
}

export interface InvoicePayment {
  id: string;
  company_id: string;
  invoice_id: string;
  payment_date: string;
  amount: number;
  payment_mode: PaymentMode;
  reference_number: string | null;
  status: PaymentRecordStatus;
  reversed_on?: string | null;
  notes: string | null;
  created_at: string;
}

export interface InvoiceAuditEvent {
  id: string;
  company_id: string;
  invoice_id: string;
  event_type: string;
  actor_type: AuditEventActor;
  summary: string;
  details: Record<string, unknown>;
  created_at: string;
}

export interface InvoiceEvidence {
  id: string;
  company_id: string;
  invoice_id: string;
  evidence_type: EvidenceType;
  file_name: string | null;
  mime_type: string | null;
  file_size_bytes: number | null;
  sha256_hash: string | null;
  notes: string | null;
  created_at: string;
}

export interface InvoiceDiscrepancy {
  id: string;
  company_id: string;
  invoice_id: string;
  category: DiscrepancyCategory;
  severity: DiscrepancySeverity;
  title: string;
  explanation: string;
  expected_value: string | null;
  actual_value: string | null;
  status: DiscrepancyStatus;
  created_at: string;
  resolved_at: string | null;
}

export interface DefectObjection {
  id: string;
  company_id: string;
  invoice_id: string;
  objection_date: string;
  reason: string;
  resolved_date: string | null;
  created_at: string;
}

export interface Invoice {
  id: string;
  company_id: string;
  vendor_id: string;
  invoice_number: string;
  amount: number;
  delivery_date: string;
  written_objection_date: string | null;
  objection_resolution_date: string | null;
  deemed_acceptance_date: string | null;
  acceptance_date: string | null;
  statutory_appointed_day: string | null;
  has_written_agreement: boolean;
  agreed_credit_days: number;
  final_statutory_payment_deadline: string | null;
  interest_commencement_date: string | null;
  rule_applied_note: string | null;
  status: InvoiceStatus;
  paid_date: string | null;
  alert_15d_sent: boolean;
  alert_15d_claimed_at: string | null;
  alert_5d_sent: boolean;
  alert_5d_claimed_at: string | null;
  created_at: string;
  po_id?: string | null;
  po_number?: string | null;
  subtotal?: number | null;
  tax_amount?: number | null;
  cgst_amount?: number | null;
  sgst_amount?: number | null;
  igst_amount?: number | null;
  other_charges?: number | null;
  round_off?: number | null;
  discount_amount?: number | null;
  currency?: string;
  credit_term_basis?: string | null;
  raw_amount_input?: string | null;
  raw_date_input?: string | null;
  raw_credit_term_input?: string | null;
  document_hash?: string | null;
  duplicate_status?: DuplicateStatus;
  duplicate_of_invoice_id?: string | null;
  po_match_status?: PoMatchStatus;
  paid_amount?: number;
  vendor?: Vendor;
  purchase_order?: PurchaseOrder | null;
  defect_objections?: DefectObjection[];
  line_items?: InvoiceLineItem[];
  payments?: InvoicePayment[];
  audit_events?: InvoiceAuditEvent[];
  evidence?: InvoiceEvidence[];
  discrepancies?: InvoiceDiscrepancy[];
}

export interface ExtractedLineItemInput {
  line_number: number;
  description: string;
  sku: string | null;
  quantity: number;
  unit: string | null;
  unit_price: number;
  discount_amount: number;
  tax_rate: number;
  line_total: number;
}

export interface ExtractedInvoiceData {
  vendor_name: string | null;
  udyam_number: string | null;
  udyam_format_valid: boolean;
  udyam_registration_date: string | null;
  vendor_gstin?: string | null;
  enterprise_tier: EnterpriseTier;
  activity_type: ActivityType;
  invoice_number: string | null;
  po_number?: string | null;
  amount: number | null;
  subtotal?: number | null;
  tax_amount?: number | null;
  cgst_amount?: number | null;
  sgst_amount?: number | null;
  igst_amount?: number | null;
  other_charges?: number | null;
  round_off?: number | null;
  discount_amount?: number | null;
  currency?: string | null;
  delivery_date: string | null;
  has_written_agreement: boolean | null;
  agreed_credit_days: number | null;
  credit_term_basis?: string | null;
  line_items?: ExtractedLineItemInput[];
  detected_defect_dispute: boolean;
  defect_objection_date: string | null;
  defect_reason: string | null;
}

export interface ExtractInvoiceResponse {
  data: ExtractedInvoiceData;
  source: "groq" | "rules_fallback";
  confidence: "high" | "medium" | "low";
  warnings: string[];
  demoSimulated?: boolean;
}

export type AllocationCategory =
  | "Pay Now"
  | "Unfunded Risk"
  | "Safe to Defer"
  | "Exempt"
  | "Disputed"
  | "Pending Verification"
  | "Paid"
  | "Duplicate";

export interface InterestBreakdown {
  actualAccruedInterest: number | null;
  projectedInterest: number | null;
  totalEstimatedInterest: number | null;
  nominalAnnualRatePercent: number | null;
  effectiveAnnualizedRatePercent: number | null;
  activeRbiRatePercent: number | null;
  rateStatus: RbiRateStatus;
  rateEffectiveFrom: string | null;
  rateSourceUrl: string | null;
  isOverride: boolean;
  daysOverdue: number;
}

export interface InvoiceAllocation {
  invoiceId: string;
  category: AllocationCategory;
  reason: string;
  estimatedTaxImpact: number;
  interest: InterestBreakdown;
  funded: boolean;
}

export interface VerifiedInvoiceSubmission {
  vendorName: string;
  udyamNumber: string | null;
  udyamRegistrationDate: string | null;
  vendorGstin?: string | null;
  enterpriseTier: EnterpriseTier;
  activityType: ActivityType;
  udyamVerified: boolean;
  invoiceNumber: string;
  poId?: string | null;
  poNumber?: string | null;
  amount: number;
  subtotal?: number | null;
  taxAmount?: number | null;
  cgstAmount?: number | null;
  sgstAmount?: number | null;
  igstAmount?: number | null;
  otherCharges?: number | null;
  roundOff?: number | null;
  discountAmount?: number | null;
  currency?: string;
  deliveryDate: string;
  hasWrittenAgreement: boolean;
  agreedCreditDays: number;
  creditTermBasis?: string | null;
  documentHash?: string | null;
  duplicateStatus?: DuplicateStatus;
  duplicateOfInvoiceId?: string | null;
  duplicateOfInvoiceNumber?: string | null;
  poMatchStatus?: PoMatchStatus;
  lineItems?: ExtractedLineItemInput[];
  fieldEvidence?: import("./fieldEvidence").FieldEvidence[];
  evidenceFile?: {
    fileName: string;
    mimeType: string;
    fileSizeBytes: number;
    sha256Hash: string;
  } | null;
  hasDefectObjection: boolean;
  defectObjectionDate: string | null;
  defectReason: string | null;
}
