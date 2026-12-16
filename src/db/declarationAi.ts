import { invoke } from "@tauri-apps/api/core";
import {
  buildDeclarationAiContext,
  type MismatchAnalysis,
  type ModeloReview,
} from "../lib/declarationAiContext";
import {
  getDeclaration,
  listDeclarations,
  type DeclarationDetail,
  type Modelo,
} from "./declarations";
import { listExpenses } from "./expenses";
import { listInvoices } from "./invoices";
import { activeApiKey, activeModel, getLlmSettings } from "./llmSettings";
import { getUserContext } from "./userContext";

interface AiDocument {
  label: string;
  path: string;
}

const PATH_KEY: Record<Modelo, "modelo303Path" | "modelo130Path" | "modelo111Path"> = {
  "303": "modelo303Path",
  "130": "modelo130Path",
  "111": "modelo111Path",
};

/** Thrown when no AI provider/API key is set in Ajustes — the UI points the user there. */
export class AiNotConfiguredError extends Error {
  constructor() {
    super("AI provider not configured");
  }
}

async function llmConfig() {
  const settings = await getLlmSettings();
  const apiKey = await activeApiKey(settings);
  if (!apiKey?.trim()) return null;
  return { provider: settings.provider, apiKey, model: activeModel(settings) };
}

export async function isDeclarationAiConfigured(): Promise<boolean> {
  return (await llmConfig().catch(() => null)) !== null;
}

/** Every modelo PDF attached so far this year, up to this quarter — the 130 is cumulative, so
 * earlier quarters' filings are what the gestor's prior pagos come from. */
async function yearModeloDocuments(declaration: DeclarationDetail): Promise<AiDocument[]> {
  const sameYear = (await listDeclarations()).filter(
    (d) => d.year === declaration.year && d.quarter <= declaration.quarter,
  );
  const details = await Promise.all(
    sameYear.map((d) =>
      d.id === declaration.id ? Promise.resolve(declaration) : getDeclaration(d.id),
    ),
  );
  return details
    .filter((d): d is DeclarationDetail => d !== null)
    .sort((a, b) => a.quarter - b.quarter)
    .flatMap((d) =>
      (["303", "130", "111"] as Modelo[]).flatMap((m) => {
        const path = d[PATH_KEY[m]];
        if (!path) return [];
        const current = d.id === declaration.id;
        const label = `Modelo ${m} ${d.quarter}T ${d.year} — ${current ? "adjunto a esta declaración" : "presentado en un trimestre anterior"}`;
        return [{ label, path }];
      }),
    );
}

/** Gathers everything both agents reason over: the data context and the modelo PDFs. */
async function prepare(declarationId: number, focus?: { review: ModeloReview; path: string }) {
  const config = await llmConfig();
  if (!config) throw new AiNotConfiguredError();
  const declaration = await getDeclaration(declarationId);
  if (!declaration) throw new Error("Declaration not found");
  const year = declaration.year;

  const [invoices, allExpenses, userContextMd, filed] = await Promise.all([
    listInvoices(),
    listExpenses(),
    getUserContext().catch(() => ""),
    yearModeloDocuments(declaration),
  ]);
  // Dated in the year or declared into it — an expense moved across quarters stays visible.
  const expenses = allExpenses.filter(
    (e) => e.date.startsWith(`${year}-`) || e.declaredPeriod?.startsWith(`${year}-`),
  );

  const context = buildDeclarationAiContext({
    year,
    quarter: declaration.quarter as 1 | 2 | 3 | 4,
    status: declaration.status,
    gdjRate: declaration.gdjRate,
    snapshot: declaration.snapshot,
    invoices,
    expenses,
    // The file under review supersedes a saved review of the same modelo.
    reviews: declaration.reviews.filter((r) => r.modelo !== focus?.review.modelo),
    focus: focus?.review,
    userContextMd,
  });
  const documents: AiDocument[] = [
    ...(focus
      ? [
          {
            label: `Modelo ${focus.review.modelo} ${declaration.quarter}T ${year} — ARCHIVO EN REVISIÓN`,
            path: focus.path,
          },
        ]
      : []),
    ...filed.filter((d) => d.path !== focus?.path),
  ];

  return { context, documents, ...config };
}

/** Asks the configured AI why a modelo file's figures don't match AutoMono's calculation, sending
 * the file itself, every modelo filed this year, the comparison and the year's invoices/expenses. */
export async function analyzeModeloMismatch(
  declarationId: number,
  review: ModeloReview,
  filePath: string,
): Promise<MismatchAnalysis> {
  const args = await prepare(declarationId, { review, path: filePath });
  return invoke<MismatchAnalysis>("analyze_modelo_mismatch_cmd", args);
}

/** Drafts the note a quarter is closed with, from the attached modelos, saved reviews and data. */
export async function generateCloseNote(declarationId: number): Promise<string> {
  return invoke<string>("draft_close_note_cmd", await prepare(declarationId));
}
