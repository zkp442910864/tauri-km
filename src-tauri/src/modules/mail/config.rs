use super::types::{mask_api_key, public_config, MailAiConfig, MailAssistantConfig, MailPromptHistoryItem, MailPromptKind};
use serde_json::Value;
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Wry};
use tauri_plugin_store::StoreBuilder;

const STORE_FILE: &str = "mail_assistant.json";
const STORE_KEY: &str = "config";

type MailStore = Arc<tauri_plugin_store::Store<Wry>>;

pub struct ConfigState {
    store: MailStore,
    cache: Mutex<MailAssistantConfig>,
}

static CONFIG_STATE: OnceLock<ConfigState> = OnceLock::new();

pub fn init_config(app: &AppHandle) -> Result<(), String> {
    if CONFIG_STATE.get().is_some() {
        return Ok(());
    }
    let store = StoreBuilder::new(app, STORE_FILE)
        .build()
        .map_err(|err| format!("邮件配置初始化失败: {}", err))?;
    let config = store
        .get(STORE_KEY)
        .and_then(|value| serde_json::from_value::<MailAssistantConfig>(value).ok())
        .unwrap_or_default();
    if store.get(STORE_KEY).is_none() {
        store.set(STORE_KEY, serde_json::to_value(&config).map_err(|err| err.to_string())?);
        store.save().map_err(|err| format!("邮件配置保存失败: {}", err))?;
    }
    CONFIG_STATE
        .set(ConfigState { store, cache: Mutex::new(config), })
        .map_err(|_| "邮件配置重复初始化".to_string())?;
    Ok(())
}

pub fn get_config() -> Result<MailAssistantConfig, String> {
    state().map(|state| state.cache.lock().map(|item| item.clone()).unwrap_or_default())
}

pub fn public_config_value() -> Result<Value, String> {
    let config = get_config()?;
    serde_json::to_value(public_config(&config)).map_err(|err| err.to_string())
}

pub fn resolve_ai(next: &mut MailAiConfig, current: &MailAiConfig) -> Result<(), String> {
    next.base_url = next.base_url.trim().trim_end_matches('/').to_owned();
    next.model = next.model.trim().to_owned();
    next.api_key = next.api_key.trim().to_owned();
    if next.api_key.contains("****") {
        if next.api_key != mask_api_key(&current.api_key)
            || next.base_url != current.base_url.trim().trim_end_matches('/')
        {
            return Err("AI 地址或密钥已变更，请重新输入 API Key 或清空后继续".into());
        }
        next.api_key = current.api_key.clone();
    }
    Ok(())
}

pub fn save_config(
    app: &AppHandle,
    value: Value,
) -> Result<Value, String> {
    let mut next: MailAssistantConfig = serde_json::from_value(value).map_err(|err| format!("配置格式错误: {}", err))?;
    let state = state()?;
    let current = get_config()?;
    resolve_ai(&mut next.ai, &current.ai)?;
    if next.tencent_docs.client_secret.is_empty() || next.tencent_docs.client_secret.contains("****") {
        next.tencent_docs.client_secret = current.tencent_docs.client_secret;
    }
    if next.tencent_docs.access_token.is_empty() || next.tencent_docs.access_token.contains("****") {
        next.tencent_docs.access_token = current.tencent_docs.access_token;
    }
    if next.tencent_docs.folder_id.trim().is_empty() {
        next.tencent_docs.folder_id = "/".to_string();
    } else {
        next.tencent_docs.folder_id = next.tencent_docs.folder_id.trim().to_string();
    }
    next.tencent_docs.client_id = next.tencent_docs.client_id.trim().to_string();
    next.tencent_docs.open_id = next.tencent_docs.open_id.trim().to_string();
    let current_passwords: std::collections::HashMap<&str, &str> = current
        .accounts
        .iter()
        .map(|item| (item.id.as_str(), item.password.as_str()))
        .collect();
    for account in &mut next.accounts {
        if account.password.is_empty() || account.password.contains("****") {
            if let Some(existing) = current_passwords.get(account.id.as_str()) {
                account.password = (*existing).to_string();
            }
        }
    }
    if next.prompt_history.is_empty() {
        next.prompt_history = current.prompt_history;
    }
    let account_ids: std::collections::HashSet<&str> = next.accounts.iter().map(|item| item.id.as_str()).collect();
    next.bind_tokens = current
        .bind_tokens
        .into_iter()
        .filter(|(_, account_id)| account_ids.contains(account_id.as_str()))
        .collect();
    let json = serde_json::to_value(&next).map_err(|err| err.to_string())?;
    state.store.set(STORE_KEY, json);
    state.store.save().map_err(|err| format!("邮件配置保存失败: {}", err))?;
    state.cache.lock().map_err(|err| err.to_string())?.clone_from(&next);
    let _ = app.emit("mail://config-changed", ());
    Ok(serde_json::to_value(public_config(&next)).map_err(|err| err.to_string())?)
}

pub fn save_bind_token(token: &str, account_id: &str) -> Result<(), String> {
    let state = state()?;
    let mut config = get_config()?;
    config.bind_tokens.insert(token.to_string(), account_id.to_string());
    let json = serde_json::to_value(&config).map_err(|err| err.to_string())?;
    state.store.set(STORE_KEY, json);
    state.store.save().map_err(|err| format!("绑定令牌保存失败: {}", err))?;
    *state.cache.lock().map_err(|err| err.to_string())? = config;
    Ok(())
}

pub fn save_prompt(
    app: &AppHandle,
    account_id: &str,
    kind: MailPromptKind,
    content: &str,
) -> Result<Value, String> {
    let state = state()?;
    let mut config = get_config()?;
    let account = config
        .accounts
        .iter_mut()
        .find(|item| item.id == account_id)
        .ok_or_else(|| "账号不存在".to_string())?;
    match kind {
        MailPromptKind::Reply => account.reply_prompt = content.to_string(),
        MailPromptKind::Extract => account.extract_prompt = content.to_string(),
        MailPromptKind::Optimize => {}
    }
    config.prompt_history.push(MailPromptHistoryItem {
        id: format!("prompt-{}", now_ms()),
        account_id: account_id.to_string(),
        kind: kind.clone(),
        content: content.to_string(),
        created_at: now_ms(),
    });
    trim_history(&mut config.prompt_history, account_id, &kind);
    let json = serde_json::to_value(&config).map_err(|err| err.to_string())?;
    state.store.set(STORE_KEY, json);
    state.store.save().map_err(|err| format!("邮件配置保存失败: {}", err))?;
    *state.cache.lock().map_err(|err| err.to_string())? = config;
    let _ = app.emit("mail://config-changed", ());
    Ok(public_config_value()?)
}

pub fn restore_prompt(app: &AppHandle, history_id: &str) -> Result<Value, String> {
    let config = get_config()?;
    let item = config
        .prompt_history
        .iter()
        .find(|item| item.id == history_id)
        .cloned()
        .ok_or_else(|| "提示词版本不存在".to_string())?;
    save_prompt(app, &item.account_id, item.kind, &item.content)
}

fn state() -> Result<&'static ConfigState, String> {
    CONFIG_STATE.get().ok_or_else(|| "邮件配置尚未初始化".to_string())
}

fn trim_history(history: &mut Vec<MailPromptHistoryItem>, account_id: &str, kind: &MailPromptKind) {
    let keys: Vec<String> = history
        .iter()
        .filter(|item| item.account_id == account_id && item.kind == *kind)
        .rev()
        .skip(50)
        .map(|item| item.id.clone())
        .collect();
    history.retain(|item| !keys.contains(&item.id));
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|item| item.as_millis() as i64)
        .unwrap_or_default()
}
