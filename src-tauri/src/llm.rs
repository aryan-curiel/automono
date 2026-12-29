//! Generic multi-provider LLM client used by LLM-backed features (receipt extraction
//! today, future agents later). Each feature defines its own extraction struct and calls
//! [`extract`] with its own preamble/content — this module has no receipt-specific
//! knowledge.

use rig::catalog::{Catalog, ModelFacts};
use rig::completion::Message;
use rig::completion::message::{
    DocumentContent, DocumentMediaType, DocumentSourceKind, Image, ImageMediaType, UserContent,
};
use rig::extractor::ExtractorBuilder;
use rig::providers::anthropic::{self, Anthropic};
use rig::providers::openai::{self, OpenAI};
use rig::providers::openrouter;
use rig::providers::registry::ProviderId;
use rig::{AgentBuilder, DynModel, operation::Completion};
use schemars::JsonSchema;
use serde::Serialize;
use serde::de::DeserializeOwned;

/// Default Anthropic model when the user hasn't set one in Ajustes. Receipt/modelo extraction is
/// a "read a handful of fields" job — Haiku is far cheaper than Opus at comparable accuracy.
pub const ANTHROPIC_MODEL: &str = "claude-haiku-5-5";

/// Output cap sent on every request. Anthropic requires one, and rig only infers it for models in
/// its built-in catalog; set explicitly so a model newer than that catalog still works.
const MAX_OUTPUT_TOKENS: u64 = 16_000;

/// Newest Claude model rig's catalog describes, used as the template for Claude models it doesn't
/// list yet (e.g. `claude-sonnet-5-6`). Its facts make rig drop the forced `tool_choice` that
/// current Claude models reject with a 400.
const NEWEST_KNOWN_CLAUDE: &str = anthropic::CLAUDE_SONNET_5_5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Provider {
    Anthropic,
    OpenAi,
    OpenRouter,
}

impl Provider {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "anthropic" => Ok(Self::Anthropic),
            "openai" => Ok(Self::OpenAi),
            "openrouter" => Ok(Self::OpenRouter),
            other => Err(format!("unknown LLM provider: {other}")),
        }
    }
}

/// Everything needed to reach a configured provider: which one, its API key, and the model to
/// use. `model` is optional for Anthropic/OpenAI (each has a sensible default constant) and
/// required for OpenRouter, which is a router across many vendors with no single default.
pub struct ProviderConfig {
    pub provider: Provider,
    pub api_key: String,
    pub model: Option<String>,
}

impl ProviderConfig {
    /// The user-configured model if set to something non-blank, else `default`.
    fn model_or<'a>(&'a self, default: &'a str) -> &'a str {
        self.model.as_deref().map(str::trim).filter(|m| !m.is_empty()).unwrap_or(default)
    }

    /// The configured provider's completion model.
    fn completion_model(&self) -> Result<DynModel<Completion>, String> {
        Ok(match self.provider {
            Provider::Anthropic => anthropic_model(&self.api_key, self.model_or(ANTHROPIC_MODEL)).into(),
            Provider::OpenAi => OpenAI::new(self.api_key.as_str()).completion(self.model_or(openai::GPT_5_2)).into(),
            Provider::OpenRouter => {
                // Unlike Anthropic/OpenAI, OpenRouter has no single sensible default model — it's a
                // router across many vendors' models — so the user must configure one in Ajustes.
                let model = self
                    .model
                    .as_deref()
                    .map(str::trim)
                    .filter(|m| !m.is_empty())
                    .ok_or_else(|| "no OpenRouter model configured in settings".to_string())?;
                openrouter::new(self.api_key.as_str()).chat(model).into()
            }
        })
    }
}

/// The Messages model for `model`. A Claude model rig's catalog doesn't list yet borrows the
/// facts of [`NEWEST_KNOWN_CLAUDE`], so it is encoded the way current Claude models need.
fn anthropic_model(api_key: &str, model: &str) -> rig::Model<anthropic::Messages> {
    let mut completion = Anthropic::new(api_key).completion(model);
    if let Some(spec) = unlisted_claude_spec(model) {
        completion.wire = completion.wire.with_facts(ModelFacts::new(spec));
    }
    completion
}

/// The spec to use for a Claude `model` the catalog doesn't list: the newest known one, renamed.
/// `None` when the catalog lists `model` (or it isn't a Claude model at all).
fn unlisted_claude_spec(model: &str) -> Option<rig::catalog::ModelSpec> {
    let provider = ProviderId::catalog(anthropic::PROVIDER_NAME)?;
    let catalog = Catalog::builtin();
    if !model.starts_with("claude-") || catalog.get(provider, model).is_some() {
        return None;
    }
    let mut spec = catalog.get(provider, NEWEST_KNOWN_CLAUDE)?.spec.clone();
    spec.id = model.to_string();
    spec.display_name = model.to_string();
    spec.pricing = None;
    Some(spec)
}

/// Sends a single piece of multimodal user content to the configured provider and parses
/// the response into `T` via structured extraction.
pub async fn extract<T>(config: &ProviderConfig, preamble: &str, content: UserContent) -> Result<T, String>
where
    T: JsonSchema + DeserializeOwned + Serialize + Send + Sync + 'static,
{
    extract_many(config, preamble, vec![content]).await
}

/// [`extract`] over several content blocks (e.g. labelled PDFs + a data context) sent as one
/// user message.
pub async fn extract_many<T>(config: &ProviderConfig, preamble: &str, contents: Vec<UserContent>) -> Result<T, String>
where
    T: JsonSchema + DeserializeOwned + Serialize + Send + Sync + 'static,
{
    if contents.is_empty() {
        return Err("no content to send".to_string());
    }
    let extractor = ExtractorBuilder::<T>::new(config.completion_model()?)
        .append_preamble(preamble)
        .max_tokens(MAX_OUTPUT_TOKENS)
        .build();
    let message: Message = contents.into();
    extractor.extract(message).await.map(|response| response.output).map_err(|e| e.to_string())
}

/// Free-text chat completion against the configured provider. Unlike [`extract`], the response is
/// the model's raw prose — used by the grounded tax assistant, which wants an answer, not a struct.
/// `history` holds prior turns (oldest first); `prompt` is the new user message. `preamble` is the
/// system context (instructions + the user's grounded data). No tools — the context is pre-built.
pub async fn chat(
    config: &ProviderConfig,
    preamble: &str,
    history: Vec<Message>,
    prompt: String,
) -> Result<String, String> {
    respond(config, preamble, history, Message::user(prompt)).await
}

/// One-shot free-text completion over several content blocks (PDF documents + text) sent as a
/// single user message — for agents that must read attached files, e.g. the declaration
/// mismatch analyst. Returns the model's prose.
pub async fn complete(
    config: &ProviderConfig,
    preamble: &str,
    contents: Vec<UserContent>,
) -> Result<String, String> {
    if contents.is_empty() {
        return Err("no content to send".to_string());
    }
    respond(config, preamble, Vec::new(), contents.into()).await
}

async fn respond(
    config: &ProviderConfig,
    preamble: &str,
    history: Vec<Message>,
    prompt: Message,
) -> Result<String, String> {
    let agent = AgentBuilder::new(config.completion_model()?)
        .preamble(preamble)
        .max_tokens(MAX_OUTPUT_TOKENS)
        .build();
    agent.prompt(prompt).history(history).await.map(|response| response.output()).map_err(|e| e.to_string())
}

/// Builds a base64-encoded image content block (JPEG/PNG receipt photo).
pub fn image_content(base64_data: String, media_type: ImageMediaType) -> UserContent {
    UserContent::Image(Image {
        data: DocumentSourceKind::Base64(base64_data),
        media_type: Some(media_type),
        ..Default::default()
    })
}

/// Builds a base64-encoded PDF document content block.
pub fn pdf_content(base64_data: String) -> UserContent {
    UserContent::Document(DocumentContent {
        data: DocumentSourceKind::Base64(base64_data).into(),
        media_type: Some(DocumentMediaType::PDF),
        ..Default::default()
    })
}

/// Builds a plain text content block — used for extraction calls that synthesize from already-
/// extracted text (e.g. combining several documents' summaries) rather than reading a file.
pub fn text_content(text: String) -> UserContent {
    UserContent::text(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_parse_accepts_known_names_and_rejects_others() {
        assert_eq!(Provider::parse("anthropic"), Ok(Provider::Anthropic));
        assert_eq!(Provider::parse("openai"), Ok(Provider::OpenAi));
        assert_eq!(Provider::parse("openrouter"), Ok(Provider::OpenRouter));
        assert!(Provider::parse("bogus").is_err());
    }

    #[test]
    fn model_or_prefers_configured_model_then_falls_back_to_default() {
        let cfg = |model: Option<&str>| ProviderConfig {
            provider: Provider::Anthropic,
            api_key: "k".into(),
            model: model.map(str::to_string),
        };
        assert_eq!(cfg(Some("claude-opus-5")).model_or(ANTHROPIC_MODEL), "claude-opus-5");
        assert_eq!(cfg(Some("  ")).model_or(ANTHROPIC_MODEL), ANTHROPIC_MODEL);
        assert_eq!(cfg(None).model_or(ANTHROPIC_MODEL), ANTHROPIC_MODEL);
    }
}
