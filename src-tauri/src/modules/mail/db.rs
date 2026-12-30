use super::config::now_ms;
use super::export::ParsedImportXlsx;
use super::types::{
    normalize_attachments, normalize_email, normalize_optional, parse_snapshot_attachments,
    validate_record, CustomerMailRecord, CustomerMailReplyQueueItem, CustomerMailSnapshot,
    MailFieldConflict, QueueImportResult, QueueItemUpdateInput, TencentDocSyncRecord,
    UpsertInput, UpsertResult,
};
use sqlx::{sqlite::SqlitePoolOptions, Row, SqlitePool};
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, Manager};

static POOL: OnceLock<SqlitePool> = OnceLock::new();

pub fn init_db(app: &AppHandle) -> Result<(), String> {
    if POOL.get().is_some() {
        return Ok(());
    }
    let dir = app.path().app_config_dir().map_err(|err| err.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    let url = format!("sqlite:{}", dir.join("shopify_data.db").to_string_lossy());
    let pool = tauri::async_runtime::block_on(async {
        let pool = SqlitePoolOptions::new()
            .max_connections(5)
            .connect(&url)
            .await
            .map_err(|err| err.to_string())?;
        sqlx::query("PRAGMA journal_mode = WAL;")
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
        sqlx::query("PRAGMA busy_timeout = 5000;")
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS customer_mail_records (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                account_id TEXT NOT NULL,
                customer_email TEXT NOT NULL,
                customer_name TEXT,
                order_no TEXT,
                phone TEXT,
                address TEXT,
                summary TEXT NOT NULL,
                source_subject TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )",
        )
        .execute(&pool)
        .await
        .map_err(|err| err.to_string())?;
        sqlx::query("CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_order_unique ON customer_mail_records(account_id, customer_email, order_no) WHERE order_no IS NOT NULL")
            .execute(&pool).await.map_err(|err| err.to_string())?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_customer_email ON customer_mail_records(account_id, customer_email)")
            .execute(&pool).await.map_err(|err| err.to_string())?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_customer_order_no ON customer_mail_records(order_no)")
            .execute(&pool).await.map_err(|err| err.to_string())?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_customer_phone ON customer_mail_records(phone)")
            .execute(&pool).await.map_err(|err| err.to_string())?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS customer_mail_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                record_id INTEGER NOT NULL,
                account_id TEXT NOT NULL,
                customer_email TEXT NOT NULL,
                subject TEXT,
                sender TEXT,
                body TEXT NOT NULL,
                extracted_json TEXT NOT NULL,
                created_at INTEGER NOT NULL
            )",
        )
        .execute(&pool)
        .await
        .map_err(|err| err.to_string())?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_mail_snapshots_record_id ON customer_mail_snapshots(record_id, created_at DESC)")
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS customer_mail_reply_queue (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                record_id INTEGER NOT NULL,
                account_id TEXT NOT NULL,
                customer_email TEXT NOT NULL,
                customer_name TEXT,
                order_no TEXT,
                source_subject TEXT,
                summary TEXT NOT NULL,
                suggested_action TEXT NOT NULL,
                reply_text TEXT NOT NULL DEFAULT '',
                reply_lang TEXT NOT NULL DEFAULT 'en',
                reply_zh TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'pending',
                error_message TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                sent_at INTEGER
            )",
        )
        .execute(&pool)
        .await
        .map_err(|err| err.to_string())?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_mail_reply_queue_account_status ON customer_mail_reply_queue(account_id, status, updated_at DESC)")
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_mail_reply_queue_record_id ON customer_mail_reply_queue(record_id)")
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS mail_tencent_doc_sync (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                date_key TEXT NOT NULL UNIQUE,
                file_id TEXT NOT NULL,
                file_name TEXT NOT NULL,
                doc_url TEXT NOT NULL,
                record_count INTEGER NOT NULL DEFAULT 0,
                exported_at INTEGER NOT NULL,
                last_imported_at INTEGER
            )",
        )
        .execute(&pool)
        .await
        .map_err(|err| err.to_string())?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_mail_tencent_doc_sync_date ON mail_tencent_doc_sync(date_key DESC)")
            .execute(&pool)
            .await
            .map_err(|err| err.to_string())?;
        let has_url: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM pragma_table_info('customer_mail_reply_queue') WHERE name='mail_url'")
            .fetch_one(&pool).await.map_err(|err| err.to_string())?;
        if has_url == 0 {
            sqlx::query("ALTER TABLE customer_mail_reply_queue ADD COLUMN mail_url TEXT")
                .execute(&pool).await.map_err(|err| err.to_string())?;
        }
        Ok::<SqlitePool, String>(pool)
    })?;
    POOL.set(pool).map_err(|_| "客户台账重复初始化".to_string())?;
    Ok(())
}

fn pool() -> Result<&'static SqlitePool, String> {
    POOL.get().ok_or_else(|| "客户台账尚未初始化".to_string())
}

pub async fn upsert_record(app: &AppHandle, account_id: &str, input: UpsertInput) -> Result<UpsertResult, String> {
    let result = upsert_in_pool(pool()?, account_id, input).await?;
    let _ = app.emit("mail://records-changed", ());
    Ok(result)
}

async fn upsert_in_pool(db: &SqlitePool, account_id: &str, input: UpsertInput) -> Result<UpsertResult, String> {
    validate_record(&input)?;
    let email = normalize_email(&input.customer_email);
    let order_no = normalize_optional(input.order_no.as_deref());
    let existing = find_target(db, account_id, &email, order_no.as_deref(), input.target_id).await?;
    let now = now_ms();
    let result = match existing {
        Some(record) => {
            let conflicts = collect_conflicts(&record, &input, order_no.as_deref());
            let merged = merge_fields(record, &input, order_no, now)?;
            update_record(db, &merged).await?;
            UpsertResult { action: "update".into(), record: merged, conflicts, }
        }
        None => {
            let record = CustomerMailRecord {
                id: 0,
                account_id: account_id.to_string(),
                customer_email: email,
                customer_name: normalize_optional(input.customer_name.as_deref()),
                order_no,
                phone: normalize_optional(input.phone.as_deref()),
                address: normalize_optional(input.address.as_deref()),
                summary: input.summary.trim().to_string(),
                source_subject: normalize_optional(input.source_subject.as_deref()),
                created_at: now,
                updated_at: now,
            };
            let id = insert_record(db, &record).await?;
            UpsertResult { action: "insert".into(), record: CustomerMailRecord { id, ..record }, conflicts: Vec::new(), }
        }
    };
    save_snapshot_if_present(db, &result.record, &input, now).await?;
    Ok(result)
}

async fn save_snapshot_if_present(
    db: &SqlitePool,
    record: &CustomerMailRecord,
    input: &UpsertInput,
    now: i64,
) -> Result<(), String> {
    let attachments = normalize_attachments(input.snapshot_attachments.as_deref());
    let body_opt = normalize_optional(input.snapshot_body.as_deref());
    if body_opt.is_none() && attachments.is_empty() {
        return Ok(());
    }
    let body = body_opt.unwrap_or_default();
    let subject = normalize_optional(input.snapshot_subject.as_deref())
        .or_else(|| record.source_subject.clone());
    let sender = normalize_optional(input.snapshot_sender.as_deref());
    let mail_url = input.snapshot_url.as_deref().filter(|url| url.starts_with("https://qiye.aliyun.com/alimail/"));
    let extracted_json = serde_json::json!({
        "mail_url": mail_url,
        "customer_email": record.customer_email,
        "customer_name": record.customer_name,
        "order_no": record.order_no,
        "phone": record.phone,
        "address": record.address,
        "summary": record.summary,
        "source_subject": record.source_subject,
        "attachments": attachments,
    })
    .to_string();
    let latest = sqlx::query(
        "SELECT id, subject, body, extracted_json FROM customer_mail_snapshots WHERE record_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .bind(record.id)
    .fetch_optional(db)
    .await
    .map_err(|err| format!("查询邮件快照失败: {}", err))?;
    if let Some(row) = latest {
        let prev_id: i64 = row.get("id");
        let prev_subject: Option<String> = row.get("subject");
        let prev_body: String = row.get("body");
        let prev_extracted_json: String = row.get("extracted_json");
        let prev_mail_url = serde_json::from_str::<serde_json::Value>(&prev_extracted_json)
            .ok()
            .and_then(|value| value.get("mail_url").and_then(|item| item.as_str()).map(|s| s.to_string()));
        let prev_attachments = parse_snapshot_attachments(&prev_extracted_json);
        if prev_subject == subject
            && prev_body == body
            && prev_mail_url.as_deref() == mail_url
            && prev_attachments == attachments
        {
            sqlx::query("UPDATE customer_mail_snapshots SET sender = ?, extracted_json = ?, created_at = ? WHERE id = ?")
                .bind(&sender)
                .bind(&extracted_json)
                .bind(now)
                .bind(prev_id)
                .execute(db)
                .await
                .map_err(|err| format!("更新邮件快照失败: {}", err))?;
            return Ok(());
        }
    }
    sqlx::query(
        "INSERT INTO customer_mail_snapshots (record_id, account_id, customer_email, subject, sender, body, extracted_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(record.id)
    .bind(&record.account_id)
    .bind(&record.customer_email)
    .bind(&subject)
    .bind(&sender)
    .bind(&body)
    .bind(&extracted_json)
    .bind(now)
    .execute(db)
    .await
    .map_err(|err| format!("保存邮件快照失败: {}", err))?;
    Ok(())
}

pub async fn query_snapshots(record_id: i64, account_id: Option<&str>) -> Result<Vec<CustomerMailSnapshot>, String> {
    query_snapshots_in_pool(pool()?, record_id, account_id).await
}

async fn query_snapshots_in_pool(
    db: &SqlitePool,
    record_id: i64,
    account_id: Option<&str>,
) -> Result<Vec<CustomerMailSnapshot>, String> {
    let rows = if let Some(acc) = account_id {
        sqlx::query(
            "SELECT * FROM customer_mail_snapshots WHERE record_id = ? AND account_id = ? ORDER BY created_at DESC, id DESC",
        )
        .bind(record_id)
        .bind(acc)
        .fetch_all(db)
        .await
        .map_err(|err| err.to_string())?
    } else {
        sqlx::query(
            "SELECT * FROM customer_mail_snapshots WHERE record_id = ? ORDER BY created_at DESC, id DESC",
        )
        .bind(record_id)
        .fetch_all(db)
        .await
        .map_err(|err| err.to_string())?
    };
    Ok(rows.iter().map(map_snapshot_row).collect())
}

pub async fn query_snapshots_for_records(record_ids: &[i64]) -> Result<Vec<CustomerMailSnapshot>, String> {
    if record_ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = std::iter::repeat("?").take(record_ids.len()).collect::<Vec<_>>().join(", ");
    let sql = format!(
        "SELECT * FROM customer_mail_snapshots WHERE record_id IN ({}) ORDER BY record_id ASC, created_at DESC, id DESC",
        placeholders
    );
    let mut query = sqlx::query(&sql);
    for id in record_ids {
        query = query.bind(id);
    }
    let rows = query.fetch_all(pool()?).await.map_err(|err| err.to_string())?;
    Ok(rows.iter().map(map_snapshot_row).collect())
}

async fn find_target(
    db: &SqlitePool,
    account_id: &str,
    email: &str,
    order_no: Option<&str>,
    target_id: Option<i64>,
) -> Result<Option<CustomerMailRecord>, String> {
    if let Some(id) = target_id {
        let row = sqlx::query("SELECT * FROM customer_mail_records WHERE id = ? AND account_id = ?")
            .bind(id)
            .bind(account_id)
            .fetch_optional(db)
            .await
            .map_err(|err| err.to_string())?;
        return Ok(row.as_ref().map(map_row));
    }
    if let Some(order) = order_no {
        let row = sqlx::query("SELECT * FROM customer_mail_records WHERE account_id = ? AND customer_email = ? AND order_no = ?")
            .bind(account_id)
            .bind(email)
            .bind(order)
            .fetch_optional(db)
            .await
            .map_err(|err| err.to_string())?;
        let found = row.as_ref().map(map_row);
        if found.is_some() {
            return Ok(found);
        }
    }
    let row = sqlx::query("SELECT * FROM customer_mail_records WHERE account_id = ? AND customer_email = ? AND order_no IS NULL ORDER BY updated_at DESC, id DESC LIMIT 1")
        .bind(account_id)
        .bind(email)
        .fetch_optional(db)
        .await
        .map_err(|err| err.to_string())?;
    Ok(row.as_ref().map(map_row))
}

fn merge_fields(
    record: CustomerMailRecord,
    input: &UpsertInput,
    order_no: Option<String>,
    now: i64,
) -> Result<CustomerMailRecord, String> {
    let mut result = record.clone();
    if result.order_no.is_none() {
        result.order_no = order_no.clone();
    }
    let fields = [
        ("customer_name", result.customer_name.clone(), normalize_optional(input.customer_name.as_deref())),
        ("order_no", result.order_no.clone(), order_no),
        ("phone", result.phone.clone(), normalize_optional(input.phone.as_deref())),
        ("address", result.address.clone(), normalize_optional(input.address.as_deref())),
        ("source_subject", result.source_subject.clone(), normalize_optional(input.source_subject.as_deref())),
    ];
    for (name, old, new) in fields {
        let Some(value) = new else { continue };
        let changed = old.as_deref().is_some_and(|item| item != value.as_str());
        if changed && !input.overwrite_fields.iter().any(|item| item == name) {
            continue;
        }
        match name {
            "customer_name" => result.customer_name = Some(value),
            "order_no" => result.order_no = Some(value),
            "phone" => result.phone = Some(value),
            "address" => result.address = Some(value),
            "source_subject" => result.source_subject = Some(value),
            _ => {}
        }
    }
    result.summary = merge_summary(&result.summary, input.summary.trim(), input.append_summary);
    result.updated_at = now;
    Ok(result)
}

pub fn merge_summary(old: &str, new: &str, append: bool) -> String {
    if !append || old == new || old.ends_with(new) {
        return new.to_string();
    }
    let date = super::chrome::current_date();
    format!("{}\n[{}] {}", old, date, new)
}

fn collect_conflicts(record: &CustomerMailRecord, input: &UpsertInput, order_no: Option<&str>) -> Vec<MailFieldConflict> {
    let mut result = Vec::new();
    let fields = [
        ("customer_name", record.customer_name.as_deref(), normalize_optional(input.customer_name.as_deref())),
        ("order_no", record.order_no.as_deref(), normalize_optional(order_no)),
        ("phone", record.phone.as_deref(), normalize_optional(input.phone.as_deref())),
        ("address", record.address.as_deref(), normalize_optional(input.address.as_deref())),
        ("source_subject", record.source_subject.as_deref(), normalize_optional(input.source_subject.as_deref())),
    ];
    for (field, old, new) in fields {
        if let Some(value) = new {
            if old.is_some_and(|item| item != value) && !input.overwrite_fields.iter().any(|item| item == field) {
                result.push(MailFieldConflict {
                    field: field.to_string(),
                    old_value: old.unwrap_or_default().to_string(),
                    new_value: value,
                });
            }
        }
    }
    result
}

async fn insert_record(db: &SqlitePool, record: &CustomerMailRecord) -> Result<i64, String> {
    let row = sqlx::query(
        "INSERT INTO customer_mail_records (account_id, customer_email, customer_name, order_no, phone, address, summary, source_subject, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&record.account_id)
    .bind(&record.customer_email)
    .bind(&record.customer_name)
    .bind(&record.order_no)
    .bind(&record.phone)
    .bind(&record.address)
    .bind(&record.summary)
    .bind(&record.source_subject)
    .bind(record.created_at)
    .bind(record.updated_at)
    .execute(db)
    .await
    .map_err(|err| format!("客户台账写入失败: {}", err))?;
    Ok(row.last_insert_rowid())
}

async fn update_record(db: &SqlitePool, record: &CustomerMailRecord) -> Result<(), String> {
    sqlx::query(
        "UPDATE customer_mail_records SET customer_email = ?, customer_name = ?, order_no = ?, phone = ?, address = ?, summary = ?, source_subject = ?, updated_at = ? WHERE id = ? AND account_id = ?",
    )
    .bind(&record.customer_email)
    .bind(&record.customer_name)
    .bind(&record.order_no)
    .bind(&record.phone)
    .bind(&record.address)
    .bind(&record.summary)
    .bind(&record.source_subject)
    .bind(record.updated_at)
    .bind(record.id)
    .bind(&record.account_id)
    .execute(db)
    .await
    .map_err(|err| {
        let message = err.to_string();
        if message.contains("UNIQUE constraint failed") {
            "该账号下同邮箱与订单号的台账记录已存在".to_string()
        } else {
            format!("客户台账更新失败: {}", message)
        }
    })?;
    Ok(())
}

pub async fn query_records(
    account_id: Option<&str>,
    email: Option<&str>,
    order_no: Option<&str>,
    phone: Option<&str>,
    start_at: Option<i64>,
    end_at: Option<i64>,
) -> Result<Vec<CustomerMailRecord>, String> {
    query_records_in_pool(pool()?, account_id, email, order_no, phone, start_at, end_at).await
}

async fn query_records_in_pool(
    db: &SqlitePool,
    account_id: Option<&str>,
    email: Option<&str>,
    order_no: Option<&str>,
    phone: Option<&str>,
    start_at: Option<i64>,
    end_at: Option<i64>,
) -> Result<Vec<CustomerMailRecord>, String> {
    let mut sql = "SELECT * FROM customer_mail_records WHERE 1 = 1".to_string();
    let mut args: Vec<String> = Vec::new();
    if let Some(value) = account_id {
        sql.push_str(" AND account_id = ?");
        args.push(value.to_string());
    }
    if let Some(value) = normalize_optional(email) {
        sql.push_str(" AND customer_email LIKE ?");
        args.push(format!("%{}%", value.to_lowercase()));
    }
    if let Some(value) = normalize_optional(order_no) {
        sql.push_str(" AND order_no LIKE ?");
        args.push(format!("%{}%", value));
    }
    if let Some(value) = normalize_optional(phone) {
        sql.push_str(" AND phone LIKE ?");
        args.push(format!("%{}%", value));
    }
    if start_at.is_some() {
        sql.push_str(" AND updated_at >= ?");
    }
    if end_at.is_some() {
        sql.push_str(" AND updated_at <= ?");
    }
    sql.push_str(" ORDER BY updated_at DESC, id DESC");
    let mut query = sqlx::query(&sql);
    for arg in &args {
        query = query.bind(arg);
    }
    if let Some(value) = start_at {
        query = query.bind(value);
    }
    if let Some(value) = end_at {
        query = query.bind(value);
    }
    let rows = query.fetch_all(db).await.map_err(|err| err.to_string())?;
    Ok(rows.iter().map(map_row).collect())
}

pub async fn update_record_fields(app: &AppHandle, record: CustomerMailRecord) -> Result<(), String> {
    validate_record(&UpsertInput {
        customer_email: record.customer_email.clone(),
        summary: record.summary.clone(),
        order_no: record.order_no.clone(),
        phone: record.phone.clone(),
        ..Default::default()
    })?;
    let mut next = record;
    next.customer_email = normalize_email(&next.customer_email);
    next.order_no = normalize_optional(next.order_no.as_deref());
    next.phone = normalize_optional(next.phone.as_deref());
    next.address = normalize_optional(next.address.as_deref());
    next.updated_at = now_ms();
    update_record(pool()?, &next).await?;
    let _ = app.emit("mail://records-changed", ());
    Ok(())
}

pub async fn delete_record(app: &AppHandle, id: i64, account_id: Option<&str>) -> Result<(), String> {
    let mut query = sqlx::query("DELETE FROM customer_mail_records WHERE id = ?");
    query = query.bind(id);
    if let Some(value) = account_id {
        query = sqlx::query("DELETE FROM customer_mail_records WHERE id = ? AND account_id = ?")
            .bind(id)
            .bind(value);
    }
    query.execute(pool()?).await.map_err(|err| err.to_string())?;
    let _ = sqlx::query("DELETE FROM customer_mail_snapshots WHERE record_id = ?")
        .bind(id)
        .execute(pool()?)
        .await;
    let _ = app.emit("mail://records-changed", ());
    Ok(())
}

async fn get_record_by_id_in_pool(db: &SqlitePool, id: i64) -> Result<Option<CustomerMailRecord>, String> {
    let row = sqlx::query("SELECT * FROM customer_mail_records WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await
        .map_err(|err| err.to_string())?;
    Ok(row.as_ref().map(map_row))
}

async fn find_record_for_import(
    db: &SqlitePool,
    record_id: Option<i64>,
    email: &str,
    order_no: Option<&str>,
) -> Result<Option<CustomerMailRecord>, String> {
    if let Some(id) = record_id {
        if let Some(record) = get_record_by_id_in_pool(db, id).await? {
            return Ok(Some(record));
        }
    }
    let normalized_email = normalize_email(email);
    if normalized_email.is_empty() {
        return Ok(None);
    }
    if let Some(order) = normalize_optional(order_no) {
        let row = sqlx::query(
            "SELECT * FROM customer_mail_records WHERE customer_email = ? AND order_no = ? ORDER BY updated_at DESC LIMIT 1",
        )
        .bind(&normalized_email)
        .bind(&order)
        .fetch_optional(db)
        .await
        .map_err(|err| err.to_string())?;
        if let Some(row) = row {
            return Ok(Some(map_row(&row)));
        }
    }
    let row = sqlx::query(
        "SELECT * FROM customer_mail_records WHERE customer_email = ? ORDER BY updated_at DESC LIMIT 1",
    )
    .bind(&normalized_email)
    .fetch_optional(db)
    .await
    .map_err(|err| err.to_string())?;
    Ok(row.as_ref().map(map_row))
}

pub async fn import_queue_rows(app: &AppHandle, parsed: ParsedImportXlsx) -> Result<QueueImportResult, String> {
    let result = import_queue_rows_in_pool(pool()?, parsed).await?;
    let _ = app.emit("mail://queue-changed", ());
    Ok(result)
}

async fn import_queue_rows_in_pool(db: &SqlitePool, parsed: ParsedImportXlsx) -> Result<QueueImportResult, String> {
    let mut imported = 0usize;
    let mut updated = 0usize;
    let mut unmatched = Vec::new();
    let mut items = Vec::new();
    let now = now_ms();

    for row in parsed.rows {
        let Some(record) = find_record_for_import(db, row.record_id, &row.customer_email, row.order_no.as_deref()).await? else {
            let label = if !row.customer_email.is_empty() {
                format!("第 {} 行 ({})", row.row_number, row.customer_email)
            } else if let Some(id) = row.record_id {
                format!("第 {} 行 (ID:{})", row.row_number, id)
            } else {
                format!("第 {} 行", row.row_number)
            };
            unmatched.push(label);
            continue;
        };

        let source = sqlx::query(
            "SELECT json_extract(extracted_json, '$.mail_url') AS mail_url FROM customer_mail_snapshots
             WHERE record_id = ? AND account_id = ? AND id = ?"
        ).bind(record.id).bind(&record.account_id).bind(row.snapshot_id)
            .fetch_optional(db).await.map_err(|err| err.to_string())?;
        if row.snapshot_id.is_some() && source.is_none() {
            unmatched.push(format!("第 {} 行快照不匹配", row.row_number));
            continue;
        }
        let mail_url = source.and_then(|value| value.get::<Option<String>, _>("mail_url"));
        let existing = sqlx::query(
            "SELECT * FROM customer_mail_reply_queue WHERE record_id = ? AND status != 'sent' ORDER BY updated_at DESC LIMIT 1",
        )
        .bind(record.id)
        .fetch_optional(db)
        .await
        .map_err(|err| err.to_string())?;

        if let Some(existing_row) = existing {
            let queue_id: i64 = existing_row.get("id");
            sqlx::query(
                "UPDATE customer_mail_reply_queue SET customer_email = ?, customer_name = ?, order_no = ?, source_subject = ?, summary = ?, suggested_action = ?, mail_url = ?, status = CASE WHEN status = 'no_reply' THEN status ELSE 'pending' END, error_message = NULL, updated_at = ? WHERE id = ?",
            )
            .bind(&record.customer_email)
            .bind(&record.customer_name)
            .bind(&record.order_no)
            .bind(&record.source_subject)
            .bind(&record.summary)
            .bind(&row.suggested_action)
            .bind(&mail_url)
            .bind(now)
            .bind(queue_id)
            .execute(db)
            .await
            .map_err(|err| err.to_string())?;
            if let Some(item) = get_queue_item_in_pool(db, queue_id).await? {
                items.push(item);
            }
            updated += 1;
        } else {
            let res = sqlx::query(
                "INSERT INTO customer_mail_reply_queue (record_id, account_id, customer_email, customer_name, order_no, source_subject, summary, suggested_action, mail_url, reply_text, reply_lang, reply_zh, status, error_message, created_at, updated_at, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', 'en', '', 'pending', NULL, ?, ?, NULL)",
            )
            .bind(record.id)
            .bind(&record.account_id)
            .bind(&record.customer_email)
            .bind(&record.customer_name)
            .bind(&record.order_no)
            .bind(&record.source_subject)
            .bind(&record.summary)
            .bind(&row.suggested_action)
            .bind(&mail_url)
            .bind(now)
            .bind(now)
            .execute(db)
            .await
            .map_err(|err| err.to_string())?;
            let queue_id = res.last_insert_rowid();
            if let Some(item) = get_queue_item_in_pool(db, queue_id).await? {
                items.push(item);
            }
            imported += 1;
        }
    }

    Ok(QueueImportResult {
        imported,
        updated,
        skipped_empty_action: parsed.skipped_empty_action,
        unmatched,
        items,
    })
}

pub async fn query_queue(
    account_id: Option<&str>,
    status: Option<&str>,
) -> Result<Vec<CustomerMailReplyQueueItem>, String> {
    query_queue_in_pool(pool()?, account_id, status).await
}

async fn query_queue_in_pool(
    db: &SqlitePool,
    account_id: Option<&str>,
    status: Option<&str>,
) -> Result<Vec<CustomerMailReplyQueueItem>, String> {
    let mut sql = "SELECT * FROM customer_mail_reply_queue WHERE 1 = 1".to_string();
    let mut args: Vec<String> = Vec::new();
    if let Some(acc) = account_id {
        sql.push_str(" AND account_id = ? AND status != 'no_reply'");
        args.push(acc.to_string());
    }
    if let Some(st) = normalize_optional(status) {
        if st != "all" {
            sql.push_str(" AND status = ?");
            args.push(st);
        }
    }
    sql.push_str(" ORDER BY CASE status WHEN 'ready' THEN 0 WHEN 'draft' THEN 1 WHEN 'pending' THEN 2 WHEN 'failed' THEN 3 ELSE 4 END, updated_at DESC, id DESC");
    let mut query = sqlx::query(&sql);
    for arg in &args {
        query = query.bind(arg);
    }
    let rows = query.fetch_all(db).await.map_err(|err| err.to_string())?;
    Ok(rows.iter().map(map_queue_row).collect())
}

pub async fn get_queue_item(id: i64) -> Result<Option<CustomerMailReplyQueueItem>, String> {
    get_queue_item_in_pool(pool()?, id).await
}

async fn get_queue_item_in_pool(db: &SqlitePool, id: i64) -> Result<Option<CustomerMailReplyQueueItem>, String> {
    let row = sqlx::query("SELECT * FROM customer_mail_reply_queue WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await
        .map_err(|err| err.to_string())?;
    Ok(row.as_ref().map(map_queue_row))
}

pub async fn update_queue_draft(
    app: &AppHandle,
    id: i64,
    reply_text: &str,
    reply_lang: &str,
    reply_zh: &str,
    status: &str,
    error_message: Option<&str>,
) -> Result<CustomerMailReplyQueueItem, String> {
    let now = now_ms();
    sqlx::query(
        "UPDATE customer_mail_reply_queue SET reply_text = ?, reply_lang = ?, reply_zh = ?, status = ?, error_message = ?, updated_at = ? WHERE id = ?",
    )
    .bind(reply_text)
    .bind(reply_lang)
    .bind(reply_zh)
    .bind(status)
    .bind(error_message)
    .bind(now)
    .bind(id)
    .execute(pool()?)
    .await
    .map_err(|err| err.to_string())?;
    let _ = app.emit("mail://queue-changed", ());
    get_queue_item(id)
        .await?
        .ok_or_else(|| "队列记录不存在".to_string())
}

pub async fn update_queue_item(
    app: &AppHandle,
    account_id: Option<&str>,
    input: QueueItemUpdateInput,
) -> Result<CustomerMailReplyQueueItem, String> {
    let updated = update_queue_item_in_pool(pool()?, account_id, input).await?;
    let _ = app.emit("mail://queue-changed", ());
    Ok(updated)
}

async fn update_queue_item_in_pool(
    db: &SqlitePool,
    account_id: Option<&str>,
    input: QueueItemUpdateInput,
) -> Result<CustomerMailReplyQueueItem, String> {
    let Some(mut item) = get_queue_item_in_pool(db, input.id).await? else {
        return Err("队列记录不存在".to_string());
    };
    if let Some(acc) = account_id {
        if item.account_id != acc {
            return Err("无权操作其他账号的队列记录".to_string());
        }
    }
    if let Some(action) = input.suggested_action {
        let trimmed = action.trim().to_string();
        if !trimmed.is_empty() {
            item.suggested_action = trimmed;
        }
    }
    if let Some(text) = input.reply_text {
        item.reply_text = text;
    }
    if let Some(zh) = input.reply_zh {
        item.reply_zh = zh;
    }
    if let Some(status) = input.status {
        let valid = matches!(status.as_str(), "pending" | "draft" | "ready" | "sent" | "failed" | "no_reply");
        if !valid {
            return Err("无效的队列状态".to_string());
        }
        if status == "ready" && item.reply_text.trim().is_empty() {
            return Err("回复正文为空，无法标记为待发送".to_string());
        }
        if status == "sent" {
            item.sent_at = Some(now_ms());
        }
        item.status = status;
        if item.status != "failed" {
            item.error_message = None;
        }
    }
    item.updated_at = now_ms();
    sqlx::query(
        "UPDATE customer_mail_reply_queue SET suggested_action = ?, reply_text = ?, reply_zh = ?, status = ?, error_message = ?, updated_at = ?, sent_at = ? WHERE id = ?",
    )
    .bind(&item.suggested_action)
    .bind(&item.reply_text)
    .bind(&item.reply_zh)
    .bind(&item.status)
    .bind(&item.error_message)
    .bind(item.updated_at)
    .bind(item.sent_at)
    .bind(item.id)
    .execute(db)
    .await
    .map_err(|err| err.to_string())?;
    Ok(item)
}

pub async fn mark_queue_ready_batch(app: &AppHandle, ids: &[i64]) -> Result<usize, String> {
    let now = now_ms();
    let mut count = 0usize;
    for id in ids {
        let res = sqlx::query(
            "UPDATE customer_mail_reply_queue SET status = 'ready', error_message = NULL, updated_at = ? WHERE id = ? AND status = 'draft' AND trim(reply_text) != ''",
        )
        .bind(now)
        .bind(id)
        .execute(pool()?)
        .await
        .map_err(|err| err.to_string())?;
        count += res.rows_affected() as usize;
    }
    if count > 0 {
        let _ = app.emit("mail://queue-changed", ());
    }
    Ok(count)
}

pub async fn delete_queue_item(app: &AppHandle, id: i64) -> Result<(), String> {
    sqlx::query("DELETE FROM customer_mail_reply_queue WHERE id = ?")
        .bind(id)
        .execute(pool()?)
        .await
        .map_err(|err| err.to_string())?;
    let _ = app.emit("mail://queue-changed", ());
    Ok(())
}

fn map_row(row: &sqlx::sqlite::SqliteRow) -> CustomerMailRecord {
    CustomerMailRecord {
        id: row.get("id"),
        account_id: row.get("account_id"),
        customer_email: row.get("customer_email"),
        customer_name: row.get("customer_name"),
        order_no: row.get("order_no"),
        phone: row.get("phone"),
        address: row.get("address"),
        summary: row.get("summary"),
        source_subject: row.get("source_subject"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    }
}

fn map_snapshot_row(row: &sqlx::sqlite::SqliteRow) -> CustomerMailSnapshot {
    CustomerMailSnapshot {
        id: row.get("id"),
        record_id: row.get("record_id"),
        account_id: row.get("account_id"),
        customer_email: row.get("customer_email"),
        subject: row.get("subject"),
        sender: row.get("sender"),
        body: row.get("body"),
        extracted_json: row.get("extracted_json"),
        created_at: row.get("created_at"),
    }
}

fn map_queue_row(row: &sqlx::sqlite::SqliteRow) -> CustomerMailReplyQueueItem {
    CustomerMailReplyQueueItem {
        mail_url: row.get("mail_url"),
        id: row.get("id"),
        record_id: row.get("record_id"),
        account_id: row.get("account_id"),
        customer_email: row.get("customer_email"),
        customer_name: row.get("customer_name"),
        order_no: row.get("order_no"),
        source_subject: row.get("source_subject"),
        summary: row.get("summary"),
        suggested_action: row.get("suggested_action"),
        reply_text: row.get("reply_text"),
        reply_lang: row.get("reply_lang"),
        reply_zh: row.get("reply_zh"),
        status: row.get("status"),
        error_message: row.get("error_message"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
        sent_at: row.get("sent_at"),
    }
}

pub async fn list_tencent_doc_syncs() -> Result<Vec<TencentDocSyncRecord>, String> {
    list_tencent_doc_syncs_in_pool(pool()?).await
}

async fn list_tencent_doc_syncs_in_pool(db: &SqlitePool) -> Result<Vec<TencentDocSyncRecord>, String> {
    let rows = sqlx::query("SELECT * FROM mail_tencent_doc_sync ORDER BY date_key DESC")
        .fetch_all(db)
        .await
        .map_err(|err| err.to_string())?;
    Ok(rows.iter().map(map_tencent_sync_row).collect())
}

pub async fn get_tencent_doc_sync_by_date(date_key: &str) -> Result<Option<TencentDocSyncRecord>, String> {
    get_tencent_doc_sync_by_date_in_pool(pool()?, date_key).await
}

async fn get_tencent_doc_sync_by_date_in_pool(
    db: &SqlitePool,
    date_key: &str,
) -> Result<Option<TencentDocSyncRecord>, String> {
    let row = sqlx::query("SELECT * FROM mail_tencent_doc_sync WHERE date_key = ? LIMIT 1")
        .bind(date_key)
        .fetch_optional(db)
        .await
        .map_err(|err| err.to_string())?;
    Ok(row.as_ref().map(map_tencent_sync_row))
}

pub async fn insert_tencent_doc_sync(
    app: &AppHandle,
    date_key: &str,
    file_id: &str,
    file_name: &str,
    doc_url: &str,
    record_count: i64,
    replace_file_id: Option<&str>,
) -> Result<TencentDocSyncRecord, String> {
    let record = insert_tencent_doc_sync_in_pool(pool()?, date_key, file_id, file_name, doc_url, record_count, replace_file_id).await?;
    let _ = app.emit("mail://tencent-sync-changed", ());
    Ok(record)
}

async fn insert_tencent_doc_sync_in_pool(
    db: &SqlitePool,
    date_key: &str,
    file_id: &str,
    file_name: &str,
    doc_url: &str,
    record_count: i64,
    replace_file_id: Option<&str>,
) -> Result<TencentDocSyncRecord, String> {
    let now = now_ms();
    let sql = if replace_file_id.is_some() {
        "UPDATE mail_tencent_doc_sync SET file_id=?2, file_name=?3, doc_url=?4, record_count=?5,
         exported_at=?6, last_imported_at=NULL WHERE date_key=?1 AND file_id=?7"
    } else {
        "INSERT INTO mail_tencent_doc_sync (date_key, file_id, file_name, doc_url, record_count, exported_at)
         VALUES (?, ?, ?, ?, ?, ?)"
    };
    let mut query = sqlx::query(sql)
    .bind(date_key)
    .bind(file_id)
    .bind(file_name)
    .bind(doc_url)
    .bind(record_count)
    .bind(now);
    if let Some(previous) = replace_file_id {
        query = query.bind(previous);
    }
    let result = query.execute(db).await.map_err(|err| format!("保存腾讯文档同步记录失败: {}", err))?;
    if result.rows_affected() != 1 {
        return Err("新文档已生成，但同步记录已变化，请刷新并检查腾讯文档".into());
    }
    get_tencent_doc_sync_by_date_in_pool(db, date_key)
        .await?
        .ok_or_else(|| "读取新建同步记录失败".to_string())
}

pub async fn mark_tencent_doc_imported(app: &AppHandle, date_key: &str) -> Result<Option<TencentDocSyncRecord>, String> {
    let updated = mark_tencent_doc_imported_in_pool(pool()?, date_key).await?;
    let _ = app.emit("mail://tencent-sync-changed", ());
    Ok(updated)
}

async fn mark_tencent_doc_imported_in_pool(
    db: &SqlitePool,
    date_key: &str,
) -> Result<Option<TencentDocSyncRecord>, String> {
    let now = now_ms();
    sqlx::query("UPDATE mail_tencent_doc_sync SET last_imported_at = ? WHERE date_key = ?")
        .bind(now)
        .bind(date_key)
        .execute(db)
        .await
        .map_err(|err| err.to_string())?;
    get_tencent_doc_sync_by_date_in_pool(db, date_key).await
}

pub async fn delete_tencent_doc_sync(app: &AppHandle, date_key: &str) -> Result<(), String> {
    delete_tencent_doc_sync_in_pool(pool()?, date_key).await?;
    let _ = app.emit("mail://tencent-sync-changed", ());
    Ok(())
}

async fn delete_tencent_doc_sync_in_pool(db: &SqlitePool, date_key: &str) -> Result<(), String> {
    sqlx::query("DELETE FROM mail_tencent_doc_sync WHERE date_key = ?")
        .bind(date_key)
        .execute(db)
        .await
        .map_err(|err| err.to_string())?;
    Ok(())
}

fn map_tencent_sync_row(row: &sqlx::sqlite::SqliteRow) -> TencentDocSyncRecord {
    TencentDocSyncRecord {
        id: row.get("id"),
        date_key: row.get("date_key"),
        file_id: row.get("file_id"),
        file_name: row.get("file_name"),
        doc_url: row.get("doc_url"),
        record_count: row.get("record_count"),
        exported_at: row.get("exported_at"),
        last_imported_at: row.get("last_imported_at"),
    }
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let adjusted_year = if month <= 2 { year - 1 } else { year };
    let era = if adjusted_year >= 0 { adjusted_year } else { adjusted_year - 399 } / 400;
    let yoe = adjusted_year - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub fn date_key_to_utc_range_ms(date_key: &str, tz_offset_minutes: i32) -> Result<(i64, i64), String> {
    let trimmed = date_key.trim();
    let parts: Vec<&str> = trimmed.split('-').collect();
    if parts.len() != 3 || parts[0].len() != 4 || parts[1].len() != 2 || parts[2].len() != 2 {
        return Err("日期格式应为 YYYY-MM-DD".to_string());
    }
    let year: i64 = parts[0].parse().map_err(|_| "日期年份无效".to_string())?;
    let month: i64 = parts[1].parse().map_err(|_| "日期月份无效".to_string())?;
    let day: i64 = parts[2].parse().map_err(|_| "日期日份无效".to_string())?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return Err("日期超出有效范围".to_string());
    }
    let days = days_from_civil(year, month, day);
    let offset_ms = (tz_offset_minutes as i64) * 60_000;
    let start_ms = days * 86_400_000 - offset_ms;
    let end_ms = start_ms + 86_400_000 - 1;
    Ok((start_ms, end_ms))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn test_pool() -> SqlitePool {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .expect("memory pool");
        for sql in [
            "CREATE TABLE customer_mail_records (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                account_id TEXT NOT NULL,
                customer_email TEXT NOT NULL,
                customer_name TEXT,
                order_no TEXT,
                phone TEXT,
                address TEXT,
                summary TEXT NOT NULL,
                source_subject TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )",
            "CREATE UNIQUE INDEX idx_customer_order_unique ON customer_mail_records(account_id, customer_email, order_no) WHERE order_no IS NOT NULL",
            "CREATE TABLE customer_mail_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                record_id INTEGER NOT NULL,
                account_id TEXT NOT NULL,
                customer_email TEXT NOT NULL,
                subject TEXT,
                sender TEXT,
                body TEXT NOT NULL,
                extracted_json TEXT NOT NULL,
                created_at INTEGER NOT NULL
            )",
            "CREATE TABLE customer_mail_reply_queue (
                mail_url TEXT,
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                record_id INTEGER NOT NULL,
                account_id TEXT NOT NULL,
                customer_email TEXT NOT NULL,
                customer_name TEXT,
                order_no TEXT,
                source_subject TEXT,
                summary TEXT NOT NULL,
                suggested_action TEXT NOT NULL,
                reply_text TEXT NOT NULL DEFAULT '',
                reply_lang TEXT NOT NULL DEFAULT 'en',
                reply_zh TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'pending',
                error_message TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                sent_at INTEGER
            )",
            "CREATE TABLE mail_tencent_doc_sync (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                date_key TEXT NOT NULL UNIQUE,
                file_id TEXT NOT NULL,
                file_name TEXT NOT NULL,
                doc_url TEXT NOT NULL,
                record_count INTEGER NOT NULL DEFAULT 0,
                exported_at INTEGER NOT NULL,
                last_imported_at INTEGER
            )",
        ] {
            sqlx::query(sql).execute(&pool).await.expect("create table");
        }
        pool
    }

    fn base_input(summary: &str) -> UpsertInput {
        UpsertInput {
            customer_email: " A@B.COM ".into(),
            summary: summary.into(),
            append_summary: true,
            ..Default::default()
        }
    }

    #[test]
    fn validation_rules() {
        let base = UpsertInput { customer_email: " A@B.COM ".into(), summary: "客户摘要".into(), ..Default::default() };
        assert!(validate_record(&base).is_ok());
        assert!(validate_record(&UpsertInput { customer_email: "bad".into(), ..base.clone() }).is_err());
        assert!(validate_record(&UpsertInput { summary: "  ".into(), ..base.clone() }).is_err());
        assert!(validate_record(&UpsertInput { order_no: Some("1234".into()), ..base.clone() }).is_err());
        assert!(validate_record(&UpsertInput { phone: Some("123".into()), ..base.clone() }).is_err());
        assert!(validate_record(&UpsertInput { phone: Some("+1 (800) 123-4567".into()), ..base }).is_ok());
    }

    #[test]
    fn summary_append() {
        let result = merge_summary("旧摘要", "新摘要", true);
        assert!(result.contains("旧摘要"));
        assert!(result.contains("[20"));
        assert!(result.ends_with("新摘要"));
        assert_eq!(merge_summary("新摘要", "新摘要", true), "新摘要");
    }

    #[test]
    fn merge_respects_conflicts_and_overwrite() {
        let record = CustomerMailRecord {
            id: 1, account_id: "a".into(), customer_email: "a@b.com".into(),
            customer_name: Some("Old".into()), order_no: None, phone: None, address: None,
            summary: "旧摘要".into(), source_subject: None, created_at: 1, updated_at: 1,
        };
        let input = UpsertInput {
            customer_email: "a@b.com".into(), summary: "新摘要".into(),
            customer_name: Some("New".into()), phone: Some("1234567".into()),
            order_no: Some("ORDER-1".into()), ..Default::default()
        };
        let merged = merge_fields(record.clone(), &input, Some("ORDER-1".into()), 2).unwrap();
        assert_eq!(merged.customer_name.as_deref(), Some("Old"));
        assert_eq!(merged.phone.as_deref(), Some("1234567"));
        assert_eq!(merged.order_no.as_deref(), Some("ORDER-1"));
        assert_eq!(merged.created_at, 1);
        assert_eq!(merged.updated_at, 2);
        let overwritten = merge_fields(record, &UpsertInput { overwrite_fields: vec!["customer_name".into()], ..input }, None, 3).unwrap();
        assert_eq!(overwritten.customer_name.as_deref(), Some("New"));
    }

    #[tokio::test]
    async fn upsert_branches_insert_merge_order_and_conflict() {
        let pool = test_pool().await;
        let first = upsert_in_pool(&pool, "acc", base_input("首次摘要")).await.unwrap();
        assert_eq!(first.action, "insert");
        assert_eq!(first.record.customer_email, "a@b.com");
        assert_eq!(first.record.order_no, None);

        let mut fill = base_input("补全摘要");
        fill.phone = Some("1234567".into());
        let second = upsert_in_pool(&pool, "acc", fill).await.unwrap();
        assert_eq!(second.action, "update");
        assert_eq!(second.record.id, first.record.id);
        assert_eq!(second.record.phone.as_deref(), Some("1234567"));
        assert!(second.record.summary.contains("[20"));
        assert_eq!(second.record.created_at, first.record.created_at);

        let mut with_order = base_input("订单摘要");
        with_order.order_no = Some("ORDER-1".into());
        let third = upsert_in_pool(&pool, "acc", with_order.clone()).await.unwrap();
        assert_eq!(third.action, "update");
        assert_eq!(third.record.order_no.as_deref(), Some("ORDER-1"));

        let mut second_order = with_order.clone();
        second_order.order_no = Some("ORDER-2".into());
        let fourth = upsert_in_pool(&pool, "acc", second_order).await.unwrap();
        assert_eq!(fourth.action, "insert");
        assert_ne!(fourth.record.id, first.record.id);

        let mut conflict = with_order;
        conflict.customer_name = Some("新名称".into());
        let fifth = upsert_in_pool(&pool, "acc", conflict.clone()).await.unwrap();
        assert!(fifth.conflicts.is_empty());
        conflict.customer_name = None;
        conflict.target_id = Some(fourth.record.id);
        conflict.phone = Some("7654321".into());
        let sixth = upsert_in_pool(&pool, "acc", conflict).await.unwrap();
        assert_eq!(sixth.record.id, fourth.record.id);
        assert_eq!(sixth.conflicts.len(), 1);
        assert_eq!(sixth.conflicts[0].field, "order_no");

        assert_eq!(rows(&pool).await.len(), 2);
    }

    #[tokio::test]
    async fn update_record_updates_customer_email() {
        let pool = test_pool().await;
        let created = upsert_in_pool(&pool, "acc", UpsertInput {
            customer_email: "old@example.com".into(),
            summary: "初始摘要".into(),
            order_no: Some("ORD-1001".into()),
            ..Default::default()
        }).await.expect("insert");
        let mut updated = created.record.clone();
        updated.customer_email = "new@example.com".into();
        update_record(&pool, &updated).await.expect("update email");
        let all = rows(&pool).await;
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].customer_email, "new@example.com");
    }

    #[tokio::test]
    async fn upsert_saves_and_deduplicates_mail_snapshots() {
        let pool = test_pool().await;
        let first = upsert_in_pool(&pool, "acc", UpsertInput {
            customer_email: "snap@example.com".into(),
            summary: "首封咨询".into(),
            order_no: Some("ORD-2001".into()),
            snapshot_subject: Some("Subject 1".into()),
            snapshot_sender: Some("mailer@shopify.com".into()),
            snapshot_body: Some("Original mail body 1".into()),
            ..Default::default()
        }).await.expect("first upsert");
        let snaps1 = query_snapshots_in_pool(&pool, first.record.id, Some("acc")).await.expect("query snaps1");
        assert_eq!(snaps1.len(), 1);
        assert_eq!(snaps1[0].body, "Original mail body 1");
        assert_eq!(snaps1[0].subject.as_deref(), Some("Subject 1"));

        let _ = upsert_in_pool(&pool, "acc", UpsertInput {
            customer_email: "snap@example.com".into(),
            summary: "补充摘要".into(),
            order_no: Some("ORD-2001".into()),
            snapshot_subject: Some("Subject 1".into()),
            snapshot_sender: Some("mailer@shopify.com".into()),
            snapshot_body: Some("Original mail body 1".into()),
            ..Default::default()
        }).await.expect("same mail upsert");
        let snaps2 = query_snapshots_in_pool(&pool, first.record.id, Some("acc")).await.expect("query snaps2");
        assert_eq!(snaps2.len(), 1);

        let _ = upsert_in_pool(&pool, "acc", UpsertInput {
            customer_email: "snap@example.com".into(),
            summary: "二次跟进".into(),
            order_no: Some("ORD-2001".into()),
            snapshot_subject: Some("Subject 2".into()),
            snapshot_sender: Some("snap@example.com".into()),
            snapshot_body: Some("Follow-up mail body 2".into()),
            ..Default::default()
        }).await.expect("second mail upsert");
        let snaps3 = query_snapshots_in_pool(&pool, first.record.id, Some("acc")).await.expect("query snaps3");
        assert_eq!(snaps3.len(), 2);
    }

    #[tokio::test]
    async fn upsert_saves_and_deduplicates_snapshot_attachments() {
        use super::super::types::MailAttachment;

        let pool = test_pool().await;
        let drive_url = "https://drive.google.com/file/d/1OsXzzVRxhqbgS8f7/view".to_string();
        let first = upsert_in_pool(&pool, "acc", UpsertInput {
            customer_email: "attach@example.com".into(),
            summary: "附带视频说明".into(),
            snapshot_subject: Some("Video attached".into()),
            snapshot_body: Some("Please check the video.".into()),
            snapshot_attachments: Some(vec![
                MailAttachment {
                    name: " 1000002069.mp4 ".into(),
                    url: Some(drive_url.clone()),
                },
                MailAttachment {
                    name: "bad.js".into(),
                    url: Some("javascript:alert(1)".into()),
                },
            ]),
            ..Default::default()
        }).await.expect("first upsert");

        let snaps1 = query_snapshots_in_pool(&pool, first.record.id, Some("acc")).await.unwrap();
        assert_eq!(snaps1.len(), 1);
        let parsed1 = parse_snapshot_attachments(&snaps1[0].extracted_json);
        assert_eq!(parsed1, vec![
            MailAttachment { name: "1000002069.mp4".into(), url: Some(drive_url.clone()) },
            MailAttachment { name: "bad.js".into(), url: None },
        ]);

        let _ = upsert_in_pool(&pool, "acc", UpsertInput {
            customer_email: "attach@example.com".into(),
            summary: "补充备注".into(),
            snapshot_subject: Some("Video attached".into()),
            snapshot_body: Some("Please check the video.".into()),
            snapshot_attachments: Some(vec![
                MailAttachment { name: "1000002069.mp4".into(), url: Some(drive_url.clone()) },
                MailAttachment { name: "bad.js".into(), url: None },
            ]),
            ..Default::default()
        }).await.expect("duplicate attachments upsert");
        assert_eq!(query_snapshots_in_pool(&pool, first.record.id, Some("acc")).await.unwrap().len(), 1);

        let _ = upsert_in_pool(&pool, "acc", UpsertInput {
            customer_email: "attach@example.com".into(),
            summary: "补发另一份附件".into(),
            snapshot_subject: Some("Video attached".into()),
            snapshot_body: Some("Please check the video.".into()),
            snapshot_attachments: Some(vec![
                MailAttachment { name: "second.mp4".into(), url: Some("https://drive.google.com/file/d/2/view".into()) },
            ]),
            ..Default::default()
        }).await.expect("different attachments upsert");
        assert_eq!(query_snapshots_in_pool(&pool, first.record.id, Some("acc")).await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn query_records_filters_by_time_range() {
        let pool = test_pool().await;
        for (email, ts) in [("old@example.com", 1_000_i64), ("mid@example.com", 2_000_i64), ("new@example.com", 3_000_i64)] {
            let record = CustomerMailRecord {
                id: 0,
                account_id: "acc".into(),
                customer_email: email.into(),
                customer_name: None,
                order_no: None,
                phone: None,
                address: None,
                summary: "摘要".into(),
                source_subject: None,
                created_at: ts,
                updated_at: ts,
            };
            let _ = insert_record(&pool, &record).await.expect("insert");
        }
        let ranged = query_records_in_pool(&pool, Some("acc"), None, None, None, Some(1_500), Some(2_500))
            .await
            .expect("query range");
        assert_eq!(ranged.len(), 1);
        assert_eq!(ranged[0].customer_email, "mid@example.com");

        let recent = query_records_in_pool(&pool, Some("acc"), None, None, None, Some(2_000), None)
            .await
            .expect("query start");
        assert_eq!(recent.len(), 2);
    }

    #[tokio::test]
    async fn queue_import_updates_existing_and_tracks_status() {
        let pool = test_pool().await;
        let upserted = upsert_in_pool(&pool, "acc", UpsertInput {
            customer_email: "buyer@example.com".into(),
            summary: "键盘故障请求换货".into(),
            snapshot_url: Some("https://qiye.aliyun.com/alimail/entries/v5.1/search?locateMailId=test".into()),
            snapshot_body: Some("test message".into()),
            order_no: Some("111-2222222-3333333".into()),
            ..Default::default()
        }).await.expect("upsert");

        let original = query_snapshots_in_pool(&pool, upserted.record.id, Some("acc")).await.unwrap();
        upsert_in_pool(&pool, "acc", UpsertInput {
            customer_email: "buyer@example.com".into(),
            order_no: Some("111-2222222-3333333".into()),
            summary: "同一订单的第二封信".into(),
            snapshot_body: Some("test message".into()),
            snapshot_url: Some("https://qiye.aliyun.com/alimail/entries/v5.1/search?locateMailId=second".into()),
            ..Default::default()
        }).await.unwrap();
        assert_eq!(query_snapshots_in_pool(&pool, upserted.record.id, Some("acc")).await.unwrap().len(), 2);
        let parsed = ParsedImportXlsx {
            rows: vec![
                super::super::export::ImportedActionRow {
                    snapshot_id: Some(original[0].id),
                    row_number: 2,
                    record_id: Some(upserted.record.id),
                    customer_email: "buyer@example.com".into(),
                    order_no: Some("111-2222222-3333333".into()),
                    suggested_action: "安排补发新键盘".into(),
                },
                super::super::export::ImportedActionRow {
                    snapshot_id: None,
                    row_number: 3,
                    record_id: Some(9999),
                    customer_email: "missing@example.com".into(),
                    order_no: None,
                    suggested_action: "退款".into(),
                },
            ],
            skipped_empty_action: 2,
        };
        let first = import_queue_rows_in_pool(&pool, parsed).await.expect("import 1");
        assert_eq!(first.imported, 1);
        assert_eq!(first.updated, 0);
        assert_eq!(first.skipped_empty_action, 2);
        assert_eq!(first.unmatched.len(), 1);

        assert!(first.items[0].mail_url.as_deref().unwrap().ends_with("locateMailId=test"));
        let queue_id = first.items[0].id;
        let skipped = update_queue_item_in_pool(&pool, None, QueueItemUpdateInput {
            id: queue_id,
            suggested_action: None,
            reply_text: None,
            reply_zh: None,
            status: Some("no_reply".into()),
        }).await.expect("skip reply");
        assert_eq!(skipped.status, "no_reply");
        assert!(skipped.sent_at.is_none());

        let updated_item = update_queue_item_in_pool(&pool, Some("acc"), QueueItemUpdateInput {
            id: queue_id,
            suggested_action: None,
            reply_text: Some("We will ship a replacement keyboard.".into()),
            reply_zh: Some("我们将为您补发新键盘。".into()),
            status: Some("ready".into()),
        }).await.expect("mark ready");
        assert_eq!(updated_item.status, "ready");

        let sent_item = update_queue_item_in_pool(&pool, Some("acc"), QueueItemUpdateInput {
            id: queue_id,
            suggested_action: None,
            reply_text: None,
            reply_zh: None,
            status: Some("sent".into()),
        }).await.expect("mark sent");
        assert_eq!(sent_item.status, "sent");
        assert!(sent_item.sent_at.is_some());
    }

    #[tokio::test]
    async fn tencent_doc_sync_enforces_daily_unique_and_updates_import_time() {
        let pool = test_pool().await;
        let created = insert_tencent_doc_sync_in_pool(
            &pool,
            "2026-12-12",
            "300000000$abc",
            "客户台账_2026-12-12.xlsx",
            "https://docs.qq.com/sheet/test",
            5,
            None,
        )
        .await
        .expect("insert sync");
        assert_eq!(created.date_key, "2026-12-12");
        assert_eq!(created.record_count, 5);
        assert!(created.last_imported_at.is_none());

        let dup = insert_tencent_doc_sync_in_pool(
            &pool,
            "2026-12-12",
            "300000000$def",
            "客户台账_2026-12-12.xlsx",
            "https://docs.qq.com/sheet/test2",
            6,
            None,
        )
        .await;
        assert!(dup.is_err());

        let marked = mark_tencent_doc_imported_in_pool(&pool, "2026-12-12")
            .await
            .expect("mark")
            .expect("exists");
        assert!(marked.last_imported_at.is_some());
        for previous in ["stale", "300000000$abc"] {
            let saved = insert_tencent_doc_sync_in_pool(
                &pool, "2026-12-12", "new", "new.xlsx", "https://docs.qq.com/sheet/new", 6, Some(previous),
            ).await;
            if previous == "stale" {
                assert!(saved.is_err());
            } else {
                let saved = saved.unwrap();
                assert_eq!(saved.id, created.id);
                assert_eq!(saved.file_id, "new");
                assert!(saved.last_imported_at.is_none());
            }
        }

        let listed = list_tencent_doc_syncs_in_pool(&pool).await.expect("list");
        assert_eq!(listed.len(), 1);

        delete_tencent_doc_sync_in_pool(&pool, "2026-12-12").await.expect("delete");
        assert!(get_tencent_doc_sync_by_date_in_pool(&pool, "2026-12-12").await.expect("get").is_none());
    }

    #[test]
    fn converts_date_key_to_local_utc_ms_range() {
        let (start, end) = date_key_to_utc_range_ms("1970-01-01", 0).expect("utc epoch");
        assert_eq!(start, 0);
        assert_eq!(end, 86_399_999);

        let (start_cn, end_cn) = date_key_to_utc_range_ms("1970-01-01", 480).expect("utc+8");
        assert_eq!(start_cn, -28_800_000);
        assert_eq!(end_cn, 57_599_999);

        assert!(date_key_to_utc_range_ms("2026/12/12", 480).is_err());
    }

    async fn rows(pool: &SqlitePool) -> Vec<CustomerMailRecord> {
        sqlx::query("SELECT * FROM customer_mail_records")
            .fetch_all(pool)
            .await
            .expect("query")
            .iter()
            .map(map_row)
            .collect()
    }
}
