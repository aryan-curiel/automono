import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  CheckCircle,
  Circle,
  CircleNotch,
  Info,
  Question,
  Sparkle,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { Sheet } from "./ui/Sheet";
import { Button } from "./ui/Button";
import { Badge } from "./ui/Badge";
import type { Tone } from "./ui/Badge";
import {
  attachDeclarationFile,
  detectModelo,
  extractModeloFields,
  saveModeloReview,
  type Modelo,
} from "../db/declarations";
import { AiNotConfiguredError, analyzeModeloMismatch } from "../db/declarationAi";
import { MismatchAnalysisView } from "./MismatchAnalysisView";
import type { MismatchAnalysis, ModeloReview } from "../lib/declarationAiContext";
import { activeApiKey, activeModel, getLlmSettings } from "../db/llmSettings";
import { buildModeloReport, type Modelo130Ytd, type ModeloReportRow } from "../lib/modeloReport";
import type { DeclarationSnapshot } from "../lib/quarterlyDeclaration";
import { formatEUR } from "../lib/format";

type Step = "detect" | "extract" | "done";
// Only "detect" and "extract" are independently async and worth a spinner — "period" (checked as
// part of detection) and "compare" (a synchronous step run once extraction resolves) never get
// their own pending state, so showing them as separate steps implied false granularity.
const STEP_KEYS = ["detect", "extract"] as const;

interface TabState {
  path: string;
  fileName: string;
  step: Step;
  error: string | null;
  modelo: Modelo | null;
  report: ModeloReportRow[] | null;
  /** The file's figures came from the weak regex scan, not the LLM — shown as a caveat. */
  usedFallback: boolean;
  approving: boolean;
  /** AI explanation of the mismatch, saved with the review when the file is approved. */
  analysis: MismatchAnalysis | null;
  analyzing: boolean;
  analysisError: string | null;
}

function fileNameOf(path: string): string {
  return path.split(/[/\\]/).pop() ?? path;
}

function stepIndexOf(step: Step): number {
  return step === "detect" ? 0 : step === "extract" ? 1 : 2;
}

function formatPeriodValue(v: number | null): string {
  if (v === null) return "—";
  return `Q${v % 10} ${Math.floor(v / 10)}`;
}

function hasMismatch(report: ModeloReportRow[]): boolean {
  return report.some((r) => r.status === "mismatch");
}

const SUMMARY_TONE = {
  ok: "bg-success-soft text-success",
  mismatch: "bg-warn-soft text-warn",
} as const;

/** One-line verdict above the comparison, with the AI action on the right when it applies. */
function ReportSummary({ report, action }: { report: ModeloReportRow[]; action: ReactNode }) {
  const { t } = useTranslation();
  const mismatches = report.filter((r) => r.status === "mismatch").length;
  const missing = report.filter((r) => r.status === "missing").length;
  const tone = mismatches > 0 || missing > 0 ? "mismatch" : "ok";
  const Icon = tone === "ok" ? CheckCircle : WarningCircle;
  return (
    <div
      className={`flex items-center justify-between gap-3 rounded-card pl-3.5 pr-2 py-2 min-h-11 ${SUMMARY_TONE[tone]}`}
    >
      <div className="flex items-center gap-2 text-[13px] font-semibold">
        <Icon size={16} weight="fill" className="shrink-0" />
        <span>
          {tone === "ok"
            ? t("declarations.review.summary.allMatch")
            : [
                mismatches > 0 &&
                  t("declarations.review.summary.mismatches", { count: mismatches }),
                missing > 0 && t("declarations.review.summary.missing", { count: missing }),
              ]
                .filter(Boolean)
                .join(" · ")}
        </span>
      </div>
      {action}
    </div>
  );
}

const STATUS_ICON: Record<ModeloReportRow["status"], ReactNode> = {
  match: <CheckCircle size={14} weight="fill" className="text-success" />,
  mismatch: <WarningCircle size={14} weight="fill" className="text-warn" />,
  missing: <Question size={14} weight="fill" className="text-ink-soft" />,
  info: <Info size={14} weight="fill" className="text-info" />,
};

/** Calculated vs. file, one row per box, with the signed difference — the status reads from
 * the leading icon and the difference column rather than a pill per row. */
function ComparisonTable({ report }: { report: ModeloReportRow[] }) {
  const { t } = useTranslation();
  const cell = (row: ModeloReportRow, v: number | null) =>
    v === null ? "—" : row.key === "period" ? formatPeriodValue(v) : formatEUR(v);
  return (
    <table className="w-full text-[13px] border-collapse">
      <thead>
        <tr className="text-[11px] uppercase tracking-wide text-ink-soft">
          <th className="font-semibold text-left pb-2 pl-7">
            {t("declarations.review.columnConcept")}
          </th>
          <th className="font-semibold text-right pb-2">
            {t("declarations.review.columnCalculated")}
          </th>
          <th className="font-semibold text-right pb-2">{t("declarations.review.columnFile")}</th>
          <th className="font-semibold text-right pb-2 pr-1">
            {t("declarations.review.columnDifference")}
          </th>
        </tr>
      </thead>
      <tbody>
        {report.map((row) => {
          const diff =
            row.key !== "period" && row.expected !== null && row.extracted !== null
              ? row.extracted - row.expected
              : null;
          const off = row.status === "mismatch";
          return (
            <tr
              key={row.key}
              className={`border-t border-border ${off ? "bg-warn-soft/40" : ""}`}
              title={t(`declarations.review.status.${row.status}`)}
            >
              <td className="py-2 pl-1.5">
                <span className="flex items-center gap-2">
                  <span className="w-4 flex justify-center shrink-0">
                    {STATUS_ICON[row.status]}
                  </span>
                  {row.label}
                </span>
              </td>
              <td className="py-2 text-right font-mono tabular-nums">{cell(row, row.expected)}</td>
              <td className="py-2 text-right font-mono tabular-nums">{cell(row, row.extracted)}</td>
              <td
                className={`py-2 pr-1 text-right font-mono tabular-nums ${off ? "text-danger font-semibold" : "text-ink-soft"}`}
              >
                {off && diff !== null
                  ? `${diff > 0 ? "+" : ""}${formatEUR(diff)}`
                  : off
                    ? t("declarations.review.status.mismatch")
                    : "—"}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** Placeholder while the analyst works — the call can take a while with several PDFs. */
function AnalysisPending() {
  const { t } = useTranslation();
  return (
    <div className="rounded-card border border-border bg-surface px-4 py-3.5" aria-busy="true">
      <div className="flex items-center gap-2 text-[13px] font-semibold mb-1">
        <Sparkle size={15} weight="fill" className="text-accent" />
        {t("declarations.review.ai.title")}
      </div>
      <p className="m-0 mb-3 text-[12px] text-ink-soft">{t("declarations.review.ai.sending")}</p>
      <div className="flex flex-col gap-2 animate-pulse">
        <div className="h-2.5 rounded-pill bg-surface-alt w-11/12" />
        <div className="h-2.5 rounded-pill bg-surface-alt w-4/5" />
        <div className="h-2.5 rounded-pill bg-surface-alt w-2/3" />
      </div>
    </div>
  );
}

interface ModeloReviewModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  files: string[];
  declarationId: number;
  year: number;
  quarter: number;
  snapshot: DeclarationSnapshot;
  /** Cumulative YTD Modelo 130 figures for the focused declaration — used for the 130 comparison
   * rows instead of the isolated-quarter estimate. */
  modelo130Ytd?: Modelo130Ytd;
  onAttached: () => void;
}

/** Reviews one or more dropped/picked modelo PDFs before they replace whatever's currently
 * attached: detects which modelo (303/130/111) each is, checks its declared quarter/year, pulls
 * its headline figures, and compares them against AutoMono's own calculated totals. Only a file
 * that can't be recognized as any of the three modelos is a hard block — every other discrepancy
 * (wrong period, a mismatched figure) is shown but still overridable via Approve. */
export function ModeloReviewModal({
  open,
  onOpenChange,
  files,
  declarationId,
  year,
  quarter,
  snapshot,
  modelo130Ytd,
  onAttached,
}: ModeloReviewModalProps) {
  const { t } = useTranslation();
  const [tabs, setTabs] = useState<TabState[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  // Tracks which `files` batch `tabs` was last built from, so a new batch (either a fresh open
  // or another drop while the modal is already open) resets tabs during render rather than in an
  // effect — see https://react.dev/learn/you-might-not-need-an-effect#adjusting-state.
  const [processedFiles, setProcessedFiles] = useState<string[] | null>(null);
  const [aiReady, setAiReady] = useState(false);

  if (open && files.length > 0 && files !== processedFiles) {
    setProcessedFiles(files);
    setTabs(
      files.map((path) => ({
        path,
        fileName: fileNameOf(path),
        step: "detect",
        error: null,
        modelo: null,
        report: null,
        usedFallback: false,
        approving: false,
        analysis: null,
        analyzing: false,
        analysisError: null,
      })),
    );
    setActiveIndex(0);
  }

  useEffect(() => {
    if (!open || files.length === 0) return;
    let cancelled = false;
    void (async () => {
      const llmSettings = await getLlmSettings().catch(() => null);
      const apiKey = llmSettings ? await activeApiKey(llmSettings) : null;
      if (!cancelled) setAiReady(!!apiKey?.trim());

      // Processed one at a time rather than in parallel — keeps LLM calls (when configured) from
      // firing in a burst, and per-tab progress is meaningful to show either way.
      for (let i = 0; i < files.length; i++) {
        if (cancelled) return;
        const path = files[i];
        try {
          const detection = await detectModelo(path);
          if (cancelled) return;
          setTabs((prev) =>
            prev.map((tab, idx) =>
              idx === i ? { ...tab, modelo: detection.modelo, step: "extract" } : tab,
            ),
          );

          const { fields, usedFallback } = await extractModeloFields(
            path,
            detection.modelo,
            llmSettings?.provider ?? null,
            apiKey,
            llmSettings ? activeModel(llmSettings) : null,
          );
          if (cancelled) return;

          const report = buildModeloReport(
            detection.modelo,
            snapshot,
            fields,
            {
              expectedYear: year,
              expectedQuarter: quarter,
              detectedYear: detection.year,
              detectedQuarter: detection.quarter,
            },
            modelo130Ytd,
          );
          setTabs((prev) =>
            prev.map((tab, idx) =>
              idx === i ? { ...tab, step: "done", report, usedFallback } : tab,
            ),
          );
        } catch (e) {
          if (cancelled) return;
          // The backend's hard-stop for an unrecognized PDF always throws this fixed Spanish
          // string (see modelo_review.rs's detect_modelo) — anything else is a generic failure.
          const unrecognized = String(e).toLowerCase().includes("no se reconoce");
          const error = t(
            unrecognized
              ? "declarations.review.errors.unrecognized"
              : "declarations.review.errors.generic",
          );
          setTabs((prev) => prev.map((tab, idx) => (idx === i ? { ...tab, error } : tab)));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
    // Re-runs only when a fresh batch of files is opened, not on every snapshot/year/quarter
    // identity change (those are stable for the lifetime of one declaration screen).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, files]);

  function removeTab(index: number) {
    setTabs((prev) => {
      const next = prev.filter((_, i) => i !== index);
      if (next.length === 0) onOpenChange(false);
      setActiveIndex((current) => Math.max(0, Math.min(current, next.length - 1)));
      return next;
    });
  }

  function reviewOf(tab: TabState): ModeloReview | null {
    if (!tab.modelo || !tab.report) return null;
    return {
      modelo: tab.modelo,
      fileName: tab.fileName,
      report: tab.report,
      analysis: tab.analysis,
    };
  }

  function patchTab(path: string, patch: Partial<TabState>) {
    setTabs((prev) => prev.map((t) => (t.path === path ? { ...t, ...patch } : t)));
  }

  async function handleAnalyze(tab: TabState) {
    const review = reviewOf(tab);
    if (!review) return;
    patchTab(tab.path, { analyzing: true, analysisError: null });
    try {
      const analysis = await analyzeModeloMismatch(declarationId, review, tab.path);
      patchTab(tab.path, { analyzing: false, analysis });
    } catch (e) {
      const analysisError =
        e instanceof AiNotConfiguredError
          ? t("declarations.review.ai.notConfigured")
          : t("declarations.review.ai.error", { error: String(e) });
      patchTab(tab.path, { analyzing: false, analysisError });
    }
  }

  async function handleApprove(index: number) {
    const tab = tabs[index];
    const review = reviewOf(tab);
    if (!tab.modelo || !review) return;
    setTabs((prev) => prev.map((t, i) => (i === index ? { ...t, approving: true } : t)));
    try {
      await attachDeclarationFile(declarationId, year, quarter, tab.modelo, tab.path);
      await saveModeloReview(declarationId, review);
      onAttached();
      removeTab(index);
    } catch {
      const error = t("declarations.review.errors.generic");
      setTabs((prev) => prev.map((t, i) => (i === index ? { ...t, approving: false, error } : t)));
    }
  }

  if (tabs.length === 0) return null;
  const tab = tabs[Math.min(activeIndex, tabs.length - 1)];

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title={t("declarations.review.title")}
      maxWidthClassName="max-w-4xl"
    >
      <div className="flex gap-5">
        {tabs.length > 1 && (
          <div className="sticky top-0 self-start flex flex-col gap-1 w-56 shrink-0 max-h-[calc(86vh-7rem)] overflow-y-auto pr-4 border-r border-border">
            {tabs.map((tb, i) => {
              const tone: Tone = tb.error
                ? "danger"
                : tb.step !== "done"
                  ? "neutral"
                  : tb.report?.some((r) => r.status === "mismatch")
                    ? "warning"
                    : "success";
              return (
                <div key={tb.path} className="group relative">
                  <button
                    onClick={() => setActiveIndex(i)}
                    className={`w-full flex flex-col gap-1 text-left pl-2.5 pr-7 py-2 rounded-control cursor-pointer transition-colors duration-150
                      focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring
                      ${i === activeIndex ? "bg-surface-alt" : "hover:bg-surface-alt"}`}
                  >
                    <span className="flex items-center gap-2">
                      {tb.step !== "done" && !tb.error && (
                        <CircleNotch size={13} className="animate-spin text-ink-soft shrink-0" />
                      )}
                      {tb.error && (
                        <WarningCircle size={13} weight="fill" className="text-danger shrink-0" />
                      )}
                      {tb.step === "done" && !tb.error && (
                        <CheckCircle
                          size={13}
                          weight="fill"
                          className={`shrink-0 ${tone === "warning" ? "text-warn" : "text-success"}`}
                        />
                      )}
                      <span className="truncate flex-1 text-[13px] font-medium">{tb.fileName}</span>
                    </span>
                    <span className="pl-[21px]">
                      <Badge tone={tone}>{tb.modelo ? `Modelo ${tb.modelo}` : "?"}</Badge>
                    </span>
                  </button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      removeTab(i);
                    }}
                    className="absolute right-1.5 top-2 text-ink-soft opacity-0 group-hover:opacity-100 hover:text-ink cursor-pointer transition-opacity duration-150 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                    aria-label={t("declarations.review.removeTab")}
                  >
                    <X size={13} />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        <div className="flex-1 min-w-0">
          {tabs.length <= 1 && (
            <div className="flex items-center justify-between mb-3">
              <div className="text-[13px] font-semibold truncate min-w-0 flex-1">
                {tab.fileName}
              </div>
              <button
                onClick={() => removeTab(activeIndex)}
                className="text-ink-soft hover:text-ink cursor-pointer transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                aria-label={t("declarations.review.removeTab")}
              >
                <X size={14} />
              </button>
            </div>
          )}

          {(tab.step !== "done" || tab.error) && (
            <div className="flex flex-col gap-1.5 mb-4">
              {STEP_KEYS.map((key, i) => {
                const current = stepIndexOf(tab.step);
                const status =
                  tab.error && i === current
                    ? "error"
                    : i < current
                      ? "done"
                      : i === current
                        ? "active"
                        : "pending";
                return (
                  <div key={key} className="flex items-center gap-2 text-[13px]">
                    {status === "done" && (
                      <CheckCircle size={15} weight="fill" className="text-success" />
                    )}
                    {status === "active" && (
                      <CircleNotch size={15} className="animate-spin text-accent" />
                    )}
                    {status === "error" && (
                      <WarningCircle size={15} weight="fill" className="text-danger" />
                    )}
                    {status === "pending" && <Circle size={15} className="text-ink-soft/40" />}
                    <span className={status === "pending" ? "text-ink-soft" : ""}>
                      {t(`declarations.review.steps.${key}`)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {tab.error && <div className="text-sm text-danger mb-4">{tab.error}</div>}

          {tab.report && (
            <div className="flex flex-col gap-4 mb-5">
              <ReportSummary
                report={tab.report}
                action={
                  hasMismatch(tab.report) && !tab.analysis ? (
                    <Button
                      variant="secondary"
                      onClick={() => void handleAnalyze(tab)}
                      disabled={!aiReady || tab.analyzing}
                      title={aiReady ? undefined : t("declarations.review.ai.notConfigured")}
                    >
                      {tab.analyzing ? (
                        <CircleNotch size={14} className="inline -mt-0.5 mr-1.5 animate-spin" />
                      ) : (
                        <Sparkle
                          size={14}
                          weight="fill"
                          className="inline -mt-0.5 mr-1.5 text-accent"
                        />
                      )}
                      {tab.analyzing
                        ? t("declarations.review.ai.analyzing")
                        : t("declarations.review.ai.analyze")}
                    </Button>
                  ) : null
                }
              />

              {tab.usedFallback && (
                <div className="flex items-start gap-2 text-[12px] text-warn -mt-1">
                  <WarningCircle size={14} weight="fill" className="shrink-0 mt-px" />
                  <span>{t("declarations.review.basicExtractionOnly")}</span>
                </div>
              )}

              <ComparisonTable report={tab.report} />

              {hasMismatch(tab.report) && !aiReady && !tab.analysis && (
                <p className="m-0 -mt-1 text-[12px] text-ink-soft">
                  {t("declarations.review.ai.notConfigured")}
                </p>
              )}
              {tab.analysisError && (
                <p className="m-0 text-[12px] text-danger">{tab.analysisError}</p>
              )}
              {tab.analyzing && !tab.analysis && <AnalysisPending />}
              {tab.analysis && (
                <MismatchAnalysisView
                  analysis={tab.analysis}
                  onRegenerate={() => void handleAnalyze(tab)}
                  regenerating={tab.analyzing}
                />
              )}
            </div>
          )}

          <div className="flex justify-end gap-2.5">
            <Button variant="secondary" onClick={() => removeTab(activeIndex)}>
              {t("declarations.review.cancel")}
            </Button>
            <Button
              onClick={() => void handleApprove(activeIndex)}
              disabled={!tab.report || tab.approving}
            >
              {tab.approving
                ? t("declarations.review.approving")
                : t("declarations.review.approve")}
            </Button>
          </div>
        </div>
      </div>
    </Sheet>
  );
}
