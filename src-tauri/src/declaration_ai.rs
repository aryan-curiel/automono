//! The two quarterly-declaration agents: the mismatch analyst (explains why a modelo PDF's
//! figures differ from AutoMono's calculation) and the close-note writer (drafts the note a
//! quarter is closed with). The frontend builds the grounded data context (all tax math lives in
//! `src/lib/declarationAiContext.ts`); this module only packages that context with the actual
//! modelo PDFs and relays it to the configured LLM — IO boundary only, like `assistant.rs`.

use std::path::Path;

use base64::Engine as _;
use rig::completion::message::UserContent;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::llm::{self, ProviderConfig};
use crate::receipt_extract::lenient_f64_option;

/// A file sent alongside the data context, e.g. the modelo under review or one already filed.
#[derive(Debug, Deserialize)]
pub struct AiDocument {
    /// What the file is, in the user's terms ("Modelo 130 3T 2026 — archivo en revisión").
    pub label: String,
    pub path: String,
}

const GROUNDING: &str = "Trabajas EXCLUSIVAMENTE con los documentos PDF adjuntos y los datos del \
contexto. No inventes cifras, fechas, facturas ni gastos: si algo no se puede determinar con lo \
que tienes, dilo y explica qué dato falta. Importes en texto en euros con formato español \
(1.234,56 €). Escribe en español.";

const ANALYSIS_PREAMBLE: &str = "Eres el analista fiscal de AutoMono, una app de contabilidad para \
un autónomo español en estimación directa simplificada. El usuario ha subido un modelo tributario \
(303, 130 o 111), normalmente preparado por su gestor, y la comparación automática con los \
cálculos de AutoMono ha dado discrepancias. Tu trabajo es explicar POR QUÉ no coinciden.\n\n\
Método:\n\
1. Lee en el PDF en revisión las casillas reales (no te fíes solo de las cifras extraídas \
automáticamente: pueden estar mal leídas; si es así, dilo).\n\
2. Calcula la diferencia exacta de cada fila que no coincide.\n\
3. Reconstruye cada casilla a partir de las facturas y gastos del contexto y busca la combinación \
concreta de partidas que explica la diferencia al céntimo. Hipótesis habituales: gastos de \
difícil justificación (porcentaje y tope anual), gastos movidos a otro trimestre o no incluidos \
por el gestor, porcentajes de deducibilidad distintos (p. ej. vivienda afecta parcialmente), \
cuota de autónomos, facturas emitidas en otro periodo, pagos fraccionados de trimestres \
anteriores distintos de los realmente presentados (el 130 es acumulado: usa los modelos de \
trimestres anteriores adjuntos), retenciones, criterio de caja frente a devengo, redondeos.\n\
4. Di qué lado parece correcto y si el contribuyente paga de más o de menos, y cuánto.\n\n\
Devuelve el resultado en los campos estructurados, en texto plano (sin markdown). No das \
asesoramiento legal vinculante; para decisiones relevantes recomienda confirmarlo con el gestor.";

const NOTE_PREAMBLE: &str = "Eres el asistente de AutoMono, una app de contabilidad para un \
autónomo español. El usuario va a cerrar (dar por presentada) una declaración trimestral y \
necesita una nota breve para su archivo, que pueda leer él mismo o su gestor dentro de un año.\n\n\
Escribe la nota (entre 3 y 8 líneas) con:\n\
- Qué se presentó: resultado de cada modelo adjunto (a ingresar, a devolver o a compensar), \
leído de los PDFs.\n\
- Cada discrepancia con los cálculos de AutoMono que se acepta al cerrar, con su importe y su \
explicación (usa los análisis previos del contexto si existen).\n\
- Decisiones tomadas en este trimestre (p. ej. gastos que se declararán en otro trimestre).\n\
- Pendientes o comprobaciones para el siguiente trimestre, si los hay.\n\
Tono neutro e impersonal, sin saludo ni despedida, sin repetir datos irrelevantes. Devuelve solo \
el texto de la nota, en texto plano: sin markdown; usa líneas que empiecen por \"- \" para las \
listas.";

/// One reason the figures differ, with the concrete items behind it.
#[derive(Debug, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MismatchCause {
    /// Short name of the cause, e.g. "Gastos de difícil justificación no aplicados".
    pub title: String,
    /// Euros this cause accounts for (positive number), or null if it can't be quantified.
    #[schemars(required)]
    #[serde(default, deserialize_with = "lenient_f64_option")]
    pub amount: Option<f64>,
    /// The concrete items and the arithmetic, one per entry, e.g.
    /// "06/08/2026 · Anthropic · 18,00 € movido a 4T".
    pub details: Vec<String>,
}

/// The mismatch analyst's answer, structured so the review modal can lay it out.
#[derive(Debug, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MismatchAnalysis {
    /// One or two sentences: the main cause and its amount.
    pub conclusion: String,
    /// Effect of filing the file as is, compared with AutoMono's figure: "overpaying" (the
    /// taxpayer pays more than needed), "underpaying", "none" or "unknown".
    pub impact: String,
    /// Euros paid in excess or short (positive number), or null.
    #[schemars(required)]
    #[serde(default, deserialize_with = "lenient_f64_option")]
    pub impact_amount: Option<f64>,
    /// Each cause of the difference; together they should add up to it.
    pub causes: Vec<MismatchCause>,
    /// Short concrete next steps (what to ask the gestor, what to fix in AutoMono).
    pub actions: Vec<String>,
    /// "alta", "media" or "baja".
    pub confidence: String,
    /// Why that confidence level, in one sentence.
    pub confidence_reason: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Task {
    AnalyzeMismatch,
    CloseNote,
}

impl Task {
    fn preamble(self) -> String {
        let role = match self {
            Self::AnalyzeMismatch => ANALYSIS_PREAMBLE,
            Self::CloseNote => NOTE_PREAMBLE,
        };
        format!("{role}\n\n{GROUNDING}")
    }

    fn instruction(self) -> &'static str {
        match self {
            Self::AnalyzeMismatch => {
                "Tarea: analiza las discrepancias del modelo en revisión indicado en el contexto."
            }
            Self::CloseNote => "Tarea: redacta la nota de cierre de esta declaración trimestral.",
        }
    }
}

/// Each document becomes a text label followed by the PDF itself, so the model can tell the file
/// under review from the ones already filed. A missing or non-PDF file is reported in text
/// instead of failing the whole request — the analysis is still useful without it.
fn document_contents(documents: &[AiDocument]) -> Vec<UserContent> {
    let mut contents = Vec::new();
    for (i, doc) in documents.iter().enumerate() {
        let n = i + 1;
        let path = Path::new(&doc.path);
        let file_name = path.file_name().and_then(|f| f.to_str()).unwrap_or(&doc.path);
        let is_pdf = path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("pdf"));
        match std::fs::read(path) {
            Ok(bytes) if is_pdf => {
                contents.push(llm::text_content(format!("[Documento {n}] {} ({file_name})", doc.label)));
                contents.push(llm::pdf_content(base64::engine::general_purpose::STANDARD.encode(&bytes)));
            }
            Ok(_) => contents.push(llm::text_content(format!(
                "[Documento {n}] {} ({file_name}): no se adjunta, no es un PDF.",
                doc.label
            ))),
            Err(e) => contents.push(llm::text_content(format!(
                "[Documento {n}] {} ({file_name}): no disponible ({e}).",
                doc.label
            ))),
        }
    }
    contents
}

fn build_contents(task: Task, context: &str, documents: &[AiDocument]) -> Vec<UserContent> {
    let mut contents = document_contents(documents);
    contents.push(llm::text_content(format!("CONTEXTO (datos reales del usuario):\n\n{context}")));
    contents.push(llm::text_content(task.instruction().to_string()));
    contents
}

#[tauri::command]
pub async fn analyze_modelo_mismatch_cmd(
    context: String,
    documents: Vec<AiDocument>,
    provider: String,
    api_key: String,
    model: Option<String>,
) -> Result<MismatchAnalysis, String> {
    let task = Task::AnalyzeMismatch;
    let config = ProviderConfig { provider: llm::Provider::parse(&provider)?, api_key, model };
    let contents = build_contents(task, &context, &documents);
    llm::extract_many(&config, &task.preamble(), contents).await
}

#[tauri::command]
pub async fn draft_close_note_cmd(
    context: String,
    documents: Vec<AiDocument>,
    provider: String,
    api_key: String,
    model: Option<String>,
) -> Result<String, String> {
    let task = Task::CloseNote;
    let config = ProviderConfig { provider: llm::Provider::parse(&provider)?, api_key, model };
    let contents = build_contents(task, &context, &documents);
    llm::complete(&config, &task.preamble(), contents).await.map(|s| s.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text_of(content: &UserContent) -> Option<&str> {
        match content {
            UserContent::Text(t) => Some(t.text.as_str()),
            _ => None,
        }
    }

    #[test]
    fn analysis_tolerates_amounts_sent_as_strings_or_null() {
        let a: MismatchAnalysis = serde_json::from_value(serde_json::json!({
            "conclusion": "GDJ", "impact": "overpaying", "impactAmount": "172.76",
            "causes": [{ "title": "GDJ", "amount": null, "details": [] }],
            "actions": [], "confidence": "alta", "confidenceReason": "cuadra al céntimo"
        }))
        .unwrap();
        assert_eq!(a.impact_amount, Some(172.76));
        assert_eq!(a.causes[0].amount, None);
    }

    #[test]
    fn every_preamble_keeps_the_grounding_rules() {
        for task in [Task::AnalyzeMismatch, Task::CloseNote] {
            let p = task.preamble();
            assert!(p.contains("EXCLUSIVAMENTE"));
            assert!(p.contains("No inventes"));
        }
    }

    #[test]
    fn sends_labelled_pdfs_then_context_then_task_and_reports_unusable_files() {
        let tmp = std::env::temp_dir().join(format!("automono_declaration_ai_test_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let pdf = tmp.join("modelo130.pdf");
        std::fs::write(&pdf, b"%PDF-fake").unwrap();
        let txt = tmp.join("notes.txt");
        std::fs::write(&txt, b"hola").unwrap();

        let docs = vec![
            AiDocument { label: "Modelo 130 en revisión".into(), path: pdf.to_string_lossy().into() },
            AiDocument { label: "Nota".into(), path: txt.to_string_lossy().into() },
            AiDocument { label: "Modelo 303".into(), path: "/nonexistent/modelo303.pdf".into() },
        ];
        let contents = build_contents(Task::AnalyzeMismatch, "Ingresos: 100 €", &docs);

        // label + pdf for the real PDF, one text line each for the unusable files, context, task
        assert_eq!(contents.len(), 6);
        assert!(text_of(&contents[0]).unwrap().contains("Modelo 130 en revisión"));
        assert!(matches!(contents[1], UserContent::Document(_)));
        assert!(text_of(&contents[2]).unwrap().contains("no es un PDF"));
        assert!(text_of(&contents[3]).unwrap().contains("no disponible"));
        assert!(text_of(&contents[4]).unwrap().contains("Ingresos: 100 €"));
        assert!(text_of(&contents[5]).unwrap().starts_with("Tarea:"));

        std::fs::remove_dir_all(&tmp).ok();
    }
}
