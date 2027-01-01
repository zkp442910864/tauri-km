use super::{
    auth_headers, effective_folder_id, folders, Directory, TencentDocsConfig, TENCENT_DOCS_BASE,
};
use crate::modules::mail::types::TencentDocSyncRecord;
use reqwest::{Client, RequestBuilder};
use serde_json::{json, Value};
use std::time::Duration;

async fn request(req: RequestBuilder) -> Result<Value, String> {
    let response = req.send().await.map_err(|_| "目录请求失败")?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status().as_u16()));
    }
    let body = response.json::<Value>().await.map_err(|_| "目录响应异常")?;
    if let Some(code) = body["code"].as_i64().filter(|n| *n != 0) {
        return Err(format!("腾讯文档错误码 {code}"));
    }
    Ok(body.get("data").cloned().unwrap_or(body))
}

fn rows_for(
    links: &[(String, String)],
    day: &str,
    ledger: &str,
    used: usize,
) -> Result<Vec<Value>, String> {
    let current = format!("客户台账_{day}");
    let mut rows = vec![
        json!({"values":[{"cellValue":{"text":"同目录台账"},"cellFormat":{"textFormat":{"bold":true}}}]}),
    ];
    for (name, link) in links {
        let mut url = reqwest::Url::parse(link).map_err(|_| "目录链接无效")?;
        let mut text = name.clone();
        if name == &current {
            url.set_query(None);
            url.query_pairs_mut().append_pair("tab", ledger);
            text.push_str("（当前）");
        }
        rows.push(json!({"values":[{"cellValue":{"link":{"url":url.as_str(),"text":text}}}]}));
    }
    if used.max(rows.len()) > 1000 {
        return Err("目录超过 1000 行".into());
    }
    rows.resize(
        used.max(rows.len()),
        json!({"values":[{"cellValue":{"text":""}}]}),
    );
    Ok(rows)
}

async fn update(
    client: &Client,
    file: &str,
    day: &str,
    links: &[(String, String)],
) -> Result<(), String> {
    let base = format!("{TENCENT_DOCS_BASE}/openapi/spreadsheet/v3/files/{file}");
    let meta = request(client.get(&base)).await?;
    let sheets = meta["properties"].as_array().ok_or("未读取到工作表")?;
    let find = |title: &str| sheets.iter().find(|s| s["title"] == title);
    let ledger = find("客户台账")
        .and_then(|s| s["sheetId"].as_str())
        .ok_or("缺少客户台账")?;
    let batch = |op: Value| {
        client
            .post(format!("{base}/batchUpdate"))
            .json(&json!({"requests":[op]}))
    };
    let created;
    let sheet = if let Some(sheet) = find("台账目录") {
        sheet
    } else {
        find("邮件快照").ok_or("无法确认台账格式")?;
        created = request(batch(
            json!({"addSheetRequest":{"title":"台账目录","rowCount":1000,"columnCount":1}}),
        ))
        .await?;
        &created["responses"][0]["addSheetResponse"]["properties"]
    };
    let id = sheet["sheetId"]
        .as_str()
        .filter(|id| !id.is_empty() && *id != ledger)
        .ok_or("目录工作表 ID 无效")?;
    let rows = rows_for(
        links,
        day,
        ledger,
        sheet["rowCount"].as_u64().unwrap_or(0) as usize,
    )?;
    let count = rows.len() as u64;
    // 腾讯文档会拼接已有富文本链接，先在同一批次重置目录单元格。
    let range = |values: Vec<Value>| {
        json!({"updateRangeRequest":{
            "sheetId":id,"gridData":{"startRow":0,"startColumn":0,"rows":values}
        }})
    };
    let blank = vec![json!({"values":[{"cellValue":{"text":""}}]}); rows.len()];
    let result = request(
        client
            .post(format!("{base}/batchUpdate"))
            .json(&json!({"requests":[range(blank),range(rows)]})),
    )
    .await?;
    if result["responses"][1]["updateRangeResponse"]["updatedCells"].as_u64() != Some(count) {
        return Err("目录写入行数未确认".into());
    }
    Ok(())
}

impl Directory {
    pub async fn refresh(
        mut self,
        cfg: &TencentDocsConfig,
        saved: &TencentDocSyncRecord,
    ) -> (usize, Option<String>) {
        if self.targets.is_empty() {
            return (0, None);
        }
        let url = if saved.doc_url.starts_with("https://docs.qq.com/") {
            saved.doc_url.clone()
        } else {
            let Some(url) = folders(cfg, effective_folder_id(cfg))
                .await
                .unwrap_or_default()
                .into_iter()
                .find(|e| e.id == saved.file_id)
                .and_then(|e| e.url)
            else {
                return (0, Some("未获取到新文档链接，历史目录未更新".into()));
            };
            url
        };
        for (name, link) in &mut self.links {
            if link.starts_with("internal:") {
                *name = format!("客户台账_{}", saved.date_key);
                *link = url.clone();
            }
        }
        let start = usize::from(self.links[0].0.starts_with("打开云端"));
        self.links[start..].sort_by(|a, b| b.0.cmp(&a.0));
        let Ok(headers) = auth_headers(cfg) else {
            return (0, Some("目录授权无效".into()));
        };
        let Ok(client) = Client::builder()
            .default_headers(headers)
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()
        else {
            return (0, Some("无法初始化目录请求".into()));
        };
        let mut updated = 0;
        let mut failed = Vec::new();
        for (day, file) in self.targets {
            match update(&client, &file, &day, &self.links).await {
                Ok(()) => updated += 1,
                Err(error) => failed.push(format!("{day}（{error}）")),
            }
        }
        let warning = (!failed.is_empty()).then(|| {
            format!(
                "历史目录未同步：{}。请检查在线表格读写授权，下次导出会重新同步",
                failed.join("、")
            )
        });
        (updated, warning)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn historical_directory_only_writes_column_a_and_marks_its_own_date() {
        let links = vec![
            (
                "客户台账_2027-01-01".into(),
                "https://docs.qq.com/sheet/new".into(),
            ),
            (
                "客户台账_2026-12-30".into(),
                "https://docs.qq.com/sheet/old?tab=wrong".into(),
            ),
        ];
        let rows = rows_for(&links, "2026-12-30", "ledger", 4).unwrap();
        assert!(rows
            .iter()
            .all(|row| row["values"].as_array().unwrap().len() == 1));
        assert_eq!(rows[1]["values"][0]["cellValue"]["link"]["url"], links[0].1);
        assert_eq!(
            rows[2]["values"][0]["cellValue"]["link"]["text"],
            "客户台账_2026-12-30（当前）"
        );
        assert_eq!(
            rows[2]["values"][0]["cellValue"]["link"]["url"],
            "https://docs.qq.com/sheet/old?tab=ledger"
        );
        assert_eq!(rows[3]["values"][0]["cellValue"]["text"], "");
    }
}
