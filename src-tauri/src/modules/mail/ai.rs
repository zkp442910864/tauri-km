use super::config::get_config;
use super::types::{JSON_OUTPUT_RULES, MailAiConfig};
use serde_json::{Map, Value};
use std::time::{Duration, Instant};

const MAX_CONTEXT_CHARS: usize = 12_000;

#[derive(Debug, Clone)]
pub struct AiReplyResult {
    pub reply_text: String,
    pub reply_lang: String,
    pub reply_zh: String,
    pub summary_zh: String,
}

pub fn truncate_context(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= MAX_CONTEXT_CHARS {
        return text.to_string();
    }
    let tail: String = chars[chars.len() - MAX_CONTEXT_CHARS..].iter().collect();
    format!("[前文已截断]\n{}", tail)
}

fn strip_quote_prefix(line: &str) -> &str {
    let mut current = line.trim_start();
    while let Some(rest) = current.strip_prefix('>') {
        current = rest.trim_start();
    }
    current.trim()
}

fn extract_label_value(normalized: &str) -> Option<(String, &str)> {
    let (label, rest) = normalized
        .split_once(':')
        .or_else(|| normalized.split_once('：'))?;
    let key = label.trim().trim_start_matches(['•', '-', '*', '·', ' ']).trim().to_ascii_lowercase();
    if key.is_empty() {
        return None;
    }
    Some((key, rest.trim()))
}

fn is_contact_form_phone_label(key: &str) -> bool {
    matches!(key, "phone number" | "phone" | "telephone" | "mobile" | "联系电话" | "电话" | "手机号")
}

fn is_contact_form_end_label(key: &str) -> bool {
    matches!(key, "comment" | "message" | "body" | "内容" | "留言" | "问题描述")
}

fn is_contact_form_other_label(key: &str) -> bool {
    matches!(key, "country code" | "name" | "email" | "e-mail" | "subject" | "姓名" | "邮箱" | "主题")
}

pub fn strip_contact_form_phone(body: &str) -> String {
    let mut out = Vec::new();
    let mut in_contact_form = false;
    let mut skip_next_value = false;

    for line in body.lines() {
        let normalized = strip_quote_prefix(line);
        let lower = normalized.to_ascii_lowercase();

        if !in_contact_form {
            if lower.contains("contact form") || lower.starts_with("country code:") || lower.starts_with("country code：") {
                in_contact_form = true;
            }
            out.push(line);
            continue;
        }

        if skip_next_value {
            if normalized.is_empty() {
                continue;
            }
            if let Some((key, _)) = extract_label_value(normalized) {
                if is_contact_form_end_label(&key) {
                    skip_next_value = false;
                    in_contact_form = false;
                    out.push(line);
                    continue;
                }
                if is_contact_form_other_label(&key) {
                    skip_next_value = false;
                    out.push(line);
                    continue;
                }
            }
            skip_next_value = false;
            continue;
        }

        if let Some((key, value)) = extract_label_value(normalized) {
            if is_contact_form_end_label(&key) {
                in_contact_form = false;
                out.push(line);
                continue;
            }
            if is_contact_form_phone_label(&key) {
                if value.is_empty() {
                    skip_next_value = true;
                }
                continue;
            }
        }

        out.push(line);
    }

    out.join("\n")
}

pub fn extract_json_block(text: &str) -> Option<Value> {
    if let Ok(value) = serde_json::from_str::<Value>(text.trim()) {
        return Some(value);
    }
    let start = text.find('{')?;
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    for (offset, ch) in text[start..].char_indices() {
        if in_string {
            if escaped { escaped = false; }
            else if ch == '\\' { escaped = true; }
            else if ch == '"' { in_string = false; }
            continue;
        }
        if ch == '"' { in_string = true; }
        else if ch == '{' { depth += 1; }
        else if ch == '}' {
            depth -= 1;
            if depth == 0 {
                let end = start + offset + ch.len_utf8();
                return serde_json::from_str(&text[start..end]).ok();
            }
        }
    }
    None
}

pub async fn chat_json(system_prompt: &str, user_payload: &Value) -> Result<Value, String> {
    let config = get_config()?.ai;
    let body = build_body(&config, system_prompt, user_payload);
    let mut last_error = String::new();
    for attempt in 0..2 {
        match request_chat(&config, &body).await {
            Ok(text) => {
                if let Some(value) = extract_json_block(&text) {
                    return Ok(value);
                }
                last_error = "模型输出无法解析为 JSON".to_string();
            }
            Err(err) => last_error = err,
        }
        if attempt == 0 {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }
    Err(last_error)
}

fn build_body(config: &MailAiConfig, system_prompt: &str, user_payload: &Value) -> Value {
    let mut body = Map::new();
    body.insert("model".into(), Value::String(config.model.clone()));
    body.insert("temperature".into(), serde_json::json!(config.temperature));
    body.insert("messages".into(), serde_json::json!([
        { "role": "system", "content": format!("{}\n{}", system_prompt, JSON_OUTPUT_RULES) },
        { "role": "user", "content": user_payload.to_string() },
    ]));
    if config.json_mode {
        body.insert("response_format".into(), serde_json::json!({ "type": "json_object" }));
    }
    Value::Object(body)
}

async fn request_chat(config: &MailAiConfig, body: &Value) -> Result<String, String> {
    let base = config.base_url.trim_end_matches('/');
    let url = format!("{}/chat/completions", base);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(config.timeout_ms.max(1_000)))
        .build()
        .map_err(|err| format!("AI 客户端创建失败: {}", err))?;
    let start = Instant::now();
    let response = client
        .post(&url)
        .bearer_auth(&config.api_key)
        .json(body)
        .send()
        .await
        .map_err(|err| format!("AI 请求失败: {}", err))?;
    let status = response.status();
    let text = response.text().await.map_err(|err| format!("AI 响应读取失败: {}", err))?;
    log::info!("mail ai status={} model={} elapsed_ms={}", status, config.model, start.elapsed().as_millis());
    if !status.is_success() {
        return Err(format!("AI 服务返回状态码 {}", status.as_u16()));
    }
    let json: Value = serde_json::from_str(&text).map_err(|_| "AI 响应不是合法 JSON".to_string())?;
    let content = json["choices"][0]["message"]["content"]
        .as_str()
        .ok_or_else(|| "AI 响应缺少内容".to_string())?;
    Ok(content.to_string())
}

pub async fn run_reply(system_prompt: &str, payload: &Value, history: &[super::types::CustomerMailRecord]) -> Result<AiReplyResult, String> {
    let mut data = payload.clone();
    data["customer_history"] = serde_json::json!(history);
    let mut map = Map::new();
    map.insert("context".into(), Value::String(truncate_context(&data.to_string())));
    let value = chat_json(system_prompt, &Value::Object(map)).await?;
    let reply_zh = value["reply_zh"]
        .as_str()
        .or_else(|| value["summary_zh"].as_str())
        .unwrap_or_default()
        .to_string();
    Ok(AiReplyResult {
        reply_text: value["reply_text"].as_str().unwrap_or_default().to_string(),
        reply_lang: value["reply_lang"].as_str().unwrap_or("en").to_string(),
        reply_zh: reply_zh.clone(),
        summary_zh: reply_zh,
    })
}

pub async fn test_connection() -> Result<Value, String> {
    let config = get_config()?.ai;
    if config.api_key.is_empty() {
        return Err("请先配置 API Key".into());
    }
    let payload = serde_json::json!({ "ping": true });
    let value = chat_json("健康检查。输出 {\"ok\":true}。", &payload).await?;
    Ok(serde_json::json!({ "ok": true, "model": config.model, "response": value }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_first_json_block() {
        let text = "前言 {\"a\": 1, \"nested\": {\"x\": \"}\"}} 后文";
        assert_eq!(extract_json_block(text).unwrap()["a"], 1);
        assert!(extract_json_block("没有 JSON").is_none());
    }

    #[test]
    fn truncates_to_latest_content() {
        let text = "a".repeat(13_000) + "最新邮件";
        let result = truncate_context(&text);
        assert!(result.chars().count() <= MAX_CONTEXT_CHARS + 20);
        assert!(result.ends_with("最新邮件"));
    }

    #[test]
    fn strips_phone_only_inside_initial_contact_form() {
        let mail = "\
Hi,\n\
My phone is 360-712-5894.\n\
\n\
On Sun, Nov 8, 2026 wrote:\n\
• Phone: 360-712-5894\n\
\n\
> You received a new message from your online store's contact form.\n\
> Country Code:\n\
> US\n\
> Name:\n\
> Jorden\n\
> Email:\n\
> jordendnelson@gmail.com\n\
> Phone Number:\n\
> 13607125894\n\
> Comment:\n\
> My mouse broke";
        let cleaned = strip_contact_form_phone(mail);
        assert!(cleaned.contains("360-712-5894"));
        assert!(!cleaned.contains("13607125894"));
        assert!(cleaned.contains("My mouse broke"));
        assert!(cleaned.contains("jordendnelson@gmail.com"));
    }

    #[test]
    fn strips_single_line_and_blank_contact_form_phone() {
        let single_line = "You received a new message from your online store's contact form.\nPhone Number: 08050880374\nComment:\nCall me at 555-0100";
        let cleaned_single = strip_contact_form_phone(single_line);
        assert!(!cleaned_single.contains("08050880374"));
        assert!(cleaned_single.contains("Call me at 555-0100"));

        let blank_phone = "You received a new message from your online store's contact form.\nPhone Number:\n\nComment:\nHello";
        let cleaned_blank = strip_contact_form_phone(blank_phone);
        assert!(cleaned_blank.contains("Comment:"));
        assert!(cleaned_blank.contains("Hello"));
    }
}
