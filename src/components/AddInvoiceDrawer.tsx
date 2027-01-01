"use client";

import { locateFields, type FieldEvidence } from "@/lib/fieldEvidence";
import { EvidenceReview } from "./EvidenceReview";
import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  FileUp,
  Loader2,
  Sparkles,
  X,
} from "lucide-react";
import type { ExtractionAccessReason } from "@/lib/authConfig";
import {
  computeDocumentSha256,
  detectDuplicateInvoices,
  type DuplicateMatch,
} from "@/lib/duplicateDetection";
import { formatInr, formatShortDate } from "@/lib/formatters";
import {
  createInitialInvoiceFormState,
  mapExtractedInvoiceToFormState,
  validateInvoiceFormSubmission,
  type WrittenAgreementStatus,
} from "@/lib/invoiceFormValidation";
import { resolveCompanyVendorDeterministic } from "@/lib/invoicePolicy";
import {
  matchInvoiceToPurchaseOrder,
  suggestPurchaseOrderForInvoice,
} from "@/lib/poMatching";
import { isValidUdyamFormat } from "@/lib/ruleParser";
import { getSupabaseClient } from "@/lib/supabaseClient";
import type {
  ActivityType,
  EnterpriseTier,
  ExtractedLineItemInput,
  ExtractInvoiceResponse,
  Invoice,
  PurchaseOrder,
  Vendor,
  VerifiedInvoiceSubmission,
} from "@/lib/types";

// Standalone synthetic extraction fixture (distinct from seeded PO-2027-0101 / APX-2027-0118).
const SAMPLE_PO_TEXT = `PURCHASE ORDER & TAX INVOICE
Supplier: Deccan Precision Gears Pvt Ltd
Category: Micro Enterprise | Activity: Manufacturing
Udyam Registration No: UDYAM-MH-26-0055129
Udyam Reg Date: 2022-05-10
Invoice No: DPG-2027-412
Delivery Date: 2027-02-14
Payment Terms: Net-90 days from receipt (Written PO Agreement)
Total Amount: ₹5,00,000`;

const MAX_UPLOAD_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

interface AddInvoiceDrawerProps {
  isOpen: boolean;
  isSaving: boolean;
  isSandboxActive: boolean;
  canUseExtraction: boolean;
  extractionAccessReason: ExtractionAccessReason;
  sandboxBusy: boolean;
  companyId: string | null;
  vendors?: Vendor[];
  existingInvoices?: Invoice[];
  purchaseOrders?: PurchaseOrder[];
  onLaunchSandbox: () => void;
  onClose: () => void;
  onSaveInvoice: (payload: VerifiedInvoiceSubmission) => Promise<void>;
}

export function AddInvoiceDrawer({
  isOpen,
  isSaving,
  isSandboxActive,
  canUseExtraction,
  extractionAccessReason,
  sandboxBusy,
  companyId,
  vendors = [],
  existingInvoices = [],
  purchaseOrders = [],
  onLaunchSandbox,
  onClose,
  onSaveInvoice,
}: AddInvoiceDrawerProps) {
  const [pasteText, setPasteText] = useState("");
  const [showPasteBox, setShowPasteBox] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [extractNotice, setExtractNotice] = useState<{
    source: string;
    warnings: string[];
    demoSimulated?: boolean;
  } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Clean core form fields + optional Udyam verification (no fabricated defaults)
  const initialForm = createInitialInvoiceFormState();
  const [vendorName, setVendorName] = useState(initialForm.vendorName);
  const [enterpriseTier, setEnterpriseTier] = useState<EnterpriseTier>(
    initialForm.enterpriseTier
  );
  const [activityType, setActivityType] = useState<ActivityType>(
    initialForm.activityType
  );
  const [invoiceNumber, setInvoiceNumber] = useState(initialForm.invoiceNumber);
  const [amount, setAmount] = useState(initialForm.amount);
  const [deliveryDate, setDeliveryDate] = useState(initialForm.deliveryDate);
  const [agreedCreditDays, setAgreedCreditDays] = useState(initialForm.agreedCreditDays);
  const [creditDaysSource, setCreditDaysSource] = useState<
    "default" | "extracted" | "user_entered"
  >(initialForm.creditDaysSource);
  const [writtenAgreementStatus, setWrittenAgreementStatus] =
    useState<WrittenAgreementStatus>(initialForm.writtenAgreementStatus);
  const [udyamNumber, setUdyamNumber] = useState(initialForm.udyamNumber);
  const [udyamRegistrationDate, setUdyamRegistrationDate] = useState<string | null>(
    initialForm.udyamRegistrationDate
  );
  const [udyamVerified, setUdyamVerified] = useState(initialForm.udyamVerified);
  const [hasDefectObjection, setHasDefectObjection] = useState(
    initialForm.hasDefectObjection
  );
  const [defectObjectionDate, setDefectObjectionDate] = useState(
    initialForm.defectObjectionDate
  );
  const [defectReason, setDefectReason] = useState(initialForm.defectReason);
  const [poNumber, setPoNumber] = useState("");
  const [cgstAmount, setCgstAmount] = useState("");
  const [sgstAmount, setSgstAmount] = useState("");
  const [igstAmount, setIgstAmount] = useState("");
  const [otherCharges, setOtherCharges] = useState("");
  const [roundOff, setRoundOff] = useState("");
  const submittingRef = useRef(false);
  const [extractedMeta, setExtractedMeta] = useState<{
    vendorGstin?: string | null;
    subtotal?: number | null;
    taxAmount?: number | null;
    discountAmount?: number | null;
    creditTermBasis?: string | null;
    lineItems?: ExtractedLineItemInput[];
  }>({});
  const [fieldEvidence, setFieldEvidence] = useState<FieldEvidence[]>([]);
  const intakeGeneration = useRef(0);
  const [documentHash, setDocumentHash] = useState<string | null>(null);
  const [evidenceFile, setEvidenceFile] = useState<{
    fileName: string;
    mimeType: string;
    fileSizeBytes: number;
    sha256Hash: string;
  } | null>(null);
  const [duplicateMatches, setDuplicateMatches] = useState<DuplicateMatch[]>([]);

  useEffect(() => {
    intakeGeneration.current++;
    setFieldEvidence([]);
    setPasteText("");
    setExtracting(false);
    if (!isOpen) return;
    const clean = createInitialInvoiceFormState();
    setVendorName(clean.vendorName);
    setEnterpriseTier(clean.enterpriseTier);
    setActivityType(clean.activityType);
    setInvoiceNumber(clean.invoiceNumber);
    setAmount(clean.amount);
    setDeliveryDate(clean.deliveryDate);
    setAgreedCreditDays(clean.agreedCreditDays);
    setCreditDaysSource(clean.creditDaysSource);
    setWrittenAgreementStatus(clean.writtenAgreementStatus);
    setUdyamNumber(clean.udyamNumber);
    setUdyamRegistrationDate(clean.udyamRegistrationDate);
    setUdyamVerified(clean.udyamVerified);
    setHasDefectObjection(clean.hasDefectObjection);
    setDefectObjectionDate(clean.defectObjectionDate);
    setDefectReason(clean.defectReason);
    setPoNumber("");
    setCgstAmount("");
    setSgstAmount("");
    setIgstAmount("");
    setOtherCharges("");
    setRoundOff("");
    setExtractedMeta({});
    setDocumentHash(null);
    setEvidenceFile(null);
    setDuplicateMatches([]);
    setErrorMsg(null);
    setExtractNotice(null);
    submittingRef.current = false;
  }, [isOpen]);

  useEffect(() => {
    if (!canUseExtraction) {
      setExtractNotice(null);
      setShowPasteBox(false);
    }
  }, [canUseExtraction]);

  // Do not compute a misleading statutory deadline from physical deliveryDate alone
  // when acceptance/deemed-acceptance date and confirmed basis are unavailable.
  const getPreviewDeadline = (): { dueDate: string; note: string } | null => null;
  const previewDeadline = getPreviewDeadline();

  if (!isOpen) return null;

  const udyamFormatOk = !udyamNumber.trim() || isValidUdyamFormat(udyamNumber);

  const getExtractionBlockedMessage = (): string => {
    if (extractionAccessReason === "email_unverified") {
      return "Verify your email address before using AI auto-fill.";
    }
    if (
      extractionAccessReason === "unauthorized_workspace" ||
      extractionAccessReason === "anonymous_non_sandbox_blocked" ||
      extractionAccessReason === "unknown_account_type"
    ) {
      return "You do not have permission to run AI auto-fill in this workspace.";
    }
    return "Initialize your editable sandbox to enable AI auto-fill.";
  };

  const runExtraction = async (
    textToParse: string,
    isEmptyScannedPdf = false,
    fileMeta?: {
      fileType: "pdf" | "txt";
      fileSizeBytes: number;
      hash: string;
      name: string;
      pages?: string[];
    },
    generation = ++intakeGeneration.current
  ) => {
    if (!canUseExtraction || !companyId) {
      setErrorMsg(getExtractionBlockedMessage());
      return;
    }

    if (generation !== intakeGeneration.current) return;
    setFieldEvidence([]);
    setDocumentHash(null);
    setEvidenceFile(null);
    setExtractedMeta({});
    setExtracting(true);
    setErrorMsg(null);
    setExtractNotice(null);
    try {
      const supabase = getSupabaseClient();
      const { data: sessionData } = await supabase.auth.getSession();
      const token = sessionData.session?.access_token ?? null;
      if (!token) {
        setErrorMsg(
          isSandboxActive
            ? "Session expired. Reinitialize your sandbox."
            : "Session expired. Please sign in again."
        );
        return;
      }

      const payloadBody: Record<string, unknown> = {
        companyId,
        text: textToParse,
        isScannedPdfWithoutText: isEmptyScannedPdf,
      };
      if (fileMeta) {
        payloadBody.fileType = fileMeta.fileType;
        payloadBody.fileSizeBytes = fileMeta.fileSizeBytes;
      }

      const postExtract = async (accessToken: string) =>
        fetch("/api/extract-invoice", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify(payloadBody),
        });

      let res = await postExtract(token);

      if (res.status === 401) {
        const { data: refreshedData } = await supabase.auth.getSession();
        const retryToken = refreshedData.session?.access_token ?? null;
        if (!retryToken) {
          setErrorMsg(
            isSandboxActive
              ? "Session expired. Reinitialize your sandbox."
              : "Session expired. Please sign in again."
          );
          return;
        }
        res = await postExtract(retryToken);
        if (res.status === 401) {
          setErrorMsg(
            isSandboxActive
              ? "Session expired. Reinitialize your sandbox."
              : "Session expired. Please sign in again."
          );
          return;
        }
      }

      const json = await res.json();
      if (!res.ok) {
        setErrorMsg(json.error ?? "Extraction failed.");
        return;
      }
      const payload = json as ExtractInvoiceResponse;
      const hash = fileMeta?.hash ?? (await computeDocumentSha256(textToParse));
      if (generation !== intakeGeneration.current) return;
      setDocumentHash(hash);
      setEvidenceFile({
        fileName: fileMeta?.name ?? "Pasted text",
        mimeType: fileMeta?.fileType === "pdf" ? "application/pdf" : "text/plain",
        fileSizeBytes:
          fileMeta?.fileSizeBytes ?? new TextEncoder().encode(textToParse).length,
        sha256Hash: hash,
      });
      setFieldEvidence(
        locateFields(
          payload.data,
          fileMeta?.pages ?? [textToParse],
          fileMeta?.fileType === "pdf"
        )
      );
      const mapped = mapExtractedInvoiceToFormState(payload.data);
      setVendorName(mapped.vendorName);
      setEnterpriseTier(mapped.enterpriseTier);
      setActivityType(mapped.activityType);
      setInvoiceNumber(mapped.invoiceNumber);
      setAmount(mapped.amount);
      setDeliveryDate(mapped.deliveryDate);
      setAgreedCreditDays(mapped.agreedCreditDays);
      setCreditDaysSource(mapped.creditDaysSource);
      setWrittenAgreementStatus(mapped.writtenAgreementStatus);
      setUdyamNumber(mapped.udyamNumber);
      setUdyamRegistrationDate(mapped.udyamRegistrationDate);
      setUdyamVerified(mapped.udyamVerified);
      setHasDefectObjection(mapped.hasDefectObjection);
      setDefectObjectionDate(mapped.defectObjectionDate);
      setDefectReason(mapped.defectReason);
      setPoNumber(payload.data.po_number ?? "");
      setCgstAmount(
        payload.data.cgst_amount !== null && payload.data.cgst_amount !== undefined
          ? String(payload.data.cgst_amount)
          : ""
      );
      setSgstAmount(
        payload.data.sgst_amount !== null && payload.data.sgst_amount !== undefined
          ? String(payload.data.sgst_amount)
          : ""
      );
      setIgstAmount(
        payload.data.igst_amount !== null && payload.data.igst_amount !== undefined
          ? String(payload.data.igst_amount)
          : ""
      );
      setOtherCharges(
        payload.data.other_charges !== null && payload.data.other_charges !== undefined
          ? String(payload.data.other_charges)
          : ""
      );
      setRoundOff(
        payload.data.round_off !== null && payload.data.round_off !== undefined
          ? String(payload.data.round_off)
          : ""
      );
      setDuplicateMatches([]);
      setExtractedMeta({
        vendorGstin: payload.data.vendor_gstin ?? null,
        subtotal: payload.data.subtotal ?? null,
        taxAmount: payload.data.tax_amount ?? null,
        discountAmount: payload.data.discount_amount ?? null,
        creditTermBasis: payload.data.credit_term_basis ?? null,
        lineItems: payload.data.line_items,
      });

      setExtractNotice({
        source: payload.source,
        warnings: payload.warnings,
        demoSimulated: payload.demoSimulated === true,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Network error during AI fill.");
    } finally {
      if (generation === intakeGeneration.current) setExtracting(false);
    }
  };

  const reviewValues: Record<string, unknown> = {
    vendor_name: vendorName,
    invoice_number: invoiceNumber,
    amount,
    po_number: poNumber,
    delivery_date: deliveryDate,
    cgst_amount: cgstAmount,
    sgst_amount: sgstAmount,
    igst_amount: igstAmount,
    round_off: roundOff,
    other_charges: otherCharges,
    agreed_credit_days: agreedCreditDays,
  };
  const reviewedEvidence = fieldEvidence.map((field) => ({
    ...field,
    reviewed: String(reviewValues[field.field] ?? field.original ?? ""),
  }));
  const handleFileUpload = async (file: File) => {
    const generation = ++intakeGeneration.current;
    setDocumentHash(null);
    setEvidenceFile(null);
    setFieldEvidence([]);
    setExtractedMeta({});
    setExtractNotice(null);
    setErrorMsg(null);
    if (!canUseExtraction || !companyId) {
      setErrorMsg(getExtractionBlockedMessage());
      return;
    }
    if (file.size > MAX_UPLOAD_SIZE_BYTES) {
      setErrorMsg("File exceeds the 10 MB upload limit.");
      return;
    }
    const lower = file.name.toLowerCase();
    if (lower.endsWith(".txt") || file.type === "text/plain") {
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const hash = await computeDocumentSha256(bytes);
        const rawTxt = new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
        setPasteText(rawTxt);
        await runExtraction(
          rawTxt,
          false,
          {
            fileType: "txt",
            fileSizeBytes: file.size,
            hash,
            name: file.name,
          },
          generation
        );
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : "Failed to read text file.");
      }
      return;
    }
    if (lower.endsWith(".pdf") || file.type === "application/pdf") {
      try {
        setExtracting(true);
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        const header = new TextDecoder("ascii").decode(bytes.slice(0, 5));
        if (header !== "%PDF-") {
          setExtracting(false);
          setErrorMsg("Uploaded PDF header is invalid or corrupted.");
          return;
        }
        const hash = await computeDocumentSha256(bytes);
        const pdfjsLib = await import("pdfjs-dist");
        pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
          "pdfjs-dist/build/pdf.worker.min.mjs",
          import.meta.url
        ).toString();
        const doc = await pdfjsLib.getDocument({ data: buffer }).promise;
        const pages: string[] = [];
        for (let p = 1; p <= doc.numPages; p++) {
          const page = await doc.getPage(p);
          const tc = await page.getTextContent();
          pages.push(tc.items.map((it) => ("str" in it ? it.str : "")).join(" "));
        }
        const fullText = pages.join("\n\f\n");
        setPasteText(fullText);
        await runExtraction(
          fullText,
          !fullText.trim(),
          {
            fileType: "pdf",
            fileSizeBytes: file.size,
            hash,
            name: file.name,
            pages,
          },
          generation
        );
      } catch (err) {
        setExtracting(false);
        setErrorMsg(err instanceof Error ? err.message : "Failed to read PDF.");
      }
      return;
    }
    setErrorMsg("Please upload a .pdf or .txt invoice/purchase order.");
  };

  const parseOptionalAmount = (
    raw: string,
    label: string,
    allowNegative: boolean
  ): { ok: true; value: number | null } | { ok: false; error: string } => {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: null };
    const n = Number(trimmed);
    if (!Number.isFinite(n)) {
      return { ok: false, error: `${label} must be a valid finite number.` };
    }
    if (!allowNegative && n < 0) {
      return { ok: false, error: `${label} cannot be negative.` };
    }
    return { ok: true, value: Math.round(n * 100) / 100 };
  };

  const submitFinalPayload = async (
    payload: VerifiedInvoiceSubmission,
    overrideDuplicate?: DuplicateMatch,
    gstAdjustments?: {
      cgstAmount: number | null;
      sgstAmount: number | null;
      igstAmount: number | null;
      otherCharges: number | null;
      roundOff: number | null;
    }
  ) => {
    // F-05: Resolve actual vendor deterministically within company scope first.
    // Never auto-select a PO using vendor_id="" or vendor name alone; when vendor
    // resolution is unmatched or ambiguous, leave PO unmatched for manual review.
    const vendorResolution = resolveCompanyVendorDeterministic({
      companyId,
      vendorName: payload.vendorName,
      udyamNumber: payload.udyamNumber,
      vendors,
    });

    const resolvedVendor =
      vendorResolution.status === "matched" ? vendorResolution.vendor : null;

    const matchedPo =
      resolvedVendor && companyId
        ? suggestPurchaseOrderForInvoice(
            {
              company_id: companyId,
              vendor_id: resolvedVendor.id,
              vendorName: resolvedVendor.name,
              po_number: poNumber.trim() || null,
              amount: payload.amount,
            },
            purchaseOrders
          )
        : null;

    const poMatch =
      matchedPo && resolvedVendor && companyId
        ? matchInvoiceToPurchaseOrder({
            invoice: {
              company_id: companyId,
              vendor_id: resolvedVendor.id,
              vendorName: resolvedVendor.name,
              po_number: poNumber.trim() || null,
              amount: payload.amount,
              agreed_credit_days: payload.agreedCreditDays,
              has_written_agreement: payload.hasWrittenAgreement,
              currency: "INR",
            },
            purchaseOrder: matchedPo,
            poLineItems: matchedPo.line_items,
          })
        : null;

    await onSaveInvoice({
      ...payload,
      poId: matchedPo?.id ?? null,
      poNumber: poNumber.trim() || matchedPo?.po_number || null,
      poMatchStatus: poMatch?.status ?? "unmatched",
      vendorGstin: extractedMeta.vendorGstin ?? null,
      subtotal: extractedMeta.subtotal ?? null,
      taxAmount: extractedMeta.taxAmount ?? null,
      cgstAmount: gstAdjustments?.cgstAmount ?? null,
      sgstAmount: gstAdjustments?.sgstAmount ?? null,
      igstAmount: gstAdjustments?.igstAmount ?? null,
      otherCharges: gstAdjustments?.otherCharges ?? null,
      roundOff: gstAdjustments?.roundOff ?? null,
      discountAmount: extractedMeta.discountAmount ?? null,
      creditTermBasis: extractedMeta.creditTermBasis ?? "unknown",
      lineItems: extractedMeta.lineItems,
      documentHash,
      evidenceFile,
      fieldEvidence: reviewedEvidence,
      duplicateStatus: overrideDuplicate ? "suspected" : "none",
      duplicateOfInvoiceId: overrideDuplicate?.existingInvoice.id ?? null,
      duplicateOfInvoiceNumber: overrideDuplicate?.existingInvoice.invoice_number ?? null,
    });
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (extracting || submittingRef.current || isSaving) return;
    setErrorMsg(null);

    const cgstCheck = parseOptionalAmount(cgstAmount, "CGST", false);
    if (!cgstCheck.ok) {
      setErrorMsg(cgstCheck.error);
      return;
    }
    const sgstCheck = parseOptionalAmount(sgstAmount, "SGST", false);
    if (!sgstCheck.ok) {
      setErrorMsg(sgstCheck.error);
      return;
    }
    const igstCheck = parseOptionalAmount(igstAmount, "IGST", false);
    if (!igstCheck.ok) {
      setErrorMsg(igstCheck.error);
      return;
    }
    const otherCheck = parseOptionalAmount(otherCharges, "Other Charges", false);
    if (!otherCheck.ok) {
      setErrorMsg(otherCheck.error);
      return;
    }
    const roundOffCheck = parseOptionalAmount(roundOff, "Round-Off", true);
    if (!roundOffCheck.ok) {
      setErrorMsg(roundOffCheck.error);
      return;
    }

    const validation = validateInvoiceFormSubmission({
      vendorName,
      udyamNumber: udyamNumber.trim() ? udyamNumber.trim().toUpperCase() : null,
      udyamRegistrationDate,
      enterpriseTier,
      activityType,
      udyamVerified: Boolean(
        udyamNumber.trim() && isValidUdyamFormat(udyamNumber) && udyamVerified
      ),
      invoiceNumber,
      amount,
      cgstAmount,
      sgstAmount,
      igstAmount,
      otherCharges,
      roundOff,
      deliveryDate,
      agreedCreditDays,
      writtenAgreementStatus,
      hasDefectObjection,
      defectObjectionDate,
      defectReason,
    });

    if (!validation.ok) {
      setErrorMsg(validation.error);
      return;
    }

    if (existingInvoices.length > 0 && duplicateMatches.length === 0) {
      const detected = detectDuplicateInvoices({
        candidate: {
          vendorName: validation.payload.vendorName,
          invoiceNumber: validation.payload.invoiceNumber,
          amount: validation.payload.amount,
          deliveryDate: validation.payload.deliveryDate,
          documentHash,
        },
        existingInvoices,
      });
      if (detected.length > 0) {
        setDuplicateMatches(detected);
        return;
      }
    }

    submittingRef.current = true;
    try {
      await submitFinalPayload(validation.payload, duplicateMatches[0], {
        cgstAmount: cgstCheck.value,
        sgstAmount: sgstCheck.value,
        igstAmount: igstCheck.value,
        otherCharges: otherCheck.value,
        roundOff: roundOffCheck.value,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not save invoice.");
    } finally {
      submittingRef.current = false;
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Add MSME Invoice"
      className="fixed inset-0 z-50 flex justify-end bg-[#040714]/75 backdrop-blur-sm"
    >
      <div className="arthnex-dark-drawer flex h-full w-full max-w-lg flex-col bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[#E8EEF5] px-4 py-3.5 sm:px-6 sm:py-4">
          <div>
            <h3 className="text-lg font-bold text-[#111827]">Add MSME Invoice</h3>
            <p className="text-xs text-[#6B7280]">
              Auto-fill with AI or enter details manually — statutory deadlines are
              computed by the ledger upon save.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Add Invoice drawer"
            className="cursor-pointer rounded-xl p-1.5 text-[#6B7280] hover:bg-[#F5F7FB] hover:text-[#111827]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
          {/* Highlighted Quick Auto-Fill Box */}
          <div className="rounded-2xl border border-[#DCE8FF] bg-[#EAF2FF]/70 p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-[#1864F2]" />
                <span className="text-xs font-bold text-[#111827]">
                  Quick Auto-Fill with AI
                </span>
              </div>
              {extracting && (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#1864F2]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Extracting...
                </span>
              )}
            </div>

            {!canUseExtraction && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#DCE8FF] bg-white/90 px-3 py-2 text-[11px] text-[#4B5563]">
                <span>{getExtractionBlockedMessage()}</span>
                {(extractionAccessReason === "public_demo_readonly" ||
                  extractionAccessReason === "no_workspace" ||
                  extractionAccessReason === "unauthenticated") && (
                  <button
                    type="button"
                    disabled={sandboxBusy}
                    onClick={onLaunchSandbox}
                    className="cursor-pointer rounded-lg bg-[#162038] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#162038]/90 disabled:opacity-60"
                  >
                    {sandboxBusy ? "Activating..." : "Launch Editable Sandbox"}
                  </button>
                )}
              </div>
            )}

            <div className="mt-3 flex flex-wrap gap-2">
              {isSandboxActive && (
                <button
                  type="button"
                  disabled={extracting || !canUseExtraction}
                  onClick={() => {
                    setPasteText(SAMPLE_PO_TEXT);
                    void runExtraction(SAMPLE_PO_TEXT, false);
                  }}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-white px-3 py-2 text-xs font-semibold text-[#1864F2] shadow-xs ring-1 ring-[#DCE8FF] transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  Try Sample Purchase Order (Synthetic Demo)
                </button>
              )}

              <label
                className={`inline-flex items-center gap-1.5 rounded-xl bg-[#1864F2] px-3 py-2 text-xs font-semibold text-white shadow-xs transition ${
                  canUseExtraction
                    ? "cursor-pointer hover:bg-[#1557D0]"
                    : "cursor-not-allowed opacity-60"
                }`}
              >
                <FileUp className="h-3.5 w-3.5" />
                Upload PDF / TXT
                <input
                  type="file"
                  disabled={!canUseExtraction || extracting}
                  accept=".pdf,.txt,application/pdf,text/plain"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleFileUpload(f);
                  }}
                />
              </label>

              <button
                type="button"
                disabled={!canUseExtraction}
                onClick={() => setShowPasteBox((v) => !v)}
                className="cursor-pointer rounded-xl px-2.5 py-2 text-xs font-medium text-[#4B5563] hover:bg-white/60 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {showPasteBox ? "Hide Paste Box" : "Paste Text"}
              </button>
            </div>

            {showPasteBox && (
              <div className="mt-3 space-y-2">
                <textarea
                  rows={3}
                  value={pasteText}
                  onChange={(e) => {
                    intakeGeneration.current++;
                    setPasteText(e.target.value);
                    setDocumentHash(null);
                    setEvidenceFile(null);
                    setFieldEvidence([]);
                    setExtractNotice(null);
                    setExtractedMeta({});
                    setExtracting(false);
                  }}
                  placeholder="Paste PO, invoice, or supplier email text..."
                  className="w-full rounded-xl border border-[#DCE8FF] bg-white p-2.5 text-xs text-[#111827] focus:border-[#1864F2] focus:outline-none"
                />
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={extracting || !pasteText.trim() || !canUseExtraction}
                    onClick={() => void runExtraction(pasteText, false)}
                    className="cursor-pointer rounded-lg bg-[#162038] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#162038]/90 disabled:opacity-50"
                  >
                    Fill Form from Text
                  </button>
                </div>
              </div>
            )}

            {reviewedEvidence.length > 0 && <EvidenceReview fields={reviewedEvidence} />}
            {extractNotice && (
              <div className="mt-2.5 space-y-2 rounded-xl bg-white/80 px-3 py-2 text-[11px] text-[#4B5563]">
                <div className="flex flex-wrap items-center gap-2">
                  <span>
                    Auto-filled via{" "}
                    <span className="font-mono font-semibold text-[#1864F2]">
                      {extractNotice.source}
                    </span>
                    . Review the 6 fields below before saving.
                  </span>
                  {extractNotice.demoSimulated && (
                    <span className="inline-flex items-center rounded-full border border-amber-400/50 bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                      Demo Simulation
                    </span>
                  )}
                </div>
                {extractNotice.warnings.length > 0 && (
                  <div
                    role="status"
                    aria-live="polite"
                    aria-label="Extraction warnings"
                    className="rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-2 text-amber-950"
                  >
                    <div className="flex items-center gap-1.5 font-semibold text-amber-900">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-700" />
                      <span>
                        Extraction warnings ({extractNotice.warnings.length}) — review
                        before saving
                      </span>
                    </div>
                    <ul className="mt-1 list-disc space-y-0.5 pl-5 text-[11px] leading-snug text-amber-900">
                      {extractNotice.warnings.map((warning, idx) => (
                        <li key={`${idx}-${warning}`}>{warning}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>

          {errorMsg && (
            <div className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Clean 6-Field Form */}
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label className="block text-xs font-semibold text-[#111827]">
                  1. Vendor Name *
                </label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Supplier / Vendor Legal Name"
                  value={vendorName}
                  onChange={(e) => {
                    setVendorName(e.target.value);
                    setDuplicateMatches([]);
                  }}
                  className="mt-1.5 w-full rounded-xl border border-[#E8EEF5] px-3.5 py-2 text-sm text-[#111827] focus:border-[#1864F2] focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#111827]">
                  2. Enterprise Tier
                </label>
                <select
                  value={enterpriseTier}
                  onChange={(e) => setEnterpriseTier(e.target.value as EnterpriseTier)}
                  className="mt-1.5 w-full rounded-xl border border-[#E8EEF5] bg-white px-3 py-2 text-sm text-[#111827] focus:border-[#1864F2] focus:outline-none"
                >
                  <option value="Micro">Micro (Covered)</option>
                  <option value="Small">Small (Covered)</option>
                  <option value="Medium">Medium (Exempt)</option>
                  <option value="Unregistered">Unregistered (Exempt)</option>
                  <option value="Unknown">Unknown (Review)</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#111827]">
                  3. Activity Type
                </label>
                <select
                  value={activityType}
                  onChange={(e) => setActivityType(e.target.value as ActivityType)}
                  className="mt-1.5 w-full rounded-xl border border-[#E8EEF5] bg-white px-3 py-2 text-sm text-[#111827] focus:border-[#1864F2] focus:outline-none"
                >
                  <option value="Manufacturing">Manufacturing</option>
                  <option value="Service">Service</option>
                  <option value="Trader">Trader (Exempt)</option>
                  <option value="Mixed_Unverified">Mixed / Unverified (Review)</option>
                  <option value="Unknown">Unknown (Review)</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#111827]">
                  4. Invoice Amount (₹) *
                </label>
                <input
                  type="number"
                  required
                  step="0.01"
                  placeholder="500000"
                  value={amount}
                  onChange={(e) => {
                    setAmount(e.target.value);
                    setDuplicateMatches([]);
                  }}
                  className="tabular-nums mt-1.5 w-full rounded-xl border border-[#E8EEF5] px-3.5 py-2 font-mono text-sm text-[#111827] focus:border-[#1864F2] focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#111827]">
                  5. Delivery Date *
                </label>
                <input
                  type="date"
                  required
                  value={deliveryDate}
                  onChange={(e) => {
                    setDeliveryDate(e.target.value);
                    setDuplicateMatches([]);
                  }}
                  className="mt-1.5 w-full rounded-xl border border-[#E8EEF5] px-3.5 py-2 font-mono text-sm text-[#111827] focus:border-[#1864F2] focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#111827]">
                  6. Written Credit Days
                </label>
                <input
                  type="number"
                  min={0}
                  max={365}
                  value={agreedCreditDays}
                  onChange={(e) => {
                    setAgreedCreditDays(e.target.value);
                    setCreditDaysSource("user_entered");
                  }}
                  className="tabular-nums mt-1.5 w-full rounded-xl border border-[#E8EEF5] px-3.5 py-2 font-mono text-sm text-[#111827] focus:border-[#1864F2] focus:outline-none"
                />
                <p className="mt-1 text-[11px] text-[#6B7280]">
                  {creditDaysSource === "extracted"
                    ? "Extracted from document. Review before saving."
                    : creditDaysSource === "user_entered"
                      ? "User-entered (not verified from source document). Required integer (0–365)."
                      : "Enter 0 for explicit 0-day terms (0–365)."}
                </p>
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#111827]">
                  Invoice # *
                </label>
                <input
                  type="text"
                  required
                  placeholder="DPG-2027-412"
                  value={invoiceNumber}
                  onChange={(e) => {
                    setInvoiceNumber(e.target.value);
                    setDuplicateMatches([]);
                  }}
                  className="mt-1.5 w-full rounded-xl border border-[#E8EEF5] px-3.5 py-2 font-mono text-sm text-[#111827] focus:border-[#1864F2] focus:outline-none"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="block text-xs font-semibold text-[#111827]">
                  Written Agreement / PO Status *
                </label>
                <select
                  value={writtenAgreementStatus}
                  onChange={(e) =>
                    setWrittenAgreementStatus(e.target.value as WrittenAgreementStatus)
                  }
                  className="mt-1.5 w-full rounded-xl border border-[#E8EEF5] bg-white px-3 py-2 text-sm text-[#111827] focus:border-[#1864F2] focus:outline-none"
                >
                  <option value="unspecified">Not specified (confirm Yes or No)</option>
                  <option value="yes">Yes — Written PO / Agreement</option>
                  <option value="no">No — Verbal / Unwritten Order</option>
                </select>
              </div>
            </div>

            {/* Defect Objection Preservation */}
            <div className="rounded-xl border border-[#E8EEF5] bg-[#F5F7FB] p-3.5 space-y-2.5">
              <label className="flex cursor-pointer items-center gap-2 text-xs font-semibold text-[#111827]">
                <input
                  type="checkbox"
                  checked={hasDefectObjection}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setHasDefectObjection(checked);
                    if (!checked) {
                      setDefectObjectionDate("");
                      setDefectReason("");
                    }
                  }}
                  className="accent-[#1864F2]"
                />
                Written defect objection raised within 15 days of delivery (Sec. 2(b))
              </label>

              {hasDefectObjection && (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="block text-[11px] font-semibold text-[#111827]">
                      Objection Date *
                    </label>
                    <input
                      type="date"
                      required
                      value={defectObjectionDate}
                      onChange={(e) => setDefectObjectionDate(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-[#E8EEF5] bg-white px-3 py-1.5 font-mono text-xs text-[#111827]"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] font-semibold text-[#111827]">
                      Defect Reason *
                    </label>
                    <input
                      type="text"
                      required
                      placeholder="Describe defect / non-conformance..."
                      value={defectReason}
                      onChange={(e) => setDefectReason(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-[#E8EEF5] bg-white px-3 py-1.5 text-xs text-[#111827]"
                    />
                  </div>
                </div>
              )}
            </div>

            {/* Optional GST & Charge Breakdown (C-2) */}
            <div className="rounded-xl border border-[#E8EEF5] bg-[#F5F7FB] p-3.5 space-y-2.5">
              <div className="text-xs font-semibold text-[#111827]">
                GST &amp; Charge Breakdown (Optional — for exact math audit)
              </div>
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
                <div>
                  <label className="block text-[10px] font-medium text-[#4B5563]">
                    CGST (₹)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={cgstAmount}
                    onChange={(e) => setCgstAmount(e.target.value)}
                    placeholder="—"
                    className="mt-1 w-full rounded-lg border border-[#E8EEF5] bg-white px-2 py-1 font-mono text-xs text-[#111827]"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-medium text-[#4B5563]">
                    SGST (₹)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={sgstAmount}
                    onChange={(e) => setSgstAmount(e.target.value)}
                    placeholder="—"
                    className="mt-1 w-full rounded-lg border border-[#E8EEF5] bg-white px-2 py-1 font-mono text-xs text-[#111827]"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-medium text-[#4B5563]">
                    IGST (₹)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={igstAmount}
                    onChange={(e) => setIgstAmount(e.target.value)}
                    placeholder="—"
                    className="mt-1 w-full rounded-lg border border-[#E8EEF5] bg-white px-2 py-1 font-mono text-xs text-[#111827]"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-medium text-[#4B5563]">
                    Other (₹)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={otherCharges}
                    onChange={(e) => setOtherCharges(e.target.value)}
                    placeholder="—"
                    className="mt-1 w-full rounded-lg border border-[#E8EEF5] bg-white px-2 py-1 font-mono text-xs text-[#111827]"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-medium text-[#4B5563]">
                    Round-Off (₹)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    value={roundOff}
                    onChange={(e) => setRoundOff(e.target.value)}
                    placeholder="—"
                    className="mt-1 w-full rounded-lg border border-[#E8EEF5] bg-white px-2 py-1 font-mono text-xs text-[#111827]"
                  />
                </div>
              </div>
            </div>

            {/* Udyam Confirmation Row */}
            <div className="rounded-xl border border-[#E8EEF5] bg-[#F5F7FB] p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-semibold text-[#111827]">
                  Udyam Number (optional for verification)
                </label>
                {udyamNumber && (
                  <span
                    className={`text-[11px] font-semibold ${
                      udyamFormatOk ? "text-emerald-600" : "text-red-600"
                    }`}
                  >
                    {udyamFormatOk ? "Format OK" : "Invalid format"}
                  </span>
                )}
              </div>
              <input
                type="text"
                placeholder="UDYAM-MH-26-0055129"
                value={udyamNumber}
                onChange={(e) => {
                  setUdyamNumber(e.target.value.toUpperCase());
                  setUdyamVerified(false);
                }}
                className="w-full rounded-lg border border-[#E8EEF5] bg-white px-3 py-1.5 font-mono text-xs text-[#111827]"
              />
              {udyamNumber.trim() && isValidUdyamFormat(udyamNumber) && (
                <label className="flex cursor-pointer items-center gap-2 text-xs text-[#4B5563]">
                  <input
                    type="checkbox"
                    checked={udyamVerified}
                    onChange={(e) => setUdyamVerified(e.target.checked)}
                    className="accent-[#1864F2]"
                  />
                  Confirm supplier Udyam certificate checked manually on official portal
                </label>
              )}
              <div>
                <label className="block text-[11px] font-medium text-[#4B5563]">
                  Linked Purchase Order # (optional)
                </label>
                <input
                  type="text"
                  placeholder="e.g. PO-2027-0101"
                  value={poNumber}
                  onChange={(e) => setPoNumber(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#E8EEF5] bg-white px-3 py-1.5 font-mono text-xs text-[#111827]"
                />
              </div>
            </div>

            {duplicateMatches.length > 0 && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-950">
                <div className="flex items-center gap-2 font-bold">
                  <AlertTriangle className="h-4 w-4 text-amber-700" />
                  Suspected Duplicate Invoice Detected ({duplicateMatches.length})
                </div>
                <div className="mt-2 space-y-1.5">
                  {duplicateMatches.slice(0, 2).map((m) => (
                    <div
                      key={m.existingInvoice.id}
                      className="rounded-lg border border-amber-200 bg-white px-3 py-2 text-[11px]"
                    >
                      <div className="font-semibold">
                        Existing: {m.existingInvoice.invoice_number} (
                        {formatInr(Number(m.existingInvoice.amount))}, delivered{" "}
                        {m.existingInvoice.delivery_date}) —{" "}
                        {Math.round(m.confidence * 100)}% match
                      </div>
                      <div className="text-[#6B7280]">{m.reasons.join(" ")}</div>
                    </div>
                  ))}
                </div>
                <p className="mt-2 text-[11px]">
                  Click <strong>Save &amp; Flag Duplicate</strong> to record for
                  side-by-side audit, or Cancel to avoid duplicate booking.
                </p>
              </div>
            )}

            {/* Live Legal Due Date Preview */}
            {previewDeadline && (
              <div className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50/70 px-4 py-3">
                <div className="flex items-center gap-2.5">
                  <CalendarClock className="h-4 w-4 text-emerald-700" />
                  <div>
                    <div className="text-xs font-semibold text-emerald-950">
                      Preview Legal Due Date:{" "}
                      <span className="font-mono">
                        {formatShortDate(previewDeadline.dueDate)}
                      </span>
                    </div>
                    <div className="text-[11px] text-emerald-800">
                      {previewDeadline.note}
                    </div>
                  </div>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="cursor-pointer rounded-xl border border-[#E8EEF5] bg-white px-4 py-2 text-xs font-semibold text-[#4B5563] hover:bg-[#F5F7FB]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSaving}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-[#1864F2] px-5 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-[#1557D0] disabled:opacity-50"
              >
                <CheckCircle2 className="h-4 w-4" />
                {isSaving
                  ? "Saving..."
                  : duplicateMatches.length > 0
                    ? "Save & Flag Duplicate"
                    : "Save Invoice"}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
