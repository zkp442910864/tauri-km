import { invoke } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import { readFile, writeFile } from '@tauri-apps/plugin-fs';
import { log_error } from '@/utils';
import type {
    BridgeStatus,
    CustomerMailRecord,
    CustomerMailReplyQueueItem,
    CustomerMailSnapshot,
    MailAssistantConfig,
    MailPromptHistoryItem,
    MailPromptKind,
    QueueImportResult,
    ReplyQueueStatus,
    TencentDocSyncRecord,
    TencentDocsTestResult,
    UpsertResult
} from '@shared/mail/types';

export const run_logged = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    try {
        return await fn();
    }
    catch (error) {
        const key = log_error.save_error({ error, error_message: String(error), error_flag: label, });
        log_error.push_log(`${label}失败: ${key}`, { error: true, is_fill_row: true, });
        throw error;
    }
};

export const get_config = () => invoke<MailAssistantConfig>('mail_get_config');
export const save_config = (config: MailAssistantConfig) => invoke<MailAssistantConfig>('mail_save_config', { config, });
export const get_bridge_status = () => invoke<BridgeStatus>('mail_bridge_status');
export const restart_bridge = () => invoke<BridgeStatus>('mail_bridge_restart');
export const list_ai_models = (ai: MailAssistantConfig['ai']) => invoke<string[]>('mail_ai_models', { ai, });
export const test_ai = () => invoke<{ ok: boolean; model: string }>('mail_ai_test');
export const query_records = (params: {
    email: string;
    order_no: string;
    phone: string;
    start_at?: number | null;
    end_at?: number | null;
}) =>
    invoke<CustomerMailRecord[]>('mail_records_query', {
        email: params.email,
        order_no: params.order_no,
        phone: params.phone,
        start_at: params.start_at ?? null,
        end_at: params.end_at ?? null,
    });
export const query_snapshots = (recordId: number) =>
    invoke<CustomerMailSnapshot[]>('mail_record_snapshots', { record_id: recordId, });
export const upsert_record = (input: Record<string, unknown>) => invoke<UpsertResult>('mail_record_upsert', { input, });
export const update_record = (record: CustomerMailRecord) => invoke<void>('mail_record_update', { record, });
export const delete_record = (id: number) => invoke<void>('mail_record_delete', { id, });
export const prompt_history = (accountId: string, kind: MailPromptKind) =>
    invoke<MailPromptHistoryItem[]>('mail_prompt_history', { account_id: accountId, kind, });
export const save_prompt = (accountId: string, kind: MailPromptKind, content: string) =>
    invoke<MailAssistantConfig>('mail_prompt_save', { account_id: accountId, kind, content, });
export const restore_prompt = (historyId: string) => invoke<MailAssistantConfig>('mail_prompt_restore', { history_id: historyId, });
export const launch_browser = (accountId: string) => invoke<string>('mail_browser_launch', { account_id: accountId, });
export const prepare_cft = () => invoke<string>('mail_cft_prepare');
export const bind_code = (accountId: string) => invoke<string>('mail_bind_code', { account_id: accountId, });
export const pick_folder = async () => {
    const path = await open({ directory: true, title: '选择浏览器用户目录', });
    return path ?? '';
};

export const export_xlsx = async (records: CustomerMailRecord[]): Promise<boolean> => {
    const path = await save({
        defaultPath: 'customer_mail_records.xlsx',
        filters: [{ name: 'Excel', extensions: ['xlsx',], },],
    });
    if (!path) {
        return false;
    }
    const tz_offset_minutes = -new Date().getTimezoneOffset();
    const bytes = await invoke<number[]>('mail_records_export_xlsx', {
        records,
        tz_offset_minutes,
    });
    await writeFile(path, new Uint8Array(bytes));
    return true;
};

export const import_queue_xlsx = async (): Promise<QueueImportResult | null> => {
    const selected = await open({
        directory: false,
        multiple: false,
        title: '选择已填写「建议操作」的 Excel 文件',
        filters: [{ name: 'Excel', extensions: ['xlsx',], },],
    });
    if (!selected || Array.isArray(selected)) {
        return null;
    }
    const raw = await readFile(selected);
    return invoke<QueueImportResult>('mail_queue_import_xlsx', {
        bytes: Array.from(raw),
    });
};

export const query_queue = (status?: ReplyQueueStatus | 'all') =>
    invoke<CustomerMailReplyQueueItem[]>('mail_queue_query', {
        status: status && status !== 'all' ? status : null,
    });

export const generate_queue = (ids: number[]) =>
    invoke<CustomerMailReplyQueueItem[]>('mail_queue_generate', { ids, });

export const update_queue_item = (input: {
    id: number;
    suggested_action?: string;
    reply_text?: string;
    reply_zh?: string;
    status?: ReplyQueueStatus;
}) => invoke<CustomerMailReplyQueueItem>('mail_queue_update', { input, });

export const mark_queue_ready = (ids: number[]) =>
    invoke<number>('mail_queue_mark_ready', { ids, });

export const delete_queue_item = (id: number) =>
    invoke<void>('mail_queue_delete', { id, });

export interface TencentDriveEntry {
    id: string;
    title: string;
    kind: string;
    owner: string | null;
    modified: number | null;
    url: string | null;
}

export const list_tencent_folders = (folder_id: string) =>
    invoke<TencentDriveEntry[]>('mail_tencent_docs_folders', { folder_id, });

export const test_tencent_docs = () =>
    invoke<TencentDocsTestResult>('mail_tencent_docs_test');

export const list_tencent_doc_syncs = () =>
    invoke<TencentDocSyncRecord[]>('mail_tencent_docs_sync_list');

export const export_tencent_doc_day = (date_key: string, replace_file_id?: string) => {
    const tz_offset_minutes = -new Date().getTimezoneOffset();
    return invoke<TencentDocSyncRecord & { directory_updated: number; directory_warning: string | null }>('mail_tencent_docs_export_day', {
        date_key,
        replace_file_id: replace_file_id ?? null,
        tz_offset_minutes,
    });
};

export const import_tencent_doc_day = (date_key: string) =>
    invoke<QueueImportResult>('mail_tencent_docs_import_day', { date_key, });

export const delete_tencent_doc_sync = (date_key: string) =>
    invoke<void>('mail_tencent_docs_sync_delete', { date_key, });
