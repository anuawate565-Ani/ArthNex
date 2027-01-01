import type { FieldEvidence } from "@/lib/fieldEvidence";

export function EvidenceReview({ fields }: { fields: FieldEvidence[] }) {
  return (
    <details className="my-3 rounded-lg border border-slate-500 p-3 text-sm">
      <summary>Review source evidence ({fields.length} fields)</summary>
      <p className="my-2 text-xs text-slate-300">
        Only source excerpts and the SHA-256 document fingerprint are retained. A hash
        does not prove the original file is stored; upload/store originals separately if
        required for statutory audits.
      </p>
      <dl>
        {fields.map((f) => {
          const isEdited = f.reviewed !== (f.original ?? "");
          const badge =
            f.confidence === "exact"
              ? "Exact match"
              : f.confidence === "normalized"
                ? "Normalized match"
                : "Location unavailable";
          return (
            <div key={f.field} className="border-t border-slate-500 py-2">
              <dt className="flex flex-wrap items-center gap-2 font-semibold">
                <span>{f.field.replaceAll("_", " ")}</span>
                <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-medium text-slate-200">
                  {badge}
                </span>
                {isEdited && (
                  <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-200">
                    Reviewed override
                  </span>
                )}
              </dt>
              <dd>
                {f.original ?? "Unavailable"}
                {isEdited && <> → {f.reviewed}</>}
              </dd>
              <dd className="text-xs text-slate-300">
                {f.excerpt ? (
                  <>
                    {f.page && <>Page {f.page}, </>}offset {f.offset} · <q>{f.excerpt}</q>
                  </>
                ) : (
                  "Source location unavailable"
                )}
              </dd>
            </div>
          );
        })}
      </dl>
    </details>
  );
}
