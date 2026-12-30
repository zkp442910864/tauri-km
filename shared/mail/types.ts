export type MailPromptKind = 'reply' | 'extract' | 'optimize';

export interface MailAccount {
    id: string;
    name: string;
    email: string;
    password: string;
    mail_url: string;
    profile_dir: string;
    chrome_path: string;
    keywords: string[];
    reply_prompt: string;
    extract_prompt: string;
    remote_debugging: {
        enabled: boolean;
        port: number;
    };
}

export interface MailPromptHistoryItem {
    id: string;
    account_id: string;
    kind: MailPromptKind;
    content: string;
    created_at: number;
}

export interface MailAiConfig {
    base_url: string;
    api_key: string;
    model: string;
    timeout_ms: number;
    temperature: number;
    json_mode: boolean;
}

export interface TencentDocsConfig {
    client_id: string;
    client_secret: string;
    access_token: string;
    open_id: string;
    folder_id: string;
}

export interface TencentDocSyncRecord {
    id: number;
    date_key: string;
    file_id: string;
    file_name: string;
    doc_url: string;
    record_count: number;
    exported_at: number;
    last_imported_at: number | null;
}

export interface TencentDocsTestResult {
    ok: boolean;
    folder_id: string;
    item_count: number;
}

export interface MailAssistantConfig {
    ai: MailAiConfig;
    bridge: { port: number };
    tencent_docs: TencentDocsConfig;
    cft_path: string;
    system_senders: string[];
    selectors: Record<string, string>;
    accounts: MailAccount[];
    prompt_history: MailPromptHistoryItem[];
}

export interface CustomerMailRecord {
    id: number;
    account_id: string;
    customer_email: string;
    customer_name: string | null;
    order_no: string | null;
    phone: string | null;
    address: string | null;
    summary: string;
    source_subject: string | null;
    created_at: number;
    updated_at: number;
}

export interface CustomerMailSnapshot {
    id: number;
    record_id: number;
    account_id: string;
    customer_email: string;
    subject: string | null;
    sender: string | null;
    body: string;
    extracted_json: string;
    created_at: number;
}

export interface MailAttachment {
    name: string;
    url?: string | null;
}

export interface MailFieldConflict {
    field: string;
    old_value: string;
    new_value: string;
}

export interface UpsertResult {
    action: 'insert' | 'update';
    record: CustomerMailRecord;
    conflicts: MailFieldConflict[];
}

export interface BridgeStatus {
    running: boolean;
    port: number;
    error: string | null;
}

export interface MailBridgeContext {
    account_id: string;
    account_name: string;
    account_email: string;
    mail_url: string;
    keywords: string[];
    reply_prompt: string;
    extract_prompt: string;
    system_senders: string[];
    selectors: Record<string, string>;
}

export type ReplyQueueStatus = 'no_reply' | 'pending' | 'draft' | 'ready' | 'sent' | 'failed';

export interface CustomerMailReplyQueueItem {
    mail_url?: string | null;
    id: number;
    record_id: number;
    account_id: string;
    customer_email: string;
    customer_name: string | null;
    order_no: string | null;
    source_subject: string | null;
    summary: string;
    suggested_action: string;
    reply_text: string;
    reply_lang: string;
    reply_zh: string;
    status: ReplyQueueStatus;
    error_message: string | null;
    created_at: number;
    updated_at: number;
    sent_at: number | null;
}

export interface QueueImportResult {
    imported: number;
    updated: number;
    skipped_empty_action: number;
    unmatched: string[];
    items: CustomerMailReplyQueueItem[];
}
