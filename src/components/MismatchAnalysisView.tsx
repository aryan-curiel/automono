import { useTranslation } from "react-i18next";
import { ArrowClockwise, ArrowRight, Sparkle } from "@phosphor-icons/react";
import { Badge, type Tone } from "./ui/Badge";
import { formatEUR } from "../lib/format";
import type { MismatchAnalysis } from "../lib/declarationAiContext";

const IMPACT_TONE: Record<string, string> = {
  overpaying: "bg-warn-soft text-warn",
  underpaying: "bg-danger-soft text-danger",
  none: "bg-success-soft text-success",
};

const CONFIDENCE_TONE: Record<string, Tone> = { alta: "success", media: "warning", baja: "danger" };

const sectionTitle = "text-[11px] font-semibold text-ink-soft uppercase tracking-wide mb-2";

/** Lays out the mismatch analyst's structured answer: conclusion, money impact, the causes that
 * add up to the difference (with the concrete items behind each), next steps and confidence. */
export function MismatchAnalysisView({
  analysis,
  onRegenerate,
  regenerating,
}: {
  analysis: MismatchAnalysis;
  onRegenerate?: () => void;
  regenerating?: boolean;
}) {
  const { t } = useTranslation();
  const impact = analysis.impact.toLowerCase();
  const confidence = analysis.confidence.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");

  return (
    <div className="rounded-card border border-border bg-surface">
      <div className="flex items-center justify-between gap-3 px-4 pt-3.5">
        <div className="flex items-center gap-2 text-[13px] font-semibold">
          <Sparkle size={15} weight="fill" className="text-accent" />
          {t("declarations.review.ai.title")}
        </div>
        <Badge tone={CONFIDENCE_TONE[confidence] ?? "neutral"} title={analysis.confidenceReason}>
          {t("declarations.review.ai.confidence", { level: analysis.confidence })}
        </Badge>
      </div>

      <div className="px-4 py-3 flex flex-col gap-4 select-text">
        <p className="m-0 text-[13.5px] leading-relaxed">{analysis.conclusion}</p>

        {IMPACT_TONE[impact] && (
          <div
            className={`flex items-center justify-between gap-3 rounded-control px-3 py-2 text-[13px] font-medium ${IMPACT_TONE[impact]}`}
          >
            <span>{t(`declarations.review.ai.impact.${impact}`)}</span>
            {analysis.impactAmount !== null && impact !== "none" && (
              <span className="font-mono font-semibold">{formatEUR(analysis.impactAmount)}</span>
            )}
          </div>
        )}

        {analysis.causes.length > 0 && (
          <div>
            <div className={sectionTitle}>{t("declarations.review.ai.causes")}</div>
            <ol className="m-0 p-0 list-none flex flex-col">
              {analysis.causes.map((cause, i) => (
                <li
                  key={i}
                  className="grid grid-cols-[20px_1fr_auto] gap-x-2 py-2 border-t border-border first:border-t-0 first:pt-0"
                >
                  <span className="text-[12px] font-semibold text-ink-soft tabular-nums pt-px">
                    {i + 1}
                  </span>
                  <span className="text-[13px] font-medium">{cause.title}</span>
                  <span className="text-[13px] font-mono text-right">
                    {cause.amount !== null ? formatEUR(cause.amount) : "—"}
                  </span>
                  {cause.details.length > 0 && (
                    <ul className="col-start-2 col-span-2 m-0 mt-1 pl-0 list-none flex flex-col gap-0.5">
                      {cause.details.map((d, j) => (
                        <li key={j} className="text-[12px] text-ink-soft leading-snug">
                          {d}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ol>
          </div>
        )}

        {analysis.actions.length > 0 && (
          <div>
            <div className={sectionTitle}>{t("declarations.review.ai.actions")}</div>
            <ul className="m-0 p-0 list-none flex flex-col gap-1.5">
              {analysis.actions.map((a, i) => (
                <li key={i} className="flex items-start gap-2 text-[13px] leading-snug">
                  <ArrowRight size={13} weight="bold" className="text-accent shrink-0 mt-[3px]" />
                  <span>{a}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <div className="flex items-center justify-between gap-3 px-4 py-2.5 border-t border-border">
        <span className="text-[12px] text-ink-soft leading-snug">{analysis.confidenceReason}</span>
        {onRegenerate && (
          <button
            onClick={onRegenerate}
            disabled={regenerating}
            className="flex items-center gap-1 shrink-0 text-[12px] font-medium text-ink-soft hover:text-accent disabled:opacity-50
                       bg-transparent border-none p-0 cursor-pointer transition-colors duration-150
                       rounded-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            <ArrowClockwise size={12} weight="bold" />
            {t("declarations.review.ai.regenerate")}
          </button>
        )}
      </div>
    </div>
  );
}
