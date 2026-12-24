use super::types::{parse_snapshot_attachments, CustomerMailRecord, CustomerMailSnapshot};
use calamine::{open_workbook_from_rs, Data, Reader, Xlsx};
use rust_xlsxwriter::{Color, Format, FormatAlign, FormatBorder, Workbook};
use std::collections::HashMap;
use std::io::Cursor;

const MAX_COL_WIDTH_PX: u16 = 300;
const MIN_COL_WIDTH_PX: u16 = 72;
const SUGGESTED_ACTION_MIN_WIDTH_PX: u16 = 160;
const MAX_EXCEL_CELL_CHARS: usize = 32_000;
const SUGGESTED_ACTION_BG_HEX: u32 = 0xF5C6C4;
const SUGGESTED_ACTION_FG_HEX: u32 = 0x000000;

#[derive(Debug, Clone)]
pub struct ImportedActionRow {
    pub snapshot_id: Option<i64>,
    pub row_number: usize,
    pub record_id: Option<i64>,
    pub customer_email: String,
    pub order_no: Option<String>,
    pub suggested_action: String,
}

#[derive(Debug, Clone)]
pub struct ParsedImportXlsx {
    pub rows: Vec<ImportedActionRow>,
    pub skipped_empty_action: usize,
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    (year + if month <= 2 { 1 } else { 0 }, month, day)
}

fn format_timestamp_ms(ms: i64, tz_offset_minutes: i32) -> String {
    if ms <= 0 {
        return String::new();
    }
    let adjusted_secs = (ms / 1_000) + (tz_offset_minutes as i64) * 60;
    let days = adjusted_secs.div_euclid(86_400);
    let secs_of_day = adjusted_secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;
    format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}", year, month, day, hour, minute, second)
}

fn estimate_text_width_px(text: &str) -> u16 {
    let max_line_px = text
        .lines()
        .map(|line| {
            line.chars()
                .map(|ch| if ch.is_ascii() { 8u32 } else { 15u32 })
                .sum::<u32>()
        })
        .max()
        .unwrap_or(0);
    (max_line_px + 22).clamp(MIN_COL_WIDTH_PX as u32, MAX_COL_WIDTH_PX as u32) as u16
}

fn truncate_excel_cell(text: &str) -> String {
    let count = text.chars().count();
    if count <= MAX_EXCEL_CELL_CHARS {
        return text.to_string();
    }
    let prefix: String = text.chars().take(MAX_EXCEL_CELL_CHARS).collect();
    format!("{}\n[内容过长已截断]", prefix)
}

fn update_width(widths: &mut [u16], col: usize, text: &str) {
    let px = estimate_text_width_px(text);
    if px > widths[col] {
        widths[col] = px.min(MAX_COL_WIDTH_PX);
    }
}

pub fn build_records_xlsx(
    records: &[CustomerMailRecord],
    snapshots: &[CustomerMailSnapshot],
    tz_offset_minutes: i32,
) -> Result<Vec<u8>, String> {
    build_linked_xlsx(records, snapshots, tz_offset_minutes, &[])
}

pub fn build_linked_xlsx(
    records: &[CustomerMailRecord],
    snapshots: &[CustomerMailSnapshot],
    tz_offset_minutes: i32,
    links: &[(String, String)],
) -> Result<Vec<u8>, String> {
    let mut workbook = Workbook::new();

    let header_format = Format::new()
        .set_bold()
        .set_align(FormatAlign::Center)
        .set_align(FormatAlign::VerticalCenter)
        .set_background_color(Color::RGB(0xEEF2F7))
        .set_border(FormatBorder::Thin);
    let action_header_format = Format::new()
        .set_bold()
        .set_align(FormatAlign::Center)
        .set_align(FormatAlign::VerticalCenter)
        .set_background_color(Color::RGB(SUGGESTED_ACTION_BG_HEX))
        .set_font_color(Color::RGB(SUGGESTED_ACTION_FG_HEX))
        .set_border(FormatBorder::Thin);
    let cell_format = Format::new()
        .set_text_wrap()
        .set_align(FormatAlign::Top);
    let action_cell_format = Format::new()
        .set_text_wrap()
        .set_align(FormatAlign::Top)
        .set_background_color(Color::RGB(SUGGESTED_ACTION_BG_HEX))
        .set_font_color(Color::RGB(SUGGESTED_ACTION_FG_HEX));
    let link_format = Format::new()
        .set_text_wrap()
        .set_align(FormatAlign::Top)
        .set_font_color(Color::RGB(0x1677FF))
        .set_underline(rust_xlsxwriter::FormatUnderline::Single);

    let mut record_order_map: HashMap<i64, String> = HashMap::new();
    for record in records {
        record_order_map.insert(record.id, record.order_no.clone().unwrap_or_default());
    }

    let mut snapshot_groups: HashMap<i64, Vec<&CustomerMailSnapshot>> = HashMap::new();
    for snapshot in snapshots {
        snapshot_groups.entry(snapshot.record_id).or_default().push(snapshot);
    }

    let mut ordered_snapshots: Vec<&CustomerMailSnapshot> = Vec::new();
    let mut first_snapshot_row: HashMap<i64, u32> = HashMap::new();
    for record in records {
        if let Some(items) = snapshot_groups.get(&record.id) {
            if !items.is_empty() {
                let excel_row = (ordered_snapshots.len() + 2) as u32;
                first_snapshot_row.insert(record.id, excel_row);
                ordered_snapshots.extend(items.iter().copied());
            }
        }
    }

    let main_headers = [
        "ID",
        "客户邮箱",
        "客户信息",
        "客户摘要",
        "创建时间",
        "更新时间",
        "建议操作",
    ];
    let action_col = main_headers.len() - 1;
    let mut main_widths = vec![MIN_COL_WIDTH_PX; main_headers.len()];
    main_widths[action_col] = SUGGESTED_ACTION_MIN_WIDTH_PX;

    let main_sheet = workbook.add_worksheet();
    main_sheet
        .set_name("客户台账")
        .map_err(|err| format!("创建客户台账工作表失败: {}", err))?;
    main_sheet.set_freeze_panes(1, 0).map_err(|err| err.to_string())?;

    for (col, title) in main_headers.iter().enumerate() {
        let fmt = if col == action_col { &action_header_format } else { &header_format };
        main_sheet
            .write_string_with_format(0, col as u16, *title, fmt)
            .map_err(|err| err.to_string())?;
        update_width(&mut main_widths, col, title);
    }

    let snapshot_col = main_headers.len() as u16;
    main_sheet.write_string(0, snapshot_col, "快照ID").map_err(|err| err.to_string())?;
    main_sheet.set_column_hidden(snapshot_col).map_err(|err| err.to_string())?;
    for (index, record) in records.iter().enumerate() {
        if let Some(snapshot) = snapshot_groups.get(&record.id).and_then(|items| items.first()) {
            main_sheet.write_number((index * 2 + 1) as u32, snapshot_col, snapshot.id as f64)
                .map_err(|err| err.to_string())?;
        }
        let row = (index * 2 + 1) as u32;
        let snapshot_row = row + 1;
        let id_str = record.id.to_string();
        let name = record.customer_name.as_deref().unwrap_or_default();
        let order_no = record.order_no.as_deref().unwrap_or_default();
        let phone = record.phone.as_deref().unwrap_or_default();
        let address = record.address.as_deref().unwrap_or_default();
        let summary = truncate_excel_cell(&record.summary);
        let created_at = format_timestamp_ms(record.created_at, tz_offset_minutes);
        let updated_at = format_timestamp_ms(record.updated_at, tz_offset_minutes);
        let snap_count = snapshot_groups.get(&record.id).map(|items| items.len()).unwrap_or(0);

        main_sheet
            .merge_range(row, 0, snapshot_row, 0, "", &cell_format)
            .map_err(|err| err.to_string())?;
        main_sheet.write_number_with_format(row, 0, record.id as f64, &cell_format).map_err(|err| err.to_string())?;
        main_sheet
            .merge_range(row, 1, snapshot_row, 1, &record.customer_email, &cell_format)
            .map_err(|err| err.to_string())?;
        let details = truncate_excel_cell(&format!(
            "客户姓名：{name}\n订单号：{order_no}\n联系电话：{phone}\n收货地址：{address}"
        ));
        main_sheet
            .write_string_with_format(row, 2, &details, &cell_format)
            .map_err(|err| err.to_string())?;
        let snapshot_line = if let Some(target_row) = first_snapshot_row.get(&record.id) {
            let label = format!("邮件快照：共 {snap_count} 条（点击查看）");
            let url = format!("internal:'邮件快照'!A{target_row}");
            main_sheet
                .write_url_with_options(snapshot_row, 2, url.as_str(), label.as_str(), "查看邮件快照", Some(&link_format))
                .map_err(|err| err.to_string())?;
            label
        } else {
            main_sheet
                .write_string_with_format(snapshot_row, 2, "邮件快照：无", &cell_format)
                .map_err(|err| err.to_string())?;
            "邮件快照：无".to_string()
        };

        update_width(&mut main_widths, 0, &id_str);
        update_width(&mut main_widths, 1, &record.customer_email);
        for (col, value) in [(3, &summary), (4, &created_at), (5, &updated_at)] {
            main_sheet
                .merge_range(row, col, snapshot_row, col, value, &cell_format)
                .map_err(|err| err.to_string())?;
            update_width(&mut main_widths, col as usize, value);
        }
        update_width(&mut main_widths, 2, &details);
        update_width(&mut main_widths, 2, &snapshot_line);
        main_sheet
            .merge_range(row, action_col as u16, snapshot_row, action_col as u16, "", &action_cell_format)
            .map_err(|err| err.to_string())?;
    }

    for (col, width_px) in main_widths.iter().enumerate() {
        main_sheet
            .set_column_width_pixels(col as u16, (*width_px).min(MAX_COL_WIDTH_PX))
            .map_err(|err| err.to_string())?;
    }
    // 主表每条记录跨两行，逐行筛选或排序会拆散客户与快照。
    let snap_headers = ["台账ID", "快照信息", "邮件原文", "附件"];
    let mut snap_widths = vec![MIN_COL_WIDTH_PX; snap_headers.len()];

    let snap_sheet = workbook.add_worksheet();
    snap_sheet
        .set_name("邮件快照")
        .map_err(|err| format!("创建邮件快照工作表失败: {}", err))?;
    snap_sheet.set_freeze_panes(1, 0).map_err(|err| err.to_string())?;

    for (col, title) in snap_headers.iter().enumerate() {
        snap_sheet
            .write_string_with_format(0, col as u16, *title, &header_format)
            .map_err(|err| err.to_string())?;
        update_width(&mut snap_widths, col, title);
    }

    for (index, snapshot) in ordered_snapshots.iter().enumerate() {
        let row = (index + 1) as u32;
        let record_id_str = snapshot.record_id.to_string();
        let order_no = record_order_map.get(&snapshot.record_id).map(|item| item.as_str()).unwrap_or_default();
        let subject = snapshot.subject.as_deref().unwrap_or_default();
        let sender = snapshot.sender.as_deref().unwrap_or_default();
        let body = truncate_excel_cell(&snapshot.body);
        let created_at = format_timestamp_ms(snapshot.created_at, tz_offset_minutes);
        let attachments = parse_snapshot_attachments(&snapshot.extracted_json);

        snap_sheet.write_number_with_format(row, 0, snapshot.record_id as f64, &cell_format).map_err(|err| err.to_string())?;
        let info = truncate_excel_cell(&format!(
            "客户邮箱：{}\n订单号：{order_no}\n邮件主题：{subject}\n发件人：{sender}\n快照时间：{created_at}",
            snapshot.customer_email
        ));
        snap_sheet.write_string_with_format(row, 1, &info, &cell_format).map_err(|err| err.to_string())?;
        snap_sheet.write_string_with_format(row, 2, &body, &cell_format).map_err(|err| err.to_string())?;

        if attachments.is_empty() {
            snap_sheet.write_string_with_format(row, 3, "", &cell_format).map_err(|err| err.to_string())?;
        } else if attachments.len() == 1 {
            if let Some(url) = attachments[0].url.as_deref() {
                snap_sheet
                    .write_url_with_options(row, 3, url, attachments[0].name.as_str(), url, Some(&link_format))
                    .map_err(|err| err.to_string())?;
                update_width(&mut snap_widths, 3, &attachments[0].name);
            } else {
                let text = truncate_excel_cell(&attachments[0].name);
                snap_sheet.write_string_with_format(row, 3, &text, &cell_format).map_err(|err| err.to_string())?;
                update_width(&mut snap_widths, 3, &text);
            }
        } else {
            let formatted = attachments
                .iter()
                .map(|item| match item.url.as_deref() {
                    Some(url) => format!("{}: {}", item.name, url),
                    None => item.name.clone(),
                })
                .collect::<Vec<_>>()
                .join("\n");
            let text = truncate_excel_cell(&formatted);
            snap_sheet.write_string_with_format(row, 3, &text, &cell_format).map_err(|err| err.to_string())?;
            update_width(&mut snap_widths, 3, &text);
        }

        update_width(&mut snap_widths, 0, &record_id_str);
        update_width(&mut snap_widths, 1, &info);
        update_width(&mut snap_widths, 2, &body);
    }

    for (col, width_px) in snap_widths.iter().enumerate() {
        snap_sheet
            .set_column_width_pixels(col as u16, (*width_px).min(MAX_COL_WIDTH_PX))
            .map_err(|err| err.to_string())?;
    }
    let snap_last_row = ordered_snapshots.len() as u32;
    snap_sheet
        .autofilter(0, 0, snap_last_row, (snap_headers.len() - 1) as u16)
        .map_err(|err| err.to_string())?;

    if !links.is_empty() {
        let sheet = workbook.add_worksheet();
        sheet.set_name("台账目录").map_err(|err| err.to_string())?;
        sheet.set_column_width_pixels(0, 360).map_err(|err| err.to_string())?;
        sheet.write_string_with_format(0, 0, "同目录台账（导出时）", &header_format)
            .map_err(|err| err.to_string())?;
        for (index, (title, url)) in links.iter().enumerate() {
            let row = index as u32 + 1;
            sheet.set_row_height(row, 24).map_err(|err| err.to_string())?;
            sheet.write_url_with_options(row, 0, url.as_str(), title.as_str(), "打开", Some(&link_format))
                .map_err(|err| err.to_string())?;
        }
    }
    workbook
        .save_to_buffer()
        .map_err(|err| format!("生成 Excel 文件失败: {}", err))
}

fn cell_to_string(cell: &Data) -> String {
    match cell {
        Data::Empty => String::new(),
        Data::String(value) => value.trim().to_string(),
        Data::Int(value) => value.to_string(),
        Data::Float(value) => {
            if value.fract() == 0.0 {
                format!("{}", *value as i64)
            } else {
                value.to_string()
            }
        }
        Data::Bool(value) => value.to_string(),
        other => other.to_string().trim().to_string(),
    }
}

fn cell_to_i64(cell: &Data) -> Option<i64> {
    match cell {
        Data::Int(value) if *value > 0 => Some(*value),
        Data::Float(value) if *value > 0.0 && value.fract() == 0.0 => Some(*value as i64),
        Data::String(value) => value.trim().parse::<i64>().ok().filter(|id| *id > 0),
        _ => None,
    }
}

pub fn parse_import_xlsx(bytes: &[u8]) -> Result<ParsedImportXlsx, String> {
    let cursor = Cursor::new(bytes);
    let mut workbook: Xlsx<_> = open_workbook_from_rs(cursor)
        .map_err(|err| format!("解析 Excel 文件失败: {}", err))?;
    let sheet_name = if workbook.sheet_names().iter().any(|name| name == "客户台账") {
        "客户台账".to_string()
    } else {
        workbook
            .sheet_names()
            .first()
            .cloned()
            .ok_or_else(|| "Excel 文件不包含工作表".to_string())?
    };
    let range = workbook
        .worksheet_range(&sheet_name)
        .map_err(|err| format!("读取工作表失败: {}", err))?;

    let mut rows_iter = range.rows();
    let header_row = rows_iter
        .next()
        .ok_or_else(|| "Excel 工作表为空".to_string())?;

    let mut id_col: Option<usize> = None;
    let mut email_col: Option<usize> = None;
    let snapshot_col = header_row.iter().position(|cell| cell_to_string(cell) == "快照ID");
    let mut info_col = None;
    let mut order_col: Option<usize> = None;
    let mut action_col: Option<usize> = None;

    for (idx, cell) in header_row.iter().enumerate() {
        let title = cell_to_string(cell);
        let lower = title.to_ascii_lowercase();
        if title == "ID" || lower == "id" {
            id_col = Some(idx);
        } else if title == "客户邮箱" || lower == "customer_email" || lower == "email" {
            email_col = Some(idx);
        } else if title == "客户信息" {
            info_col = Some(idx);
        } else if title == "订单号" || lower == "order_no" {
            order_col = Some(idx);
        } else if title == "建议操作" || lower == "suggested_action" {
            action_col = Some(idx);
        }
    }

    let action_idx = action_col.ok_or_else(|| "Excel 缺少「建议操作」列".to_string())?;
    if id_col.is_none() && email_col.is_none() {
        return Err("Excel 至少需要包含「ID」或「客户邮箱」列".to_string());
    }

    let mut rows = Vec::new();
    let mut skipped_empty_action = 0usize;
    for (row_offset, row) in rows_iter.enumerate() {
        let is_snapshot_row = info_col
            .and_then(|idx| row.get(idx))
            .is_some_and(|cell| cell_to_string(cell).starts_with("邮件快照："));
        if is_snapshot_row {
            continue;
        }
        let suggested_action = row
            .get(action_idx)
            .map(cell_to_string)
            .unwrap_or_default();
        if suggested_action.is_empty() {
            skipped_empty_action += 1;
            continue;
        }
        let record_id = id_col.and_then(|idx| row.get(idx)).and_then(cell_to_i64);
        let customer_email = email_col
            .and_then(|idx| row.get(idx))
            .map(cell_to_string)
            .unwrap_or_default();
        let order_no = order_col
            .and_then(|idx| row.get(idx))
            .map(cell_to_string)
            .or_else(|| {
                let info = cell_to_string(row.get(info_col?)?);
                info.lines().find_map(|line| line.strip_prefix("订单号："))
                    .map(|value| value.trim().to_owned())
            })
            .filter(|value| !value.is_empty());
        rows.push(ImportedActionRow {
            snapshot_id: snapshot_col.and_then(|idx| row.get(idx)).and_then(cell_to_i64),
            row_number: row_offset + 2,
            record_id,
            customer_email,
            order_no,
            suggested_action,
        });
    }

    Ok(ParsedImportXlsx {
        rows,
        skipped_empty_action,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_dual_sheet_xlsx_and_caps_column_width() {
        assert_eq!(estimate_text_width_px(&"很长的内容".repeat(100)), MAX_COL_WIDTH_PX);
        assert!(estimate_text_width_px("ID") >= MIN_COL_WIDTH_PX);

        let record = CustomerMailRecord {
            id: 7,
            account_id: "acc".into(),
            customer_email: "buyer@example.com".into(),
            customer_name: Some("Alice".into()),
            order_no: Some("111-2222222-3333333".into()),
            phone: Some("(912)-227-0576".into()),
            address: Some("257 Canada Dr, Camden, SC 29020".into()),
            summary: "客户反馈键盘连接不稳定，请求换货。".into(),
            source_subject: Some("New customer message".into()),
            created_at: 1_765_296_000_000,
            updated_at: 1_765_296_060_000,
        };
        let snapshot = CustomerMailSnapshot {
            id: 1,
            record_id: 7,
            account_id: "acc".into(),
            customer_email: "buyer@example.com".into(),
            subject: Some("New customer message".into()),
            sender: Some("mailer@shopify.com".into()),
            body: "Hello, my keyboard flickers.".into(),
            extracted_json: "{}".into(),
            created_at: 1_765_296_060_000,
        };

        let bytes = build_records_xlsx(&[record], &[snapshot], 480).expect("xlsx bytes");
        assert!(bytes.starts_with(b"PK\x03\x04"));
        assert!(bytes.len() > 1000);

        let cursor = Cursor::new(bytes.as_slice());
        let mut wb: Xlsx<_> = open_workbook_from_rs(cursor).expect("read xlsx");
        let range = wb.worksheet_range("客户台账").expect("sheet");
        let headers: Vec<String> = range.rows().next().expect("header").iter().map(cell_to_string).collect();
        assert_eq!(headers, ["ID", "客户邮箱", "客户信息", "客户摘要", "创建时间", "更新时间", "建议操作", "快照ID"]);
        assert_eq!(cell_to_i64(&range[(1, 7)]), Some(1));
        assert_eq!(cell_to_string(&range[(1, 2)]),
            "客户姓名：Alice\n订单号：111-2222222-3333333\n联系电话：(912)-227-0576\n收货地址：257 Canada Dr, Camden, SC 29020");
        assert_eq!(cell_to_string(&range[(2, 2)]), "邮件快照：共 1 条（点击查看）");

        let snapshots = wb.worksheet_range("邮件快照").expect("snapshot sheet");
        assert_eq!(snapshots.width(), 4);
        assert_eq!(cell_to_string(&snapshots[(0, 1)]), "快照信息");
        assert_eq!(cell_to_string(&snapshots[(0, 3)]), "附件");
        assert_eq!(cell_to_string(&snapshots[(1, 1)]), format!(
            "客户邮箱：buyer@example.com\n订单号：111-2222222-3333333\n邮件主题：New customer message\n发件人：mailer@shopify.com\n快照时间：{}",
            format_timestamp_ms(1_765_296_060_000, 480)
        ));
        assert_eq!(cell_to_string(&snapshots[(1, 2)]), "Hello, my keyboard flickers.");
        assert_eq!(cell_to_string(&snapshots[(1, 3)]), "");

        let parsed = parse_import_xlsx(&bytes).expect("parse empty action");
        assert_eq!(parsed.rows.len(), 0);
        assert_eq!(parsed.skipped_empty_action, 1);
    }

    #[test]
    fn exports_snapshot_attachments_column() {
        let record = CustomerMailRecord {
            id: 9,
            account_id: "acc".into(),
            customer_email: "video@example.com".into(),
            customer_name: None,
            order_no: None,
            phone: None,
            address: None,
            summary: "附带视频".into(),
            source_subject: Some("Video".into()),
            created_at: 1_765_296_000_000,
            updated_at: 1_765_296_060_000,
        };
        let single = CustomerMailSnapshot {
            id: 1,
            record_id: 9,
            account_id: "acc".into(),
            customer_email: "video@example.com".into(),
            subject: Some("Video 1".into()),
            sender: None,
            body: "See attachment".into(),
            extracted_json: serde_json::json!({
                "attachments": [
                    { "name": "1000002069.mp4", "url": "https://drive.google.com/file/d/abc/view" }
                ]
            }).to_string(),
            created_at: 1_765_296_060_000,
        };
        let multi = CustomerMailSnapshot {
            id: 2,
            record_id: 9,
            account_id: "acc".into(),
            customer_email: "video@example.com".into(),
            subject: Some("Video 2".into()),
            sender: None,
            body: "Two attachments".into(),
            extracted_json: serde_json::json!({
                "attachments": [
                    { "name": "clip.mp4", "url": "https://drive.google.com/file/d/xyz/view" },
                    { "name": "invoice.pdf", "url": null }
                ]
            }).to_string(),
            created_at: 1_765_296_070_000,
        };
        let bytes = build_records_xlsx(&[record], &[single, multi], 480).expect("xlsx");
        let mut wb: Xlsx<_> = open_workbook_from_rs(Cursor::new(bytes)).expect("read xlsx");
        let snapshots = wb.worksheet_range("邮件快照").expect("snapshot sheet");
        assert_eq!(cell_to_string(&snapshots[(1, 3)]), "1000002069.mp4");
        assert_eq!(
            cell_to_string(&snapshots[(2, 3)]),
            "clip.mp4: https://drive.google.com/file/d/xyz/view\ninvoice.pdf"
        );
    }

    #[test]
    fn directory_links_keep_ledger_first() {
        let links = vec![
            ("当前台账".into(), "internal:'客户台账'!A1".into()),
            ("客户台账_2026-12-09".into(), "https://docs.qq.com/sheet/test".into()),
        ];
        let bytes = build_linked_xlsx(&[], &[], 480, &links).unwrap();
        let mut wb: Xlsx<_> = open_workbook_from_rs(Cursor::new(bytes)).unwrap();
        assert_eq!(wb.sheet_names(), ["客户台账", "邮件快照", "台账目录"]);
        let sheet = wb.worksheet_range("台账目录").unwrap();
        assert_eq!(cell_to_string(&sheet[(2, 0)]), links[1].0);
    }

    #[test]
    fn parses_import_xlsx_with_suggested_action() {
        let mut wb = Workbook::new();
        let ws = wb.add_worksheet();
        ws.set_name("客户台账").unwrap();
        ws.write_string(0, 0, "ID").unwrap();
        ws.write_string(0, 1, "客户邮箱").unwrap();
        ws.write_string(0, 2, "订单号").unwrap();
        ws.write_string(0, 3, "建议操作").unwrap();

        ws.write_number(1, 0, 12.0).unwrap();
        ws.write_string(1, 1, "a@example.com").unwrap();
        ws.write_string(1, 2, "111-2222222-3333333").unwrap();
        ws.write_string(1, 3, "安排免费补发新键盘并请确认地址").unwrap();

        ws.write_number(2, 0, 13.0).unwrap();
        ws.write_string(2, 1, "b@example.com").unwrap();
        ws.write_string(2, 2, "").unwrap();
        ws.write_string(2, 3, "   ").unwrap();

        let buf = wb.save_to_buffer().unwrap();
        let parsed = parse_import_xlsx(&buf).expect("parse");
        assert_eq!(parsed.rows.len(), 1);
        assert_eq!(parsed.skipped_empty_action, 1);
        assert_eq!(parsed.rows[0].record_id, Some(12));
        assert_eq!(parsed.rows[0].customer_email, "a@example.com");
        assert_eq!(parsed.rows[0].order_no.as_deref(), Some("111-2222222-3333333"));
        assert_eq!(parsed.rows[0].suggested_action, "安排免费补发新键盘并请确认地址");
    }

    #[test]
    fn imports_order_from_customer_info() {
        let mut wb = Workbook::new();
        let ws = wb.add_worksheet();
        ws.write_string(0, 0, "ID").unwrap();
        ws.write_string(0, 1, "客户信息").unwrap();
        ws.write_string(0, 2, "建议操作").unwrap();
        ws.write_number(1, 0, 7.0).unwrap();
        ws.write_string(1, 1, "客户姓名：Alice\n订单号：001-23\n邮件快照：无").unwrap();
        ws.write_string(1, 2, "补发").unwrap();
        let parsed = parse_import_xlsx(&wb.save_to_buffer().unwrap()).unwrap();
        assert_eq!(parsed.rows[0].order_no.as_deref(), Some("001-23"));
    }
}
