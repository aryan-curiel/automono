import { describe, expect, it } from "vitest";
import { analysisToText, buildDeclarationAiContext } from "./declarationAiContext";
import {
  buildDeclarationSnapshot,
  expensesInPeriod,
  invoicesInPeriod,
} from "./quarterlyDeclaration";
import { quarterRange } from "./dateRange";
import type { InvoiceListItem } from "../db/invoices";
import type { ExpenseRecord } from "../db/expenses";

const inv = (o: Partial<InvoiceListItem>): InvoiceListItem => ({
  id: 1,
  clientId: 1,
  clientName: "Acme",
  seriesPrefix: "AAA",
  invoiceNumber: 1,
  issueDate: "2026-08-01",
  dueDate: null,
  status: "paid",
  isRectification: false,
  rectifiesInvoiceId: null,
  rectifiedByInvoiceId: null,
  subtotal: 10000,
  ivaRate: 0,
  ivaAmount: 0,
  irpfRate: 0,
  irpfAmount: 0,
  total: 10000,
  pdfPath: "/x.pdf",
  clientCountry: null,
  vatTreatment: null,
  clientVatNumber: null,
  clientNif: null,
  ...o,
});

const exp = (o: Partial<ExpenseRecord>): ExpenseRecord => ({
  id: 1,
  date: "2026-07-01",
  category: "Alquiler",
  description: "Casa",
  provider: null,
  amount: 1000,
  ivaAmount: null,
  deductiblePct: 25,
  ivaDeductiblePct: null,
  irpfRate: null,
  irpfAmount: null,
  receiptFilePath: null,
  declaredPeriod: null,
  declared: false,
  paidDate: null,
  ...o,
});

describe("buildDeclarationAiContext", () => {
  const invoices = [inv({}), inv({ id: 2, status: "draft", subtotal: 999, invoiceNumber: null })];
  const expenses = [
    exp({}),
    exp({
      id: 2,
      date: "2026-08-06",
      provider: "Anthropic",
      amount: 18,
      deductiblePct: 100,
      declaredPeriod: "2026-Q4",
    }),
  ];
  const q3 = quarterRange(2026, 3);
  const snapshot = buildDeclarationSnapshot(
    invoicesInPeriod(invoices, q3),
    expensesInPeriod(expenses, q3),
  );
  const context = buildDeclarationAiContext({
    year: 2026,
    quarter: 3,
    status: "in_progress",
    gdjRate: 5,
    snapshot,
    invoices,
    expenses,
    reviews: [],
    focus: {
      modelo: "130",
      fileName: "MODELO 130 3T.pdf",
      report: [
        {
          key: "rendimientoNeto",
          label: "Rendimiento neto (acumulado)",
          expected: 9262.5,
          extracted: 9750,
          status: "mismatch",
        },
      ],
      analysis: null,
    },
    userContextMd: "Autónomo desde 2026.",
  });

  it("states the GDJ rule and the cumulative 130 breakdown the analyst must reconcile", () => {
    expect(context).toContain("Gastos de difícil justificación: 5 %");
    // 10.000 − 25% of 1.000 = 9.750 before GDJ; GDJ 487,50; box 03 = 9.262,50
    expect(context).toContain("rendimiento antes de GDJ 9.750,00 €; GDJ 487,50 €");
    expect(context).toContain("rendimiento neto (casilla 03) 9.262,50 €");
  });

  it("shows the file under review with its signed difference", () => {
    expect(context).toContain("Archivo en revisión: Modelo 130");
    expect(context).toContain("diferencia (archivo − AutoMono): 487,50 €");
  });

  it("lists expenses moved to another quarter as not included, and skips draft invoices", () => {
    expect(context).toMatch(
      /Anthropic .* se declara en 2026-Q4 \(movido desde 2026-Q3\) · no incluido/,
    );
    expect(context).toMatch(/Casa .* se declara en 2026-Q3 · incluido/);
    expect(context).toContain("Facturas emitidas en 2026 (1)");
    expect(context).toContain("Autónomo desde 2026.");
  });
});

describe("analysisToText", () => {
  it("flattens a saved analysis for the close-note writer", () => {
    const text = analysisToText({
      conclusion: "El gestor no aplicó los GDJ.",
      impact: "overpaying",
      impactAmount: 172.76,
      causes: [{ title: "GDJ no aplicados", amount: 863.8, details: ["5 % × 17.276,09 €"] }],
      actions: ["Preguntar al gestor"],
      confidence: "alta",
      confidenceReason: "cuadra al céntimo",
    });
    expect(text).toBe(
      [
        "El gestor no aplicó los GDJ.",
        "- GDJ no aplicados: 863,80 €",
        "  · 5 % × 17.276,09 €",
        "Qué hacer:",
        "- Preguntar al gestor",
        "Confianza: alta (cuadra al céntimo)",
      ].join("\n"),
    );
  });
});
