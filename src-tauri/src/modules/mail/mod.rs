//! 邮件 AI 助手一期：配置、客户台账、AI 代理、本地 Bridge、CfT 启动器。

pub mod ai;
pub mod bridge;
#[cfg(test)]
mod bridge_tests;
pub mod chrome;
pub mod config;
pub mod db;
pub mod export;
pub mod types;

use crate::modules::mail::types::{CustomerMailRecord, MailPromptKind};
use serde_json::Value;
use std::sync::{Arc, OnceLock};
use tauri::{AppHandle, command};

type SharedBridgeState = Arc<bridge::BridgeState>;
static BRIDGE_STATE: OnceLock<SharedBridgeState> = OnceLock::new();

pub fn setup(app: &AppHandle) -> Result<(), String> {
    config::init_config(app)?;
    db::init_db(app)?;
    let state = Arc::new(bridge::BridgeState::new(config::get_config()?.bridge.port));
    if let Err(err) = tauri::async_runtime::block_on(bridge::start_bridge(app, state.clone())) {
        if let Ok(mut status) = state.status.lock() {
            status.running = false;
            status.error = Some(err.clone());
        }
        log::warn!("mail bridge start failed: {}", err);
    }
    BRIDGE_STATE.set(state).map_err(|_| "Bridge 重复初始化".to_string())?;
    Ok(())
}

fn bridge_state() -> Result<SharedBridgeState, String> {
    BRIDGE_STATE.get().cloned().ok_or_else(|| "Bridge 尚未初始化".to_string())
}

pub fn active_bridge_port() -> u16 {
    if let Some(state) = BRIDGE_STATE.get() {
        if let Ok(status) = state.status() {
            if status.port > 0 {
                return status.port;
            }
        }
    }
    config::get_config()
        .map(|item| item.bridge.port)
        .unwrap_or(types::DEFAULT_BRIDGE_PORT)
}

#[command]
pub async fn mail_get_config() -> Result<Value, String> {
    config::public_config_value()
}

#[command]
pub async fn mail_save_config(app: AppHandle, config: Value) -> Result<Value, String> {
    config::save_config(&app, config)
}

#[command]
pub async fn mail_bridge_status() -> Result<types::BridgeStatus, String> {
    bridge_state()?.status()
}

#[command]
pub async fn mail_bridge_restart(app: AppHandle) -> Result<types::BridgeStatus, String> {
    let state = bridge_state()?;
    bridge::start_bridge(&app, state.clone()).await?;
    state.status()
}

#[command]
pub async fn mail_ai_test() -> Result<Value, String> {
    ai::test_connection().await
}

#[command(rename_all = "snake_case")]
pub async fn mail_records_query(
    email: Option<String>,
    order_no: Option<String>,
    phone: Option<String>,
    start_at: Option<i64>,
    end_at: Option<i64>,
) -> Result<Vec<CustomerMailRecord>, String> {
    db::query_records(None, email.as_deref(), order_no.as_deref(), phone.as_deref(), start_at, end_at).await
}

#[command(rename_all = "snake_case")]
pub async fn mail_record_snapshots(record_id: i64) -> Result<Vec<types::CustomerMailSnapshot>, String> {
    db::query_snapshots(record_id, None).await
}

#[command(rename_all = "snake_case")]
pub async fn mail_records_export_xlsx(
    records: Vec<CustomerMailRecord>,
    tz_offset_minutes: Option<i32>,
) -> Result<Vec<u8>, String> {
    let record_ids: Vec<i64> = records.iter().map(|item| item.id).collect();
    let snapshots = db::query_snapshots_for_records(&record_ids).await?;
    let offset = tz_offset_minutes.unwrap_or(0);
    tokio::task::spawn_blocking(move || export::build_records_xlsx(&records, &snapshots, offset))
        .await
        .map_err(|err| format!("导出 Excel 任务失败: {}", err))?
}

#[command(rename_all = "snake_case")]
pub async fn mail_queue_import_xlsx(app: AppHandle, bytes: Vec<u8>) -> Result<types::QueueImportResult, String> {
    let parsed = tokio::task::spawn_blocking(move || export::parse_import_xlsx(&bytes))
        .await
        .map_err(|err| format!("解析 Excel 任务失败: {}", err))??;
    db::import_queue_rows(&app, parsed).await
}

#[command(rename_all = "snake_case")]
pub async fn mail_queue_query(status: Option<String>) -> Result<Vec<types::CustomerMailReplyQueueItem>, String> {
    db::query_queue(None, status.as_deref()).await
}

#[command(rename_all = "snake_case")]
pub async fn mail_queue_generate(
    app: AppHandle,
    ids: Vec<i64>,
) -> Result<Vec<types::CustomerMailReplyQueueItem>, String> {
    let cfg = config::get_config()?;
    let mut results = Vec::new();
    for id in ids {
        let Some(item) = db::get_queue_item(id).await? else {
            continue;
        };
        let account_prompt = cfg
            .accounts
            .iter()
            .find(|acc| acc.id == item.account_id)
            .map(|acc| acc.reply_prompt.clone())
            .unwrap_or_default();
        let snapshots = db::query_snapshots(item.record_id, Some(&item.account_id))
            .await
            .unwrap_or_default();
        let latest_snap = snapshots.first();
        let history = db::query_records(
            Some(&item.account_id),
            Some(&item.customer_email),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap_or_default();

        let subject = latest_snap
            .and_then(|snap| snap.subject.clone())
            .or_else(|| item.source_subject.clone())
            .unwrap_or_default();
        let body_text = latest_snap
            .map(|snap| snap.body.clone())
            .unwrap_or_else(|| item.summary.clone());
        let payload = serde_json::json!({
            "subject": subject,
            "customer_email": item.customer_email,
            "customer_name": item.customer_name,
            "order_no": item.order_no,
            "body": body_text,
            "record_summary": item.summary,
            "suggested_action": item.suggested_action,
            "note": format!("业务人员指定的建议操作（请严格按此操作起草回复）：{}", item.suggested_action),
        });
        let system = format!(
            "{}\n输出字段: reply_text（发送给客户的完整回复正文，使用客户来信语言，必须明确落实 suggested_action 中的业务处理方案）, reply_lang（回复语言代码，如 en/zh/de）, reply_zh（reply_text 的完整逐段中文直译，与回复正文内容完全一致，禁止缩写或概括）。",
            account_prompt
        );
        let updated = match ai::run_reply(&system, &payload, &history).await {
            Ok(reply) => {
                db::update_queue_draft(
                    &app,
                    item.id,
                    &reply.reply_text,
                    &reply.reply_lang,
                    &reply.reply_zh,
                    "draft",
                    None,
                )
                .await?
            }
            Err(err) => {
                db::update_queue_draft(
                    &app,
                    item.id,
                    &item.reply_text,
                    &item.reply_lang,
                    &item.reply_zh,
                    "failed",
                    Some(&err),
                )
                .await?
            }
        };
        results.push(updated);
    }
    Ok(results)
}

#[command]
pub async fn mail_queue_update(
    app: AppHandle,
    input: types::QueueItemUpdateInput,
) -> Result<types::CustomerMailReplyQueueItem, String> {
    db::update_queue_item(&app, None, input).await
}

#[command(rename_all = "snake_case")]
pub async fn mail_queue_mark_ready(app: AppHandle, ids: Vec<i64>) -> Result<usize, String> {
    db::mark_queue_ready_batch(&app, &ids).await
}

#[command]
pub async fn mail_queue_delete(app: AppHandle, id: i64) -> Result<(), String> {
    db::delete_queue_item(&app, id).await
}

#[command]
pub async fn mail_record_upsert(app: AppHandle, input: types::UpsertInput) -> Result<types::UpsertResult, String> {
    let account_id = config::get_config()?.accounts.first()
        .map(|item| item.id.clone())
        .ok_or_else(|| "请先配置邮箱账号".to_string())?;
    db::upsert_record(&app, &account_id, input).await
}

#[command]
pub async fn mail_record_update(app: AppHandle, record: CustomerMailRecord) -> Result<(), String> {
    db::update_record_fields(&app, record).await
}

#[command]
pub async fn mail_record_delete(app: AppHandle, id: i64) -> Result<(), String> {
    db::delete_record(&app, id, None).await
}

#[command(rename_all = "snake_case")]
pub async fn mail_prompt_history(account_id: String, kind: MailPromptKind) -> Result<Vec<types::MailPromptHistoryItem>, String> {
    let config = config::get_config()?;
    Ok(config.prompt_history.into_iter()
        .filter(|item| item.account_id == account_id && item.kind == kind)
        .rev()
        .collect())
}

#[command(rename_all = "snake_case")]
pub async fn mail_prompt_save(app: AppHandle, account_id: String, kind: MailPromptKind, content: String) -> Result<Value, String> {
    config::save_prompt(&app, &account_id, kind, &content)
}

#[command(rename_all = "snake_case")]
pub async fn mail_prompt_restore(app: AppHandle, history_id: String) -> Result<Value, String> {
    config::restore_prompt(&app, &history_id)
}

#[command(rename_all = "snake_case")]
pub async fn mail_browser_launch(app: AppHandle, account_id: String) -> Result<String, String> {
    let account = config::get_config()?.accounts.into_iter()
        .find(|item| item.id == account_id)
        .ok_or_else(|| "账号不存在".to_string())?;
    chrome::launch_browser(&app, &account).await
}

#[command(rename_all = "snake_case")]
pub async fn mail_bind_code(account_id: String) -> Result<String, String> {
    chrome::create_bind_code(&account_id)
}

#[command]
pub async fn mail_cft_prepare(app: AppHandle) -> Result<String, String> {
    chrome::prepare_cft(&app).await.map(|item| item.to_string_lossy().to_string())
}
