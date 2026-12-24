use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const EXTENSION_ORIGIN: &str = "chrome-extension://iepbmjgkggdlghbiicpaaaeldfonjged";
pub const DEFAULT_BRIDGE_PORT: u16 = 17800;
pub const DEFAULT_MAIL_URL: &str = "https://qiye.aliyun.com/alimail/auth/login";
pub const JSON_OUTPUT_RULES: &str = "仅输出一个 JSON 对象，不要输出 Markdown 或解释文字。";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct MailAiConfig {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub timeout_ms: u64,
    pub temperature: f64,
    pub json_mode: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteDebugging {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_debug_port")]
    pub port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MailAccount {
    pub id: String,
    pub name: String,
    pub email: String,
    #[serde(default)]
    pub password: String,
    #[serde(default = "default_mail_url")]
    pub mail_url: String,
    #[serde(default)]
    pub profile_dir: String,
    #[serde(default)]
    pub chrome_path: String,
    #[serde(default)]
    pub keywords: Vec<String>,
    #[serde(default)]
    pub reply_prompt: String,
    #[serde(default)]
    pub extract_prompt: String,
    #[serde(default)]
    pub remote_debugging: RemoteDebugging,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MailPromptKind {
    Reply,
    Extract,
    Optimize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MailPromptHistoryItem {
    pub id: String,
    pub account_id: String,
    pub kind: MailPromptKind,
    pub content: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MailAssistantConfig {
    pub ai: MailAiConfig,
    pub bridge: MailBridgeConfig,
    #[serde(default)]
    pub tencent_docs: TencentDocsConfig,
    #[serde(default)]
    pub cft_path: String,
    #[serde(default = "default_system_senders")]
    pub system_senders: Vec<String>,
    #[serde(default)]
    pub selectors: HashMap<String, String>,
    #[serde(default)]
    pub accounts: Vec<MailAccount>,
    #[serde(default)]
    pub prompt_history: Vec<MailPromptHistoryItem>,
    #[serde(default)]
    pub bind_tokens: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MailBridgeConfig {
    #[serde(default = "default_bridge_port")]
    pub port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct TencentDocsConfig {
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub client_secret: String,
    #[serde(default)]
    pub access_token: String,
    #[serde(default)]
    pub open_id: String,
    #[serde(default = "default_tencent_folder_id")]
    pub folder_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TencentDocSyncRecord {
    pub id: i64,
    pub date_key: String,
    pub file_id: String,
    pub file_name: String,
    pub doc_url: String,
    pub record_count: i64,
    pub exported_at: i64,
    pub last_imported_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TencentDocsTestResult {
    pub ok: bool,
    pub folder_id: String,
    pub item_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomerMailRecord {
    pub id: i64,
    pub account_id: String,
    pub customer_email: String,
    pub customer_name: Option<String>,
    pub order_no: Option<String>,
    pub phone: Option<String>,
    pub address: Option<String>,
    pub summary: String,
    pub source_subject: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomerMailSnapshot {
    pub id: i64,
    pub record_id: i64,
    pub account_id: String,
    pub customer_email: String,
    pub subject: Option<String>,
    pub sender: Option<String>,
    pub body: String,
    pub extracted_json: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MailAttachment {
    pub name: String,
    #[serde(default)]
    pub url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct MailFieldConflict {
    pub field: String,
    pub old_value: String,
    pub new_value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpsertResult {
    pub action: String,
    pub record: CustomerMailRecord,
    pub conflicts: Vec<MailFieldConflict>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct UpsertInput {
    #[serde(default)]
    pub target_id: Option<i64>,
    pub customer_email: String,
    pub summary: String,
    #[serde(default)]
    pub customer_name: Option<String>,
    #[serde(default)]
    pub order_no: Option<String>,
    #[serde(default)]
    pub phone: Option<String>,
    #[serde(default)]
    pub address: Option<String>,
    #[serde(default)]
    pub source_subject: Option<String>,
    #[serde(default)]
    pub overwrite_fields: Vec<String>,
    #[serde(default)]
    pub append_summary: bool,
    #[serde(default)]
    pub snapshot_subject: Option<String>,
    #[serde(default)]
    pub snapshot_sender: Option<String>,
    #[serde(default)]
    pub snapshot_body: Option<String>,
    pub snapshot_url: Option<String>,
    #[serde(default)]
    pub snapshot_attachments: Option<Vec<MailAttachment>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BridgeStatus {
    pub running: bool,
    pub port: u16,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MailBridgeContext {
    pub account_id: String,
    pub account_name: String,
    pub account_email: String,
    pub mail_url: String,
    pub keywords: Vec<String>,
    pub reply_prompt: String,
    pub extract_prompt: String,
    pub system_senders: Vec<String>,
    pub selectors: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BindResult {
    pub account_id: String,
    pub account_name: String,
    pub token: String,
    pub port: u16,
    pub mail_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomerMailReplyQueueItem {
    #[serde(default)]
    pub mail_url: Option<String>,
    pub id: i64,
    pub record_id: i64,
    pub account_id: String,
    pub customer_email: String,
    pub customer_name: Option<String>,
    pub order_no: Option<String>,
    pub source_subject: Option<String>,
    pub summary: String,
    pub suggested_action: String,
    pub reply_text: String,
    pub reply_lang: String,
    pub reply_zh: String,
    pub status: String,
    pub error_message: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub sent_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueueImportResult {
    pub imported: usize,
    pub updated: usize,
    pub skipped_empty_action: usize,
    pub unmatched: Vec<String>,
    pub items: Vec<CustomerMailReplyQueueItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueueItemUpdateInput {
    pub id: i64,
    #[serde(default)]
    pub suggested_action: Option<String>,
    #[serde(default)]
    pub reply_text: Option<String>,
    #[serde(default)]
    pub reply_zh: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
}

impl Default for RemoteDebugging {
    fn default() -> Self {
        Self { enabled: false, port: default_debug_port(), }
    }
}

impl Default for TencentDocsConfig {
    fn default() -> Self {
        Self {
            client_id: String::new(),
            client_secret: String::new(),
            access_token: String::new(),
            open_id: String::new(),
            folder_id: default_tencent_folder_id(),
        }
    }
}

impl Default for MailAssistantConfig {
    fn default() -> Self {
        Self {
            ai: MailAiConfig {
                base_url: "https://api.openai.com/v1".to_string(),
                api_key: String::new(),
                model: "gpt-4o-mini".to_string(),
                timeout_ms: 60_000,
                temperature: 0.3,
                json_mode: true,
            },
            bridge: MailBridgeConfig { port: default_bridge_port(), },
            tencent_docs: TencentDocsConfig::default(),
            cft_path: String::new(),
            system_senders: default_system_senders(),
            selectors: HashMap::new(),
            accounts: Vec::new(),
            prompt_history: Vec::new(),
            bind_tokens: HashMap::new(),
        }
    }
}

fn default_tencent_folder_id() -> String {
    "/".to_string()
}

fn default_bridge_port() -> u16 {
    DEFAULT_BRIDGE_PORT
}

fn default_debug_port() -> u16 {
    9222
}

fn default_mail_url() -> String {
    DEFAULT_MAIL_URL.to_string()
}

fn default_system_senders() -> Vec<String> {
    vec!["mailer@shopify.com".to_string()]
}

pub fn normalize_email(value: &str) -> String {
    value.trim().to_lowercase()
}

pub fn normalize_optional(value: Option<&str>) -> Option<String> {
    value
        .map(|item| item.trim().to_string())
        .filter(|item| !item.is_empty())
}

pub fn normalize_attachment_url(url: Option<&str>) -> Option<String> {
    let trimmed = url?.trim();
    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        Some(trimmed.to_string())
    } else {
        None
    }
}

pub fn normalize_attachments(items: Option<&[MailAttachment]>) -> Vec<MailAttachment> {
    let Some(items) = items else {
        return Vec::new();
    };
    let mut out: Vec<MailAttachment> = Vec::new();
    for item in items {
        let url = normalize_attachment_url(item.url.as_deref());
        let raw_name = item.name.trim();
        let name = if raw_name.is_empty() {
            url.clone().unwrap_or_default()
        } else {
            raw_name.to_string()
        };
        if name.is_empty() && url.is_none() {
            continue;
        }
        if let Some(existing) = out.iter_mut().find(|prev| match (&prev.url, &url) {
            (Some(a), Some(b)) => a == b,
            (None, None) => prev.name == name,
            _ => false,
        }) {
            if existing.name.is_empty() && !name.is_empty() {
                existing.name = name;
            }
            continue;
        }
        out.push(MailAttachment { name, url });
    }
    out
}

pub fn parse_snapshot_attachments(extracted_json: &str) -> Vec<MailAttachment> {
    let parsed = serde_json::from_str::<serde_json::Value>(extracted_json).ok();
    let raw_items = parsed
        .as_ref()
        .and_then(|value| value.get("attachments"))
        .cloned()
        .and_then(|value| serde_json::from_value::<Vec<MailAttachment>>(value).ok());
    normalize_attachments(raw_items.as_deref())
}

pub fn validate_record(input: &UpsertInput) -> Result<(), String> {
    let email = normalize_email(&input.customer_email);
    let parts: Vec<&str> = email.split('@').collect();
    if parts.len() != 2 || parts[0].is_empty() || !parts[1].contains('.') || email.contains(' ') {
        return Err("客户邮箱格式不正确".into());
    }
    if input.summary.trim().is_empty() {
        return Err("客户摘要不能为空".into());
    }
    if let Some(order_no) = normalize_optional(input.order_no.as_deref()) {
        if order_no.chars().count() < 5 {
            return Err("订单号长度至少 5 位".into());
        }
    }
    if let Some(phone) = normalize_optional(input.phone.as_deref()) {
        let digits = phone.chars().filter(|ch| ch.is_ascii_digit()).count();
        let allowed = phone.chars().enumerate().all(|(index, ch)| {
            ch.is_ascii_digit()
                || ch.is_whitespace()
                || ch == '-'
                || ch == '('
                || ch == ')'
                || ch == '.'
                || (index == 0 && ch == '+')
        });
        if phone.chars().count() > 20 || !allowed || digits < 7 {
            return Err("联系电话格式不正确或数字不足 7 位".into());
        }
    }
    Ok(())
}

pub fn mask_api_key(key: &str) -> String {
    if key.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = key.chars().collect();
    if chars.len() <= 8 {
        return "****".to_string();
    }
    format!("{}****{}", chars[..4].iter().collect::<String>(), chars[chars.len() - 4..].iter().collect::<String>())
}

pub fn public_config(config: &MailAssistantConfig) -> MailAssistantConfig {
    let mut result = config.clone();
    result.ai.api_key = mask_api_key(&config.ai.api_key);
    result.tencent_docs.client_secret = mask_api_key(&config.tencent_docs.client_secret);
    result.tencent_docs.access_token = mask_api_key(&config.tencent_docs.access_token);
    for account in &mut result.accounts {
        if !account.password.is_empty() {
            account.password = "********".to_string();
        }
    }
    result.bind_tokens.clear();
    result
}
