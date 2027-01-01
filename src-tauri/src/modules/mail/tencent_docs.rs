use super::types::{TencentDocsConfig, TencentDocsTestResult};
use reqwest::header::{HeaderMap, HeaderValue, CONTENT_TYPE};
use serde_json::Value;

mod directory;
use std::time::Duration;

const TENCENT_DOCS_BASE: &str = "https://docs.qq.com";
const REQUEST_TIMEOUT_SECS: u64 = 30;
const POLL_MAX_ATTEMPTS: usize = 45;
const POLL_INTERVAL_MS: u64 = 1_000;

#[derive(Debug, Clone)]
pub struct TencentDocImportResult {
    pub file_id: String,
    pub doc_url: String,
}

fn validate_config(cfg: &TencentDocsConfig) -> Result<(), String> {
    if cfg.client_id.trim().is_empty() {
        return Err("请先配置腾讯文档 Client-Id".to_string());
    }
    if cfg.access_token.trim().is_empty() {
        return Err("请先配置腾讯文档 Access-Token".to_string());
    }
    if cfg.open_id.trim().is_empty() {
        return Err("请先配置腾讯文档 Open-Id".to_string());
    }
    Ok(())
}

fn build_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
        .build()
        .map_err(|err| format!("创建 HTTP 客户端失败: {}", err))
}

fn auth_headers(cfg: &TencentDocsConfig) -> Result<HeaderMap, String> {
    validate_config(cfg)?;
    let mut headers = HeaderMap::new();
    headers.insert(
        "Access-Token",
        HeaderValue::from_str(cfg.access_token.trim())
            .map_err(|_| "Access-Token 包含非法字符".to_string())?,
    );
    headers.insert(
        "Client-Id",
        HeaderValue::from_str(cfg.client_id.trim())
            .map_err(|_| "Client-Id 包含非法字符".to_string())?,
    );
    headers.insert(
        "Open-Id",
        HeaderValue::from_str(cfg.open_id.trim())
            .map_err(|_| "Open-Id 包含非法字符".to_string())?,
    );
    Ok(headers)
}

fn check_api_envelope(body: &Value, action: &str) -> Result<Value, String> {
    if let Some(ret) = body.get("ret").and_then(Value::as_i64) {
        if ret != 0 {
            let msg = body
                .get("msg")
                .and_then(Value::as_str)
                .unwrap_or("未知错误");
            return Err(format!("{}失败 (ret={}): {}", action, ret, msg));
        }
    }
    Ok(body.get("data").cloned().unwrap_or_else(|| body.clone()))
}

fn find_str_field<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(found) = value.get(*key).and_then(Value::as_str) {
            if !found.trim().is_empty() {
                return Some(found.trim());
            }
        }
    }
    if let Some(nested) = value.get("fileInfo").or_else(|| value.get("file")) {
        for key in keys {
            if let Some(found) = nested.get(*key).and_then(Value::as_str) {
                if !found.trim().is_empty() {
                    return Some(found.trim());
                }
            }
        }
    }
    None
}

fn effective_folder_id(cfg: &TencentDocsConfig) -> &str {
    let trimmed = cfg.folder_id.trim();
    if trimmed.is_empty() {
        "/"
    } else {
        trimmed
    }
}

#[derive(serde::Serialize)]
pub struct DriveEntry {
    id: String,
    title: String,
    kind: String,
    owner: Option<String>,
    modified: Option<i64>,
    url: Option<String>,
}

fn drive_entry(item: &Value) -> Option<DriveEntry> {
    if item["status"] == "deleted" {
        return None;
    }
    Some(DriveEntry {
        id: find_str_field(item, &["ID", "id"] )?.to_owned(),
        title: find_str_field(item, &["title"])?.to_owned(),
        kind: item["type"].as_str().unwrap_or("file").to_owned(),
        owner: find_str_field(item, &["ownerName", "creatorName"]).map(str::to_owned),
        modified: item["lastModifyTime"].as_i64(),
        url: item["url"].as_str().filter(|url| url.starts_with("https://docs.qq.com/")).map(str::to_owned),
    })
}

pub async fn folders(cfg: &TencentDocsConfig, folder_id: &str) -> Result<Vec<DriveEntry>, String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| "无法初始化目录请求")?;
    let headers = auth_headers(cfg)?;
    let mut start = 0;
    let mut result = Vec::new();
    for _ in 0..100 {
        let body = client.get(format!("{TENCENT_DOCS_BASE}/openapi/drive/v2/folders"))
            .headers(headers.clone())
            .query(&[("folderID", folder_id), ("limit", "50"), ("start", &start.to_string())])
            .send().await.and_then(reqwest::Response::error_for_status)
            .map_err(|_| "读取腾讯文档目录失败，请检查网络和授权")?
            .json::<Value>().await.map_err(|_| "目录响应格式错误")?;
        if body["ret"] != 0 {
            return Err(format!("无法读取目录，请检查授权和访问权限（错误码 {}）", body["ret"].as_i64().unwrap_or(-1)));
        }
        let data = &body["data"];
        if !data["list"].is_null() {
            result.extend(data["list"].as_array().ok_or("目录列表格式错误")?.iter().filter_map(drive_entry));
        }
        let next = data["next"].as_u64().unwrap_or(0);
        if next == 0 {
            result.sort_by_key(|entry| (entry.kind != "folder", std::cmp::Reverse(entry.modified)));
            return Ok(result);
        }
        if next <= start {
            return Err("目录分页异常".into());
        }
        start = next;
    }
    Err("目录项目过多，请手动填写文件夹 ID".into())
}

pub async fn archive_previous(cfg: &TencentDocsConfig, previous: &str, current: &str, date: &str) -> Result<(), String> {
    let parent = effective_folder_id(cfg);
    let entries = folders(cfg, parent).await?;
    let title = format!("客户台账_{date}");
    let matches = |id: &str| entries.iter().any(|entry| {
        entry.kind == "sheet" && entry.id == id && entry.title.trim_end_matches(".xlsx") == title
    });
    if previous == current || !matches(previous) {
        return Ok(());
    }
    if !matches(current) {
        return Err("尚未在目标目录确认新表".into());
    }
    let client = build_client()?;
    let headers = auth_headers(cfg)?;
    let base = format!("{TENCENT_DOCS_BASE}/openapi/drive/v2");
    let archive = match entries.iter().find(|entry| entry.kind == "folder" && entry.title == "历史版本") {
        Some(entry) => entry.id.clone(),
        None => {
            let mut form = vec![("title", "历史版本")];
            if parent != "/" {
                form.push(("parentfolderID", parent));
            }
            let body = client.post(format!("{base}/folders")).headers(headers.clone()).form(&form)
                .send().await.map_err(|_| "创建历史目录失败")?
                .json::<Value>().await.map_err(|_| "历史目录响应异常")?;
            check_api_envelope(&body, "创建历史目录")?["ID"].as_str().ok_or("缺少历史目录 ID")?.to_owned()
        }
    };
    let body = client.patch(format!("{base}/files/{previous}/move")).headers(headers)
        .form(&[("parentFolderID", parent), ("targetFolderID", archive.as_str())])
        .send().await.map_err(|_| "移动旧表失败")?
        .json::<Value>().await.map_err(|_| "移动旧表响应异常")?;
    check_api_envelope(&body, "移动旧表")?;
    if !folders(cfg, &archive).await?.iter().any(|entry| entry.id == previous) {
        return Err("尚未在历史目录中确认旧表".into());
    }
    Ok(())
}

pub struct Directory {
    pub links: Vec<(String, String)>,
    targets: Vec<(String, String)>,
}

pub async fn ledger_links(cfg: &TencentDocsConfig, date: &str) -> Result<Directory, String> {
    let mut targets = Vec::new();
    let folder = effective_folder_id(cfg);
    let mut links = vec![(format!("客户台账_{date}（当前）"), "internal:'客户台账'!A1".to_owned())];
    let mut seen = std::collections::HashSet::new();
    for entry in folders(cfg, folder).await? {
        let Some(url) = entry.url else { continue };
        let title = entry.title.trim_end_matches(".xlsx");
        let Some(day) = title.strip_prefix("客户台账_") else { continue };
        if entry.kind == "sheet" && day != date && super::db::date_key_to_utc_range_ms(day, 0).is_ok()
            && seen.insert(day.to_owned()) {
            targets.push((day.to_owned(), entry.id));
            links.push((title.to_owned(), url));
        }
    }
    links.sort_by(|a, b| b.0.cmp(&a.0));
    let folder_url = if folder == "/" {
        Some("https://docs.qq.com/desktop/mydoc".to_owned())
    } else {
        folders(cfg, "/").await.unwrap_or_default().into_iter()
            .find(|entry| entry.kind == "folder" && entry.id == folder)
            .and_then(|entry| entry.url)
    };
    if let Some(url) = folder_url {
        links.insert(0, ("打开云端文件夹，查看最新台账".into(), url));
    }
    Ok(Directory { links, targets })
}

pub async fn test_connection(cfg: &TencentDocsConfig) -> Result<TencentDocsTestResult, String> {
    let headers = auth_headers(cfg)?;
    let client = build_client()?;
    let folder_id = effective_folder_id(cfg);
    let url = format!("{}/openapi/drive/v2/folders", TENCENT_DOCS_BASE);
    let resp = client
        .get(&url)
        .headers(headers)
        .query(&[("folderID", folder_id)])
        .send()
        .await
        .map_err(|err| format!("请求腾讯文档接口失败: {}", err))?;

    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|err| format!("读取腾讯文档响应失败: {}", err))?;
    if !status.is_success() {
        return Err(format!("腾讯文档接口返回 HTTP {}: {}", status.as_u16(), text));
    }
    let json: Value = serde_json::from_str(&text)
        .map_err(|err| format!("解析腾讯文档响应 JSON 失败: {}", err))?;
    let data = check_api_envelope(&json, "腾讯文档连通性测试")?;
    let item_count = data
        .get("list")
        .and_then(Value::as_array)
        .map(|items| items.len())
        .unwrap_or(0);
    Ok(TencentDocsTestResult {
        ok: true,
        folder_id: folder_id.to_string(),
        item_count,
    })
}

pub async fn upload_and_import_xlsx(
    cfg: &TencentDocsConfig,
    file_name: &str,
    bytes: &[u8],
) -> Result<TencentDocImportResult, String> {
    let headers = auth_headers(cfg)?;
    let client = build_client()?;
    let file_md5 = md5_hex(bytes);
    let file_size = bytes.len().to_string();

    let pre_upload_url = format!("{}/openapi/drive/v2/files/upload", TENCENT_DOCS_BASE);
    let pre_resp = client
        .post(&pre_upload_url)
        .headers(headers.clone())
        .form(&[
            ("fileMD5", file_md5.as_str()),
            ("fileName", file_name),
            ("fileSize", file_size.as_str()),
        ])
        .send()
        .await
        .map_err(|err| format!("腾讯文档预上传请求失败: {}", err))?;
    let pre_status = pre_resp.status();
    let pre_text = pre_resp
        .text()
        .await
        .map_err(|err| format!("读取预上传响应失败: {}", err))?;
    if !pre_status.is_success() {
        return Err(format!("预上传返回 HTTP {}: {}", pre_status.as_u16(), pre_text));
    }
    let pre_json: Value = serde_json::from_str(&pre_text)
        .map_err(|err| format!("解析预上传响应失败: {}", err))?;
    let pre_data = check_api_envelope(&pre_json, "腾讯文档预上传")?;
    let cos_put_url = find_str_field(&pre_data, &["COSPutURL", "cosPutURL", "putURL", "uploadURL"])
        .ok_or_else(|| format!("预上传响应缺少 COSPutURL: {}", pre_data))?
        .to_string();
    let cos_file_key = find_str_field(&pre_data, &["COSFileKey", "cosFileKey", "fileKey"])
        .ok_or_else(|| format!("预上传响应缺少 COSFileKey: {}", pre_data))?
        .to_string();

    let custom = &pre_data["CustomHeader"];
    let mut upload = client.put(&cos_put_url).header(CONTENT_TYPE,
        custom["Content-Type"].as_str().unwrap_or("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"));
    if let Some(acl) = custom["x-cos-acl"].as_str() {
        upload = upload.header("x-cos-acl", acl);
    }
    let put_resp = upload
        .body(bytes.to_vec())
        .send()
        .await
        .map_err(|err| format!("上传 Excel 到腾讯云 COS 失败: {}", err))?;
    if !put_resp.status().is_success() {
        let code = put_resp.status().as_u16();
        let body = put_resp.text().await.unwrap_or_default();
        return Err(format!("上传 Excel 到 COS 返回 HTTP {}: {}", code, body));
    }

    let folder_id = effective_folder_id(cfg);
    let mut import_form = vec![
        ("fileMD5", file_md5.as_str()),
        ("COSFileKey", cos_file_key.as_str()),
        ("fileName", file_name),
    ];
    if folder_id != "/" {
        import_form.push(("parentfolderID", folder_id));
    }
    let import_url = format!("{}/openapi/drive/v2/files/async-import", TENCENT_DOCS_BASE);
    let import_resp = client
        .post(&import_url)
        .headers(headers.clone())
        .form(&import_form)
        .send()
        .await
        .map_err(|err| format!("发起腾讯文档异步导入失败: {}", err))?;
    let import_status = import_resp.status();
    let import_text = import_resp
        .text()
        .await
        .map_err(|err| format!("读取异步导入响应失败: {}", err))?;
    if !import_status.is_success() {
        return Err(format!(
            "发起异步导入返回 HTTP {}: {}",
            import_status.as_u16(),
            import_text
        ));
    }
    let import_json: Value = serde_json::from_str(&import_text)
        .map_err(|err| format!("解析异步导入响应失败: {}", err))?;
    let import_data = check_api_envelope(&import_json, "发起腾讯文档异步导入")?;

    if let Some(file_id) = find_str_field(&import_data, &["fileID", "ID", "id"]) {
        let doc_url = find_str_field(&import_data, &["url", "docURL", "shareURL"])
            .unwrap_or("")
            .to_string();
        return Ok(TencentDocImportResult {
            file_id: file_id.to_string(),
            doc_url,
        });
    }

    let operation_id = find_str_field(&import_data, &["progressQueryID"])
        .ok_or_else(|| "异步导入响应缺少 progressQueryID".to_string())?
        .to_string();

    let progress_url = format!("{}/openapi/drive/v2/files/import-progress", TENCENT_DOCS_BASE);
    for _ in 0..POLL_MAX_ATTEMPTS {
        tokio::time::sleep(Duration::from_millis(POLL_INTERVAL_MS)).await;
        let poll_resp = client
            .get(&progress_url)
            .headers(headers.clone())
            .query(&[("progressQueryID", operation_id.as_str())])
            .send()
            .await
            .map_err(|err| format!("轮询腾讯文档导入进度失败: {}", err))?;
        let poll_status = poll_resp.status();
        let poll_text = poll_resp
            .text()
            .await
            .map_err(|err| format!("读取导入进度响应失败: {}", err))?;
        if !poll_status.is_success() {
            return Err(format!(
                "查询导入进度返回 HTTP {}: {}",
                poll_status.as_u16(),
                poll_text
            ));
        }
        let poll_json: Value = serde_json::from_str(&poll_text)
            .map_err(|err| format!("解析导入进度响应失败: {}", err))?;
        let poll_data = check_api_envelope(&poll_json, "查询腾讯文档导入进度")?;

        if let Some(file_id) = find_str_field(&poll_data, &["fileID", "ID", "id"]) {
            let doc_url = find_str_field(&poll_data, &["url", "docURL", "shareURL"])
                .unwrap_or("")
                .to_string();
            return Ok(TencentDocImportResult {
                file_id: file_id.to_string(),
                doc_url,
            });
        }
        let progress = poll_data
            .get("progress")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        if progress >= 100 {
            return Err(format!("导入已完成但未返回 fileID: {}", poll_data));
        }
    }

    Err("腾讯文档异步导入超时，请稍后在腾讯文档中确认".to_string())
}

pub async fn export_xlsx_bytes(cfg: &TencentDocsConfig, file_id: &str) -> Result<Vec<u8>, String> {
    let headers = auth_headers(cfg)?;
    let client = build_client()?;
    let trimmed_id = file_id.trim();
    if trimmed_id.is_empty() {
        return Err("缺少腾讯文档 file_id".to_string());
    }

    let export_url = format!(
        "{}/openapi/drive/v2/files/{}/async-export",
        TENCENT_DOCS_BASE, trimmed_id
    );
    let export_resp = client
        .post(&export_url)
        .headers(headers.clone())
        .form(&[("exportType", "xlsx")])
        .send()
        .await
        .map_err(|err| format!("发起腾讯文档异步导出失败: {}", err))?;
    let export_status = export_resp.status();
    let export_text = export_resp
        .text()
        .await
        .map_err(|err| format!("读取异步导出响应失败: {}", err))?;
    if !export_status.is_success() {
        return Err(format!(
            "发起异步导出返回 HTTP {}: {}",
            export_status.as_u16(),
            export_text
        ));
    }
    let export_json: Value = serde_json::from_str(&export_text)
        .map_err(|err| format!("解析异步导出响应失败: {}", err))?;
    let export_data = check_api_envelope(&export_json, "发起腾讯文档异步导出")?;

    let download_url = if let Some(direct_url) = find_str_field(&export_data, &["url", "downloadURL"]) {
        direct_url.to_string()
    } else {
        let operation_id = find_str_field(&export_data, &["operationID", "operationId", "taskID"])
            .ok_or_else(|| format!("异步导出响应缺少 operationID: {}", export_data))?
            .to_string();
        let progress_url = format!(
            "{}/openapi/drive/v2/files/{}/export-progress",
            TENCENT_DOCS_BASE, trimmed_id
        );
        let mut resolved_url = None;
        for _ in 0..POLL_MAX_ATTEMPTS {
            tokio::time::sleep(Duration::from_millis(POLL_INTERVAL_MS)).await;
            let poll_resp = client
                .get(&progress_url)
                .headers(headers.clone())
                .query(&[("operationID", operation_id.as_str())])
                .send()
                .await
                .map_err(|err| format!("轮询腾讯文档导出进度失败: {}", err))?;
            let poll_status = poll_resp.status();
            let poll_text = poll_resp
                .text()
                .await
                .map_err(|err| format!("读取导出进度响应失败: {}", err))?;
            if !poll_status.is_success() {
                return Err(format!(
                    "查询导出进度返回 HTTP {}: {}",
                    poll_status.as_u16(),
                    poll_text
                ));
            }
            let poll_json: Value = serde_json::from_str(&poll_text)
                .map_err(|err| format!("解析导出进度响应失败: {}", err))?;
            let poll_data = check_api_envelope(&poll_json, "查询腾讯文档导出进度")?;
            if let Some(url) = find_str_field(&poll_data, &["url", "downloadURL"]) {
                resolved_url = Some(url.to_string());
                break;
            }
        }
        resolved_url.ok_or_else(|| "腾讯文档异步导出超时，未获取到下载地址".to_string())?
    };

    let download_resp = client
        .get(&download_url)
        .send()
        .await
        .map_err(|err| format!("下载腾讯文档导出文件失败: {}", err))?;
    if !download_resp.status().is_success() {
        return Err(format!(
            "下载导出文件返回 HTTP {}",
            download_resp.status().as_u16()
        ));
    }
    let bytes = download_resp
        .bytes()
        .await
        .map_err(|err| format!("读取导出文件字节流失败: {}", err))?;
    Ok(bytes.to_vec())
}

pub fn md5_hex(data: &[u8]) -> String {
    const SHIFTS: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
        5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
        4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
        6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const TABLE: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
        0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
        0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
        0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
        0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
        0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
        0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
    ];

    let mut a0: u32 = 0x67452301;
    let mut b0: u32 = 0xefcdab89;
    let mut c0: u32 = 0x98badcfe;
    let mut d0: u32 = 0x10325476;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = data.to_vec();
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_le_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut words = [0u32; 16];
        for (idx, word) in words.iter_mut().enumerate() {
            let offset = idx * 4;
            *word = u32::from_le_bytes([
                chunk[offset],
                chunk[offset + 1],
                chunk[offset + 2],
                chunk[offset + 3],
            ]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for round in 0..64 {
            let (f, g) = match round {
                0..=15 => ((b & c) | ((!b) & d), round),
                16..=31 => ((d & b) | ((!d) & c), (5 * round + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * round + 5) % 16),
                _ => (c ^ (b | (!d)), (7 * round) % 16),
            };
            let next_d = d;
            d = c;
            c = b;
            let sum = a
                .wrapping_add(f)
                .wrapping_add(TABLE[round])
                .wrapping_add(words[g]);
            b = b.wrapping_add(sum.rotate_left(SHIFTS[round]));
            a = next_d;
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }

    let mut digest = [0u8; 16];
    digest[0..4].copy_from_slice(&a0.to_le_bytes());
    digest[4..8].copy_from_slice(&b0.to_le_bytes());
    digest[8..12].copy_from_slice(&c0.to_le_bytes());
    digest[12..16].copy_from_slice(&d0.to_le_bytes());
    digest.iter().map(|byte| format!("{:02x}", byte)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_folders_and_documents() {
        let items = serde_json::json!([
            {"ID":"a","type":"folder","title":"台账"},
            {"ID":"b","type":"sheet","title":"表格","url":"https://docs.qq.com/sheet/test"},
            {"ID":"c","type":"doc","title":"文档","url":"https://example.org/"},
            {"type":"folder","title":"缺少编号"}
        ]);
        let folders: Vec<_> = items.as_array().unwrap().iter().filter_map(drive_entry).collect();
        assert_eq!(folders.len(), 3);
        assert!(folders[1].url.is_some());
        assert!(folders[2].url.is_none());
        assert_eq!(folders[0].id, "a");
    }

    #[test]
    fn computes_rfc1321_md5_vectors() {
        assert_eq!(md5_hex(b""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(md5_hex(b"abc"), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(
            md5_hex(b"message digest"),
            "f96b697d7cb7938d525a2f31aaf161d0"
        );
    }

    #[test]
    fn validates_required_tencent_docs_config() {
        let mut cfg = TencentDocsConfig::default();
        assert!(validate_config(&cfg).is_err());
        cfg.client_id = "cid".into();
        assert!(validate_config(&cfg).is_err());
        cfg.access_token = "tok".into();
        assert!(validate_config(&cfg).is_err());
        cfg.open_id = "oid".into();
        assert!(validate_config(&cfg).is_ok());
    }

    #[test]
    fn parses_api_envelope_and_nested_file_fields() {
        let ok_body = serde_json::json!({
            "ret": 0,
            "msg": "Succeed",
            "data": {
                "fileInfo": {
                    "ID": "300000000$xyz",
                    "url": "https://docs.qq.com/sheet/xyz"
                }
            }
        });
        let data = check_api_envelope(&ok_body, "测试").expect("ok");
        assert_eq!(find_str_field(&data, &["fileID", "ID"]), Some("300000000$xyz"));
        assert_eq!(find_str_field(&data, &["url"]), Some("https://docs.qq.com/sheet/xyz"));

        let err_body = serde_json::json!({ "ret": 401, "msg": "invalid token" });
        assert!(check_api_envelope(&err_body, "测试").is_err());
    }
}
