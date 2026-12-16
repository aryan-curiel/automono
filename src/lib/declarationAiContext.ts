import type { InvoiceListItem } from "../db/invoices";
import type { ExpenseRecord } from "../db/expenses";
import { ivaDeductiblePctOf } from "../db/expenses";
import { quarterKeyOf, quarterRange } from "./dateRange";
import { formatDate, formatEUR } from "./format";
import { invoiceNumberLabel } from "./invoice";
import {
  cumulativeModelo130,
  expectedCasillas,
  GDJ_ANNUAL_CAP,
  type Modelo,
  type ModeloReportRow,
} from "./modeloReport";
import {
  buildDeclarationSnapshot,
  expensesInPeriod,
  invoicesInPeriod,
  type DeclarationSnapshot,
} from "./quarterlyDeclaration";

/** The mismatch analyst's structured answer — mirrors `MismatchAnalysis` in `declaration_ai.rs`. */
export interface MismatchAnalysis {
  conclusion: string;
  /** "overpaying" | "underpaying" | "none" | "unknown" (free text from the model — normalize). */
  impact: string;
  impactAmount: number | null;
  causes: { title: string; amount: number | null; details: string[] }[];
  actions: string[];
  /** "alta" | "media" | "baja" */
  confidence: string;
  confidenceReason: string;
}

/** Flattens an analysis back to text — how a saved one is handed to the close-note writer. */
export function analysisToText(a: MismatchAnalysis): string {
  return [
    a.conclusion,
    ...a.causes.flatMap((c) => [
      `- ${c.title}${c.amount !== null ? `: ${formatEUR(c.amount)}` : ""}`,
      ...c.details.map((d) => `  · ${d}`),
    ]),
    ...(a.actions.length ? ["Qué hacer:", ...a.actions.map((x) => `- ${x}`)] : []),
    `Confianza: ${a.confidence} (${a.confidenceReason})`,
  ].join("\n");
}

/** One modelo file's upload review, as saved on the declaration when the file is approved. */
export interface ModeloReview {
  modelo: Modelo;
  fileName: string;
  report: ModeloReportRow[];
  /** The AI mismatch analysis, if one was generated before approving. */
  analysis: MismatchAnalysis | null;
}

export interface DeclarationAiContextInput {
  year: number;
  quarter: 1 | 2 | 3 | 4;
  status: "in_progress" | "completed";
  gdjRate: number;
  /** The declaration's own snapshot (frozen once completed). */
  snapshot: DeclarationSnapshot;
  /** Every invoice — filtered to the year here. */
  invoices: InvoiceListItem[];
  /** Every expense dated in the year or declared into one of its quarters. */
  expenses: ExpenseRecord[];
  /** Saved reviews of files already approved for this declaration. */
  reviews: ModeloReview[];
  /** The file being reviewed right now (mismatch analysis only). */
  focus?: ModeloReview;
  /** The synthesized `contexto_usuario.md`; empty string when none. */
  userContextMd: string;
}

const pct = (n: number) => `${Number(n.toFixed(2))} %`;

function reportLines(review: ModeloReview): string[] {
  return [
    `Archivo: ${review.fileName}`,
    ...review.report.map((r) => {
      const fmt = (v: number | null) =>
        v === null ? "—" : r.key === "period" ? `${v % 10}T ${Math.floor(v / 10)}` : formatEUR(v);
      const diff =
        r.key !== "period" && r.expected !== null && r.extracted !== null
          ? ` | diferencia (archivo − AutoMono): ${formatEUR(r.extracted - r.expected)}`
          : "";
      return `- ${r.label}: AutoMono ${fmt(r.expected)} | archivo ${fmt(r.extracted)} | ${r.status}${diff}`;
    }),
  ];
}

/** AutoMono's own Modelo 130 recomputed quarter by quarter up to the declared one — the 130 is
 * cumulative, so the analyst needs every intermediate figure, not just the final boxes. */
function modelo130Lines(input: DeclarationAiContextInput): string[] {
  const { year, quarter, invoices, expenses, gdjRate } = input;
  const lines: string[] = [];
  for (let q = 1; q <= quarter; q++) {
    const qq = q as 1 | 2 | 3 | 4;
    const ytd = { from: quarterRange(year, 1).from, to: quarterRange(year, qq).to, label: "" };
    const { totals } = buildDeclarationSnapshot(
      invoicesInPeriod(invoices, ytd),
      expensesInPeriod(expenses, ytd),
    );
    const r = cumulativeModelo130(invoices, expenses, year, qq, gdjRate);
    lines.push(
      `${q}T (acumulado 1T–${q}T): ingresos ${formatEUR(totals.invoicedBase)}; gastos deducibles ` +
        `${formatEUR(totals.expensesDeductibleBase)}; rendimiento antes de GDJ ` +
        `${formatEUR(r.rendimientoNetoYtd)}; GDJ ${formatEUR(r.gastosDificilJustificacion)}; ` +
        `rendimiento neto (casilla 03) ${formatEUR(r.rendimientoNetoYtd - r.gastosDificilJustificacion)}; ` +
        `retenciones de facturas ${formatEUR(totals.irpfWithheld)}; pagos previos ` +
        `${formatEUR(r.priorPagosFraccionados)}; pago fraccionado ${formatEUR(r.pagoFraccionado)}`,
    );
  }
  return lines;
}

/**
 * The grounded data the declaration agents (mismatch analyst, close-note writer) reason over:
 * AutoMono's calculation of every modelo box, the cumulative Modelo 130 breakdown, every invoice
 * and expense of the year (including ones moved to another quarter, the usual source of a
 * gestor/AutoMono gap) and the comparison reports. The modelo PDFs travel separately as documents.
 */
export function buildDeclarationAiContext(input: DeclarationAiContextInput): string {
  const { year, quarter, status, gdjRate, snapshot, invoices, expenses, reviews, focus } = input;
  const quarterKey = `${year}-Q${quarter}`;
  const t = snapshot.totals;
  const ytd130 = cumulativeModelo130(invoices, expenses, year, quarter, gdjRate);
  const yearInvoices = invoices
    .filter((inv) => inv.status !== "draft" && inv.issueDate?.startsWith(`${year}-`))
    .sort((a, b) => (a.issueDate ?? "").localeCompare(b.issueDate ?? ""));
  const yearExpenses = [...expenses].sort((a, b) => a.date.localeCompare(b.date));
  const inDeclaration = new Set(snapshot.expenses.map((e) => e.id));

  const sections: string[][] = [
    [
      "## Declaración",
      `- Periodo: ${quarter}T ${year} (${status === "completed" ? "cerrada" : "en curso"})`,
      `- Criterio de imputación: ${snapshot.basis === "cash" ? "caja" : "devengo"}`,
      `- Gastos de difícil justificación: ${pct(gdjRate)} del rendimiento neto, tope ${formatEUR(GDJ_ANNUAL_CAP)}/año`,
    ],
  ];

  if (focus) {
    sections.push([`## Archivo en revisión: Modelo ${focus.modelo}`, ...reportLines(focus)]);
  }

  sections.push(
    [
      "## Casillas calculadas por AutoMono",
      ...(["303", "130", "111"] as Modelo[]).flatMap((m) =>
        expectedCasillas(m, snapshot, ytd130).map(
          (c) => `- Modelo ${m} · ${c.label}: ${formatEUR(c.expected)}`,
        ),
      ),
    ],
    ["## Modelo 130 de AutoMono, trimestre a trimestre", ...modelo130Lines(input)],
    [
      `## Totales del trimestre ${quarter}T`,
      `- Base facturada: ${formatEUR(t.invoicedBase)}`,
      ...t.ivaByRate.map(
        (r) =>
          `- IVA repercutido al ${pct(r.rate)}: base ${formatEUR(r.base)}, cuota ${formatEUR(r.iva)}`,
      ),
      `- IRPF retenido en facturas emitidas: ${formatEUR(t.irpfWithheld)}`,
      `- Gastos deducibles (base): ${formatEUR(t.expensesDeductibleBase)}`,
      `- IVA soportado deducible: ${formatEUR(t.expensesIvaDeductible)}`,
      `- IRPF retenido en gastos (Modelo 111): ${formatEUR(t.expensesIrpfWithheld)}`,
    ],
    [
      `## Facturas emitidas en ${year} (${yearInvoices.length})`,
      ...yearInvoices.map(
        (inv) =>
          `- ${formatDate(inv.issueDate)} ${invoiceNumberLabel(inv)} · ${inv.clientName} · ` +
          `base ${formatEUR(inv.subtotal)} · IVA ${pct(inv.ivaRate)} ${formatEUR(inv.ivaAmount)} · ` +
          `IRPF ${pct(inv.irpfRate)} ${formatEUR(inv.irpfAmount)} · ${inv.status} · ` +
          `trimestre ${quarterKeyOf(inv.issueDate!)}`,
      ),
    ],
    [
      `## Gastos de ${year} (${yearExpenses.length}; base sin IVA)`,
      ...yearExpenses.map((e) => {
        const natural = quarterKeyOf(e.date);
        const declaredIn = e.declaredPeriod ?? natural;
        const moved =
          e.declaredPeriod && e.declaredPeriod !== natural ? ` (movido desde ${natural})` : "";
        const who = [e.provider, e.description].filter(Boolean).join(" — ") || "sin descripción";
        return (
          `- ${formatDate(e.date)} · ${who} · ${e.category ?? "sin categoría"} · ` +
          `base ${formatEUR(e.amount)} · deducible IRPF ${pct(e.deductiblePct)} = ` +
          `${formatEUR((e.amount * e.deductiblePct) / 100)} · IVA ${formatEUR(e.ivaAmount ?? 0)} ` +
          `(deducible ${pct(ivaDeductiblePctOf(e))}) · IRPF retenido ${formatEUR(e.irpfAmount ?? 0)} · ` +
          `se declara en ${declaredIn}${moved} · ` +
          `${inDeclaration.has(e.id) || declaredIn === quarterKey ? "incluido" : "no incluido"} en esta declaración`
        );
      }),
    ],
  );

  if (reviews.length > 0) {
    sections.push([
      "## Revisiones de modelos ya aprobadas",
      ...reviews.flatMap((r) => [
        `### Modelo ${r.modelo}`,
        ...reportLines(r),
        ...(r.analysis ? ["Análisis previo:", analysisToText(r.analysis)] : []),
      ]),
    ]);
  }

  if (input.userContextMd.trim()) {
    sections.push(["## Contexto del usuario", input.userContextMd.trim()]);
  }

  return sections.map((s) => s.join("\n")).join("\n\n");
}
