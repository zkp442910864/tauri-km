import { validate_mail_record, type MailRecordInput } from '@shared/mail/validation';
import type {
    BridgeStatus,
    CustomerMailRecord,
    CustomerMailReplyQueueItem,
    MailAttachment,
    MailBridgeContext,
    MailFieldConflict,
    UpsertResult
} from '@shared/mail/types';
import { get_bind_data } from '../shared/bridge';
import { mail_id_from_url, type MailContext } from '../shared/adapter';

type BridgeResult<T> = { ok: boolean; data?: T; error?: string };
type TabKey = 'reply' | 'extract' | 'queue' | 'optimize';
type ReplyViewTab = 'reply' | 'zh';
type NoticeType = 'ok' | 'err' | 'warn' | 'info';

interface ReplyResult {
    reply_text: string;
    reply_lang: string;
    reply_zh?: string;
    summary_zh: string;
}

const root = document.querySelector<HTMLElement>('#root')!;

const QUICK_TONES = [
    '礼貌致歉并提供解决方案',
    '询问订单号与问题照片',
    '说明可安排补发或退款',
    '简洁确认已收到并跟进中',
];

const FIELD_LABELS: Record<string, string> = {
    customer_email: '客户邮箱',
    customer_name: '客户姓名',
    order_no: '订单号',
    phone: '电话',
    address: '地址',
    summary: '摘要',
    source_subject: '来源主题',
};

const state = {
    tab: 'reply' as TabKey,
    reply_view: 'reply' as ReplyViewTab,
    busy: '' as string,
    bridge_ok: null as boolean | null,
    context: null as MailBridgeContext | null,
    mail: null as MailContext | null,
    extracted: null as { body: string; subject: string; sender: string; url?: string; attachments: MailAttachment[] } | null,
    records: [] as CustomerMailRecord[],
    queue: [] as CustomerMailReplyQueueItem[],
    queue_show_sent: false,
    manual_text: '',
    reply_note: '',
    optimize_instruction: '',
    reply_result: null as ReplyResult | null,
    optimized_prompt: '',
    history_open: false,
    notice: null as { type: NoticeType; text: string } | null,
    conflicts: [] as MailFieldConflict[],
    extract_form: {
        customer_email: '',
        customer_name: '',
        order_no: '',
        phone: '',
        address: '',
        summary: '',
        source_subject: '',
        append_summary: true,
    },
    overwrite_fields: [] as string[],
};

const call_bridge = <T>(path: string, options?: { method?: 'GET' | 'POST'; body?: unknown; anonymous?: boolean }) =>
    chrome.runtime.sendMessage({ type: 'mail-bridge', payload: { path, options, }, }) as Promise<BridgeResult<T>>;

const current_tab = async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true, });
    return tab;
};

const escape_html = (value: string) => value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char] ?? char));

const format_date = (timestamp: number) => {
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return '';
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

const set_notice = (type: NoticeType, text: string) => {
    state.notice = { type, text, };
    render();
};

const fetch_mail_from_tab = async (): Promise<MailContext | null> => {
    const tab = await current_tab();
    if (tab?.id === undefined) {
        return null;
    }
    try {
        return await chrome.tabs.sendMessage(tab.id, {
            type: 'mail-read-context',
            payload: {
                selectors: state.context?.selectors ?? {},
                system_senders: state.context?.system_senders ?? [],
                keywords: state.context?.keywords ?? [],
                account_email: state.context?.account_email ?? '',
            },
        }) as MailContext;
    }
    catch {
        return null;
    }
};

const read_context = async () => {
    const bind = await get_bind_data();
    const [health_result, context_result] = await Promise.all([
        call_bridge<BridgeStatus>('/api/health', { anonymous: true, }).catch(() => ({ ok: false })),
        call_bridge<MailBridgeContext>('/api/context').catch(() => ({ ok: false } as BridgeResult<MailBridgeContext>)),
    ]);
    state.bridge_ok = health_result.ok;
    state.context = context_result.data ?? null;
    state.mail = await fetch_mail_from_tab();
    if (state.mail && !state.extracted) {
        if (state.mail.customer_email) {
            state.extract_form.customer_email = state.mail.customer_email;
        }
        if (state.mail.subject) {
            state.extract_form.source_subject = state.mail.subject;
        }
    }
    if (state.mail?.customer_email) {
        const result = await call_bridge<{ records: CustomerMailRecord[] }>(`/api/records?email=${encodeURIComponent(state.mail.customer_email)}`);
        state.records = result.data?.records ?? [];
    }
    else {
        state.records = [];
    }
    if (state.context) {
        const queue_result = await call_bridge<{ items: CustomerMailReplyQueueItem[] }>('/api/queue').catch(() => ({ ok: false } as BridgeResult<{ items: CustomerMailReplyQueueItem[] }>));
        state.queue = queue_result.data?.items ?? [];
    }
    else {
        state.queue = [];
    }
    void bind;
    render();
};

const render_header = () => {
    const bound = Boolean(state.context);
    const bind_badge = bound
        ? `<span class="badge ok">${escape_html(state.context!.account_name)}</span>`
        : '<span class="badge warn">未绑定账号</span>';
    const bridge_badge = state.bridge_ok === null
        ? '<span class="badge">检测中</span>'
        : state.bridge_ok
            ? '<span class="badge ok">Bridge 正常</span>'
            : '<span class="badge err">Bridge 未连接</span>';
    const mail = state.mail;
    const has_body = Boolean(mail?.body_detected && mail?.body?.trim());
    const warning = mail?.recipient_is_system
        ? `<div class="banner warn mt-8">
            <span>发件人为系统代发邮箱，已自动从正文提取真实客户邮箱：<b>${escape_html(mail.customer_email)}</b></span>
            <button class="secondary sm" data-action="copy-email">复制</button>
        </div>`
        : '';
    const bind_box = !bound
        ? `<div class="banner warn mt-8">
            <div class="grow">
                <div><b>尚未绑定账号</b>，可从桌面端「生成绑定码」粘贴到下方：</div>
                <div class="row mt-6">
                    <input id="bind-code-input" placeholder="粘贴绑定码">
                    <button class="sm" data-action="manual-bind" ${state.busy ? 'disabled' : ''}>${state.busy === 'manual-bind' ? '绑定中…' : '绑定'}</button>
                </div>
            </div>
        </div>`
        : '';
    const orders = state.records.map((item) => `
        <div class="history-item">
            <div class="row-between">
                <b>${escape_html(item.order_no ?? '未关联订单')}</b>
                <span class="muted">${escape_html(format_date(item.updated_at))}</span>
            </div>
            <div class="muted mt-6">${escape_html(item.summary)}</div>
        </div>
    `).join('');
    return `<div class="card">
        <div class="row-between">
            <div class="row wrap">${bind_badge}${bridge_badge}</div>
            <div class="row">
                <button class="secondary sm" data-action="prev-mail" ${state.busy ? 'disabled' : ''}>${state.busy === 'prev-mail' ? '切换中…' : '上一封'}</button>
                <button class="secondary sm" data-action="next-mail" ${state.busy ? 'disabled' : ''}>${state.busy === 'next-mail' ? '切换中…' : '下一封'}</button>
                <button class="secondary sm" data-action="refresh" ${state.busy ? 'disabled' : ''}>${state.busy === 'refresh' ? '刷新中…' : '刷新'}</button>
            </div>
        </div>
        ${bind_box}
        <div class="mt-8">
            <div class="row-between">
                <span class="muted ellipsis">客户：<b>${escape_html(mail?.customer_email || '未识别')}</b></span>
                ${mail?.customer_email ? '<button class="ghost sm" data-action="copy-email">复制邮箱</button>' : ''}
            </div>
            ${mail?.subject ? `<div class="muted ellipsis mt-6" title="${escape_html(mail.subject)}">主题：${escape_html(mail.subject)}</div>` : ''}
        </div>
        ${warning}
        <div class="row-between mt-8">
            <button class="secondary sm" data-action="toggle-history">${state.history_open ? '收起历史台账' : `历史台账 (${state.records.length})`}</button>
            <span class="muted">${has_body ? '已读取邮件正文' : '未检测到正文'}</span>
        </div>
        ${state.history_open ? `<div class="history-list">${orders || '<div class="muted">暂无该客户历史记录</div>'}</div>` : ''}
        <details class="fold" ${!has_body || state.manual_text ? 'open' : ''}>
            <summary>手动粘贴邮件原文（兜底）</summary>
            <textarea id="manual-text" class="mt-6" placeholder="当页面无法自动读取正文时，粘贴邮件原文到这里">${escape_html(state.manual_text)}</textarea>
        </details>
    </div>`;
};

const render_reply = () => {
    const res = state.reply_result;
    const is_loading = state.busy === 'reply';
    const chips = QUICK_TONES.map((tone) => `<button type="button" class="chip" data-tone="${escape_html(tone)}">+ ${escape_html(tone)}</button>`).join('');
    const result_card = res ? `
        <div class="card">
            <div class="row-between">
                <span class="section-label" style="margin:0">AI 生成结果</span>
                <span class="badge">${escape_html(res.reply_lang || 'en')}</span>
            </div>
            <div class="subtabs mt-8">
                <button class="subtab ${state.reply_view === 'reply' ? 'active' : ''}" data-reply-view="reply">回复正文</button>
                <button class="subtab ${state.reply_view === 'zh' ? 'active' : ''}" data-reply-view="zh">中文对照</button>
            </div>
            <div class="result-box">${escape_html(state.reply_view === 'reply' ? res.reply_text : (res.reply_zh || res.summary_zh || '无中文对照'))}</div>
            <div class="row wrap mt-8">
                <button data-action="insert-reply" ${state.busy ? 'disabled' : ''}>${state.busy === 'insert-reply' ? '填入中…' : '填入回复框'}</button>
                <button class="success" data-action="insert-and-send" ${state.busy ? 'disabled' : ''}>${state.busy === 'insert-and-send' ? '发送中…' : '填入并发送'}</button>
                <button class="secondary" data-action="copy-reply">复制正文</button>
                <button class="secondary" data-action="copy-zh">复制中文</button>
            </div>
        </div>
    ` : '';
    return `<div class="card">
        <span class="section-label">快捷要求</span>
        <div class="chips">${chips}</div>
        <label class="field">
            <span>补充上下文（可选）</span>
            <textarea id="reply-note" placeholder="例如：说明可免费补发一根数据线，并请客户提供收件地址">${escape_html(state.reply_note)}</textarea>
        </label>
        <div class="row-between">
            <span class="muted">${state.context ? '结合账号回复提示词与历史台账生成' : '请先绑定账号'}</span>
            <button data-action="reply" ${state.busy || !state.context ? 'disabled' : ''}>${is_loading ? '生成中…' : '生成辅助回复'}</button>
        </div>
    </div>${result_card}`;
};

const extract_input = (key: keyof typeof state.extract_form, label: string, placeholder = '') =>
    `<label class="field"><span>${label}</span><input data-field="${key}" placeholder="${escape_html(placeholder)}" value="${escape_html(String(state.extract_form[key]))}"></label>`;

const render_extract = () => {
    const attachments = state.extracted?.attachments ?? state.mail?.attachments ?? [];
    const attachments_html = attachments.length ? `
        <div class="field" style="margin-bottom:8px">
            <span style="display:block;font-size:11px;color:#4b5563;margin-bottom:4px;font-weight:500">附件（${attachments.length} 个）· AI 自动摘录会将最多 4 张可读图片发送给当前模型，快照仅保存附件信息</span>
            <div class="attachment-list">
                ${attachments.map((item) => item.url
        ? `<a class="attachment-item" href="${escape_html(item.url)}" target="_blank" rel="noopener noreferrer" title="${escape_html(item.url)}">${escape_html(item.name || item.url)}</a>`
        : `<span class="attachment-item">${escape_html(item.name)}</span>`).join('')}
            </div>
        </div>
    ` : '';
    const conflicts_html = state.conflicts.length ? `
        <div class="banner warn mt-8">
            <div class="grow">
                <b>检测到 ${state.conflicts.length} 项字段冲突，请确认是否覆盖：</b>
                ${state.conflicts.map((item) => `
                    <div class="conflict-item">
                        <b>${escape_html(FIELD_LABELS[item.field] ?? item.field)}</b>：
                        <span class="muted">${escape_html(item.old_value || '空')}</span> → <b>${escape_html(item.new_value || '空')}</b>
                    </div>
                `).join('')}
                <div class="row mt-8">
                    <button class="sm" data-action="upsert" ${state.busy ? 'disabled' : ''}>确认覆盖并入库</button>
                    <button class="secondary sm" data-action="clear-conflicts">取消</button>
                </div>
            </div>
        </div>
    ` : '';
    return `<div class="card">
        <div class="row-between" style="margin-bottom:10px">
            <span class="section-label" style="margin:0">客户信息摘录</span>
            <button class="secondary sm" data-action="ai-extract" ${state.busy || !state.context ? 'disabled' : ''}>${state.busy === 'ai-extract' ? 'AI 摘录中…' : 'AI 自动摘录'}</button>
        </div>
        <div class="grid-2">
            ${extract_input('customer_email', '客户邮箱 *', 'name@example.com')}
            ${extract_input('customer_name', '客户姓名', '选填')}
        </div>
        <div class="grid-2">
            ${extract_input('order_no', '订单号（≥5位）', '选填')}
            ${extract_input('phone', '联系电话', '选填')}
        </div>
        ${extract_input('address', '收货地址', '选填')}
        <label class="field"><span>客户摘要 *</span><textarea data-field="summary" placeholder="简要记录客户问题、诉求与处理状态">${escape_html(state.extract_form.summary)}</textarea></label>
        ${extract_input('source_subject', '来源邮件主题', '自动识别或手动填写')}
        ${attachments_html}
        <label class="checkbox-row"><input type="checkbox" data-field="append_summary" ${state.extract_form.append_summary ? 'checked' : ''}> 追加到已有摘要（取消则覆盖）</label>
        <button style="width:100%" data-action="upsert" ${state.busy || !state.context ? 'disabled' : ''}>${state.busy === 'upsert' ? '写入中…' : '校验并入库'}</button>
        ${conflicts_html}
    </div>`;
};

const render_optimize = () => `
    <div class="card">
        <label class="field">
            <span>优化需求（可选）</span>
            <textarea id="optimize-instruction" placeholder="例如：语气更亲切、优先安抚情绪、引导客户提供订单号和故障照片">${escape_html(state.optimize_instruction)}</textarea>
        </label>
        <button style="width:100%" data-action="optimize" ${state.busy || !state.context ? 'disabled' : ''}>${state.busy === 'optimize' ? '生成优化方案中…' : '生成优化提示词'}</button>
    </div>
    ${state.optimized_prompt ? `
        <div class="card">
            <div class="row-between" style="margin-bottom:6px">
                <span class="section-label" style="margin:0">优化后的提示词（可微调）</span>
                <button class="ghost sm" data-action="copy-prompt">复制</button>
            </div>
            <textarea id="optimized-prompt-editor" style="min-height:140px">${escape_html(state.optimized_prompt)}</textarea>
            <button class="mt-8" style="width:100%" data-action="save-prompt" ${state.busy ? 'disabled' : ''}>${state.busy === 'save-prompt' ? '保存中…' : '保存为当前账号回复提示词'}</button>
        </div>
    ` : ''}
`;

const tabs = () => `<div class="tabs">
    <button class="tab ${state.tab === 'reply' ? 'active' : ''}" data-tab="reply">辅助回复</button>
    <button class="tab ${state.tab === 'extract' ? 'active' : ''}" data-tab="extract">摘录入库</button>
    <button class="tab ${state.tab === 'queue' ? 'active' : ''}" data-tab="queue">待发队列${state.queue.filter((i) => i.status === 'ready').length > 0 ? ` (${state.queue.filter((i) => i.status === 'ready').length})` : ''}</button>
    <button class="tab ${state.tab === 'optimize' ? 'active' : ''}" data-tab="optimize">优化提示词</button>
</div>`;

const queue_status_label = (status: CustomerMailReplyQueueItem['status']) => {
    if (status === 'ready') return '<span class="badge ok">待发送</span>';
    if (status === 'draft') return '<span class="badge warn">草稿待审</span>';
    if (status === 'sent') return '<span class="badge">已发送</span>';
    if (status === 'failed') return '<span class="badge err">生成失败</span>';
    return '<span class="badge">待生成</span>';
};

const render_queue = () => {
    const current_email = (state.mail?.customer_email ?? '').trim().toLowerCase();
    const visible = state.queue
        .filter((item) => state.queue_show_sent || item.status !== 'sent')
        .sort((a, b) => {
            const a_match = current_email && a.customer_email.toLowerCase() === current_email ? 0 : 1;
            const b_match = current_email && b.customer_email.toLowerCase() === current_email ? 0 : 1;
            if (a_match !== b_match) return a_match - b_match;
            return 0;
        });
    const ready_count = state.queue.filter((item) => item.status === 'ready').length;
    const sent_count = state.queue.filter((item) => item.status === 'sent').length;

    const cards = visible.length === 0
        ? '<div class="card"><span class="muted">暂无待发队列记录。请在桌面端「邮件 AI 助手 → 待发队列」导入 Excel 并生成草稿。</span></div>'
        : visible.map((item) => {
            const is_match = Boolean(current_email && item.customer_email.toLowerCase() === current_email);
            const can_send = Boolean(item.reply_text.trim()) && item.status !== 'sent';
            return `
                <div class="card" style="${is_match ? 'border-color:#1677ff;box-shadow:0 0 0 1px rgba(22,119,255,0.2);' : ''}">
                    <div class="row-between" style="gap:6px;margin-bottom:6px">
                        <div style="min-width:0">
                            <div style="font-weight:600;word-break:break-all">${escape_html(item.customer_email)}</div>
                            <div class="muted" style="font-size:11px">${item.order_no ? `订单：${escape_html(item.order_no)}` : '未关联订单'}${is_match ? ' · 当前打开邮件' : ''}</div>
                        </div>
                        ${queue_status_label(item.status)}
                    </div>
                    <div style="background:#f5c6c4;color:#000000;padding:5px 8px;border-radius:6px;font-size:12px;margin-bottom:6px">
                        <b>建议操作：</b>${escape_html(item.suggested_action)}
                    </div>
                    ${item.reply_text ? `
                        <div class="result-box" style="max-height:110px;overflow:auto;font-size:12px;margin-bottom:6px">${escape_html(item.reply_text)}</div>
                        ${item.reply_zh ? `<div class="muted" style="font-size:11px;margin-bottom:6px;white-space:pre-wrap">中文对照：${escape_html(item.reply_zh)}</div>` : ''}
                    ` : '<div class="muted" style="margin-bottom:6px">尚未生成回复草稿，请先在桌面端生成</div>'}
                    <div class="row-between" style="flex-wrap:wrap;gap:6px">
                        <div style="display:flex;gap:6px;flex-wrap:wrap">
                            <button class="${is_match ? 'ghost' : ''} sm" data-action="queue-locate" data-queue-id="${item.id}" ${state.busy ? 'disabled' : ''}>${state.busy === `queue-locate-${item.id}` ? '定位中…' : '定位邮件'}</button>
                            <button class="ghost sm" data-action="queue-copy-email" data-queue-id="${item.id}">复制邮箱</button>
                            ${item.reply_text ? `<button class="ghost sm" data-action="queue-copy-reply" data-queue-id="${item.id}">复制正文</button>` : ''}
                            ${can_send ? `<button class="ghost sm" data-action="queue-insert" data-queue-id="${item.id}" ${state.busy ? 'disabled' : ''}>${state.busy === `queue-insert-${item.id}` ? '处理中…' : '填入回复框'}</button>` : ''}
                            ${can_send ? `<button class="sm" data-action="queue-send" data-queue-id="${item.id}" ${state.busy ? 'disabled' : ''}>${state.busy === `queue-send-${item.id}` ? '发送中…' : '填入并发送'}</button>` : ''}
                            ${item.status !== 'sent' ? `<button class="ghost sm" data-action="queue-mark-sent" data-queue-id="${item.id}" ${state.busy ? 'disabled' : ''}>标记已发</button>` : ''}
                        </div>
                    </div>
                </div>
            `;
        }).join('');

    return `
        <div class="card">
            <div class="row-between">
                <span class="muted">待发送 ${ready_count} 条 · 已发送 ${sent_count} 条</span>
                <div style="display:flex;gap:6px">
                    <button class="ghost sm" data-action="toggle-queue-sent">${state.queue_show_sent ? '隐藏已发' : '显示已发'}</button>
                    <button class="ghost sm" data-action="refresh" ${state.busy ? 'disabled' : ''}>刷新</button>
                </div>
            </div>
        </div>
        ${cards}
    `;
};

const render = () => {
    const notice_html = state.notice ? `
        <div class="banner ${state.notice.type}">
            <span class="grow">${escape_html(state.notice.text)}</span>
            <button class="ghost sm" data-action="close-notice">×</button>
        </div>
    ` : '';
    const current_email = (state.mail?.customer_email ?? '').trim().toLowerCase();
    const matched_ready = current_email
        ? state.queue.find((item) => item.status === 'ready' && item.customer_email.toLowerCase() === current_email)
        : undefined;
    const queue_hint_html = matched_ready && state.tab !== 'queue' ? `
        <div class="banner ok">
            <span class="grow">当前客户有待发队列回复：${escape_html(matched_ready.suggested_action)}</span>
            <button class="ghost sm" data-action="open-queue">去发送</button>
        </div>
    ` : '';
    root.innerHTML = `${render_header()}${queue_hint_html}${notice_html}${tabs()}
        ${state.tab === 'reply' ? render_reply() : ''}
        ${state.tab === 'extract' ? render_extract() : ''}
        ${state.tab === 'queue' ? render_queue() : ''}
        ${state.tab === 'optimize' ? render_optimize() : ''}`;
    bind_events();
};

const collect_form = () => {
    const manual = document.querySelector<HTMLTextAreaElement>('#manual-text');
    if (manual) state.manual_text = manual.value;
    const note = document.querySelector<HTMLTextAreaElement>('#reply-note');
    if (note) state.reply_note = note.value;
    const opt_inst = document.querySelector<HTMLTextAreaElement>('#optimize-instruction');
    if (opt_inst) state.optimize_instruction = opt_inst.value;
    const opt_editor = document.querySelector<HTMLTextAreaElement>('#optimized-prompt-editor');
    if (opt_editor) state.optimized_prompt = opt_editor.value;
    document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-field]').forEach((element) => {
        const key = element.dataset.field as keyof typeof state.extract_form;
        if (key === 'append_summary') {
            state.extract_form.append_summary = (element as HTMLInputElement).checked;
        }
        else {
            (state.extract_form as unknown as Record<string, string>)[key] = element.value;
        }
    });
};

const mail_payload = () => ({
    subject: state.mail?.subject ?? '',
    customer_email: state.mail?.customer_email ?? '',
    body: state.manual_text || state.mail?.body || '',
    attachments: state.mail?.attachments ?? [],
    is_contact_form: state.mail?.is_contact_form ?? false,
    note: state.reply_note,
    instruction: state.optimize_instruction,
});

const run_ai_extract = async (only_fill_empty = false) => {
    const latest = await fetch_mail_from_tab();
    if (!state.manual_text && !latest) throw new Error('未读取到当前邮件，请刷新邮箱重试');
    if (latest) {
        state.mail = latest;
    }
    const payload = mail_payload();
    const tab = await current_tab();
    const batch = !state.manual_text && latest?.mail_url && tab?.id !== undefined
        ? await chrome.tabs.sendMessage(tab.id, { type: 'mail-read-images', payload: latest.mail_url, }) as { images: string[]; total: number } | null
        : { images: [], total: 0, };
    if (!batch) throw new Error('无法核对附件所属邮件，请刷新邮箱重试');
    if (!payload.body.trim() && !batch.images.length) {
        throw new Error('未读取到邮件正文，无法自动摘录');
    }
    const source = {
        body: payload.body,
        subject: payload.subject,
        sender: latest?.sender ?? '',
        url: state.manual_text ? undefined : latest?.mail_url,
        attachments: latest?.attachments ?? [],
    };
    const result = await call_bridge<Record<string, unknown>>('/api/ai/extract', { body: { ...payload, attachment_images: batch.images, }, });
    if (!result.ok) throw new Error(result.error);
    if (source.url && (await fetch_mail_from_tab())?.mail_url !== source.url) {
        throw new Error('邮件已切换，请重新摘录');
    }
    state.extracted = source;
    const form = state.extract_form as unknown as Record<string, string>;
    Object.entries(result.data ?? {}).forEach(([key, value]) => {
        if (key in state.extract_form && key !== 'append_summary') {
            if (typeof value === 'string') {
                if (!only_fill_empty || !form[key]?.trim()) {
                    form[key] = value;
                }
            }
            else if (!only_fill_empty && value === null && key !== 'customer_email' && key !== 'source_subject') {
                form[key] = '';
            }
        }
    });
    if (typeof result.data?.attachment_warning === 'string') return result.data.attachment_warning;
    if (batch.total > batch.images.length) return `图片已读取 ${batch.images.length}/${batch.total}，请手动核对其余附件`;
    return '';
};

const bind_events = () => {
    const manual = document.querySelector<HTMLTextAreaElement>('#manual-text');
    manual?.addEventListener('input', () => { state.manual_text = manual.value; });
    document.querySelectorAll<HTMLElement>('[data-tab]').forEach((element) => {
        element.onclick = () => {
            collect_form();
            state.tab = element.dataset.tab as TabKey;
            render();
        };
    });
    document.querySelectorAll<HTMLElement>('[data-reply-view]').forEach((element) => {
        element.onclick = () => {
            state.reply_view = element.dataset.replyView as ReplyViewTab;
            render();
        };
    });
    document.querySelectorAll<HTMLElement>('[data-tone]').forEach((element) => {
        element.onclick = () => {
            collect_form();
            const tone = element.dataset.tone ?? '';
            state.reply_note = state.reply_note ? `${state.reply_note}\n${tone}` : tone;
            render();
        };
    });
    document.querySelectorAll<HTMLElement>('[data-action]').forEach((element) => {
        element.onclick = () => void run_action(element.dataset.action ?? '', element.dataset.queueId ? Number(element.dataset.queueId) : undefined);
    });
};

const with_busy = async (key: string, fn: () => Promise<void>) => {
    if (state.busy) return;
    state.busy = key;
    render();
    try {
        await fn();
    }
    catch (error) {
        set_notice('err', error instanceof Error ? error.message : String(error));
    }
    finally {
        state.busy = '';
        render();
    }
};

const locate_queue_mail = async (tab_id: number, item: CustomerMailReplyQueueItem) => {
    if (item.mail_url) {
        const expected = mail_id_from_url(item.mail_url);
        if (!expected) throw new Error('原信地址无效，请手动核对，已停止自动定位');
        const matches = (mail: MailContext | null) => mail?.body_detected && mail.mail_url
            && mail_id_from_url(mail.mail_url) === expected
            && mail.customer_email.trim().toLowerCase() === item.customer_email.trim().toLowerCase();
        const current = await fetch_mail_from_tab();
        if (matches(current)) return { ok: true, already_open: true, };
        if (!current) throw new Error('请在已登录的阿里邮箱中打开原信');
        await chrome.tabs.update(tab_id, { url: item.mail_url, });
        for (let attempt = 0; attempt < 40; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 300));
            if ((await current_tab())?.id !== tab_id) break;
            if (matches(await fetch_mail_from_tab())) return { ok: true, already_open: false, };
        }
        throw new Error('未能核对原信编号和客户邮箱，已停止操作，不会改用搜索');
    }
    return chrome.tabs.sendMessage(tab_id, {
        type: 'mail-locate',
        payload: {
            customer_email: item.customer_email,
            customer_name: item.customer_name,
            order_no: item.order_no,
            source_subject: item.source_subject,
            selectors: state.context?.selectors ?? {},
            system_senders: state.context?.system_senders ?? [],
            keywords: state.context?.keywords ?? [],
            account_email: state.context?.account_email ?? '',
        },
    }) as Promise<{ ok?: boolean; already_open?: boolean; matched_count?: number; error?: string } | undefined>;
};

const run_action = async (action: string, queue_id?: number) => {
    collect_form();
    if (action === 'close-notice') {
        state.notice = null;
        render();
        return;
    }
    if (action === 'open-queue') {
        state.tab = 'queue';
        render();
        return;
    }
    if (action === 'toggle-queue-sent') {
        state.queue_show_sent = !state.queue_show_sent;
        render();
        return;
    }
    if (queue_id !== undefined && (action === 'queue-locate' || action === 'queue-copy-email' || action === 'queue-copy-reply' || action === 'queue-insert' || action === 'queue-send' || action === 'queue-mark-sent')) {
        const item = state.queue.find((entry) => entry.id === queue_id);
        if (!item) return;
        if (action === 'queue-locate') {
            await with_busy(`queue-locate-${item.id}`, async () => {
                const tab = await current_tab();
                if (tab?.id === undefined) {
                    throw new Error('未找到当前邮箱标签页');
                }
                const resp = await locate_queue_mail(tab.id, item);
                if (resp?.ok) {
                    await read_context();
                    if (resp.already_open) {
                        set_notice('info', '当前已打开该客户邮件');
                    }
                    else {
                        const extra = resp.matched_count && resp.matched_count > 1 ? `（共找到 ${resp.matched_count} 封，已打开最匹配的一封）` : '';
                        set_notice('ok', item.mail_url ? '已通过摘要地址打开并核对原信' : `已自动搜索并打开该客户邮件${extra}`);
                    }
                }
                else {
                    await navigator.clipboard.writeText(item.customer_email);
                    set_notice('warn', `${resp?.error || '未能自动定位邮件'}，已复制客户邮箱，可在搜索栏粘贴查找`);
                }
            });
            return;
        }
        if (action === 'queue-copy-email') {
            await navigator.clipboard.writeText(item.customer_email);
            set_notice('ok', `已复制邮箱 ${item.customer_email}，可在邮箱搜索栏粘贴定位`);
            return;
        }
        if (action === 'queue-copy-reply') {
            await navigator.clipboard.writeText(item.reply_text);
            set_notice('ok', '已复制待发回复正文');
            return;
        }
        if (action === 'queue-mark-sent') {
            await with_busy(`queue-sent-${item.id}`, async () => {
                const res = await call_bridge('/api/queue/status', { body: { id: item.id, status: 'sent', }, });
                if (!res.ok) throw new Error(res.error);
                await read_context();
                set_notice('ok', '已标记为已发送');
            });
            return;
        }
        if (action === 'queue-insert' || action === 'queue-send') {
            const auto_send = action === 'queue-send';
            await with_busy(`${action}-${item.id}`, async () => {
                const tab = await current_tab();
                if (tab?.id === undefined) {
                    throw new Error('未找到当前邮箱标签页');
                }
                const locate_resp = await locate_queue_mail(tab.id, item);
                if (!locate_resp?.ok) {
                    await navigator.clipboard.writeText(item.customer_email);
                    set_notice(
                        'warn',
                        `${locate_resp?.error || '未能自动定位该客户邮件'}，已取消${auto_send ? '发送' : '填入'}并复制客户邮箱`
                    );
                    return;
                }
                const auto_located = !locate_resp.already_open;
                if (auto_located) {
                    await read_context();
                    const opened_email = (state.mail?.customer_email ?? '').trim().toLowerCase();
                    const target_email = item.customer_email.trim().toLowerCase();
                    if (!state.mail?.body_detected || opened_email !== target_email) {
                        set_notice(
                            'warn',
                            `已定位邮件但未能确认匹配 ${item.customer_email}，为防误发已暂停${auto_send ? '发送' : '填入'}，请核对后重试`
                        );
                        return;
                    }
                }
                if (!item.mail_url && !window.confirm('此记录没有原信地址，只能按邮箱匹配。请核对当前邮件，确认是原信后再继续。')) return;
                const resp = await chrome.tabs.sendMessage(tab.id, {
                    type: 'mail-insert-reply',
                    payload: {
                        html: escape_html(item.reply_text).replace(/\n/g, '<br>'),
                        auto_open: true,
                        auto_send,
                        expected_url: item.mail_url ?? undefined,
                        selectors: state.context?.selectors ?? {},
                    },
                }) as { ok?: boolean; opened_reply?: boolean; sent?: boolean; error?: string } | undefined;
                const prefix = auto_located ? '已自动定位客户邮件，' : '';
                if (auto_send && resp?.sent) {
                    await call_bridge('/api/queue/status', { body: { id: item.id, status: 'sent', }, });
                    await read_context();
                    set_notice('ok', `${prefix}已自动填入并发送，队列已标记为已发送`);
                }
                else if (auto_send && resp?.ok) {
                    set_notice('warn', `${prefix}${resp.error || '已填入回复框，但未找到发送按钮，请手动发送后点「标记已发」'}`);
                }
                else if (resp?.ok) {
                    set_notice('ok', `${prefix}${resp.opened_reply ? '已自动打开回复框并填入正文' : '已填入邮箱回复框'}`);
                }
                else {
                    await navigator.clipboard.writeText(item.reply_text);
                    set_notice('warn', `${prefix}${resp?.error || '未找到回复框'}，已复制到剪贴板，请直接粘贴`);
                }
            });
            return;
        }
    }
    if (action === 'clear-conflicts') {
        state.conflicts = [];
        state.overwrite_fields = [];
        render();
        return;
    }
    if (action === 'toggle-history') {
        state.history_open = !state.history_open;
        render();
        return;
    }
    if (action === 'copy-email') {
        await navigator.clipboard.writeText(state.mail?.customer_email ?? '');
        set_notice('ok', '已复制客户邮箱');
        return;
    }
    if (action === 'copy-reply' && state.reply_result) {
        await navigator.clipboard.writeText(state.reply_result.reply_text);
        set_notice('ok', '已复制回复正文');
        return;
    }
    if (action === 'copy-zh' && state.reply_result) {
        await navigator.clipboard.writeText(state.reply_result.reply_zh || state.reply_result.summary_zh || state.reply_result.reply_text);
        set_notice('ok', '已复制中文对照');
        return;
    }
    if (action === 'copy-prompt' && state.optimized_prompt) {
        await navigator.clipboard.writeText(state.optimized_prompt);
        set_notice('ok', '已复制提示词');
        return;
    }
    if ((action === 'insert-reply' || action === 'insert-and-send') && state.reply_result?.reply_text) {
        const auto_send = action === 'insert-and-send';
        await with_busy(action, async () => {
            const tab = await current_tab();
            if (tab?.id === undefined) {
                throw new Error('未找到当前邮箱标签页');
            }
            const resp = await chrome.tabs.sendMessage(tab.id, {
                type: 'mail-insert-reply',
                payload: {
                    html: escape_html(state.reply_result!.reply_text).replace(/\n/g, '<br>'),
                    auto_open: true,
                    auto_send,
                    selectors: state.context?.selectors ?? {},
                },
            }) as { ok?: boolean; opened_reply?: boolean; sent?: boolean; error?: string; fallback_clipboard?: boolean } | undefined;
            if (auto_send && resp?.sent) {
                set_notice('ok', resp.opened_reply ? '已自动打开回复框、填入并发送' : '已填入回复框并发送');
            }
            else if (auto_send && resp?.ok) {
                set_notice('warn', resp.error || '已填入回复框，但未找到发送按钮，请手动点击发送');
            }
            else if (resp?.ok) {
                set_notice('ok', resp.opened_reply ? '已自动打开回复框并填入正文' : '已填入邮箱回复框');
            }
            else {
                await navigator.clipboard.writeText(state.reply_result!.reply_text);
                set_notice('warn', `${resp?.error || '未找到回复框'}，已自动复制到剪贴板，请直接粘贴`);
            }
        });
        return;
    }
    if (action === 'refresh') {
        await with_busy('refresh', async () => {
            await read_context();
            set_notice('info', '已刷新当前邮件与账号状态');
        });
        return;
    }
    if (action === 'prev-mail' || action === 'next-mail') {
        const direction = action === 'prev-mail' ? 'prev' : 'next';
        await with_busy(action, async () => {
            const tab = await current_tab();
            if (tab?.id === undefined) {
                throw new Error('未找到当前邮箱标签页');
            }
            const resp = await chrome.tabs.sendMessage(tab.id, {
                type: 'mail-navigate',
                payload: {
                    direction,
                    selectors: state.context?.selectors ?? {},
                },
            }) as { ok?: boolean; error?: string } | undefined;
            if (!resp?.ok) {
                set_notice('warn', resp?.error || '切换邮件失败');
                return;
            }
            state.reply_result = null;
            state.conflicts = [];
            state.overwrite_fields = [];
            state.extracted = null;
            state.extract_form = {
                customer_email: '',
                customer_name: '',
                order_no: '',
                phone: '',
                address: '',
                summary: '',
                source_subject: '',
                append_summary: true,
            };
            await read_context();
            set_notice('info', direction === 'prev' ? '已切换到上一封邮件' : '已切换到下一封邮件');
        });
        return;
    }
    if (action === 'manual-bind') {
        await with_busy('manual-bind', async () => {
            const code = document.querySelector<HTMLInputElement>('#bind-code-input')?.value.trim() ?? '';
            if (!code) {
                throw new Error('请先输入桌面端生成的绑定码');
            }
            const result = await chrome.runtime.sendMessage({ type: 'mail-bind-code', code, }) as BridgeResult<unknown>;
            if (!result?.ok) throw new Error(result?.error ?? '绑定失败');
            await read_context();
            set_notice('ok', '账号绑定成功');
        });
        return;
    }
    if (action === 'reply') {
        await with_busy('reply', async () => {
            const latest = await fetch_mail_from_tab();
            if (latest) {
                state.mail = latest;
            }
            const payload = mail_payload();
            if (!payload.body.trim()) {
                throw new Error('未读取到邮件正文，请打开一封邮件或在顶部展开手动粘贴');
            }
            const result = await call_bridge<ReplyResult>('/api/ai/reply', { body: payload, });
            if (!result.ok) throw new Error(result.error);
            state.reply_result = result.data ?? null;
            state.reply_view = 'reply';
            set_notice('ok', '回复已生成，可在下方审阅并填入回复框');
        });
        return;
    }
    if (action === 'ai-extract') {
        await with_busy('ai-extract', async () => {
            const warning = await run_ai_extract(false);
            state.conflicts = [];
            state.overwrite_fields = [];
            set_notice(warning ? 'warn' : 'ok', warning || 'AI 摘录完成，请核对表单后写入台账');
        });
        return;
    }
    if (action === 'upsert') {
        await with_busy('upsert', async () => {
            const latest = await fetch_mail_from_tab();
            if (latest) {
                state.mail = latest;
            }
            if (!state.extract_form.summary.trim() && mail_payload().body.trim()) {
                if (!state.manual_text && latest?.attachments.length) {
                    set_notice('warn', '此邮件有附件，请先点击「AI 自动摘录」并核对结果');
                    return;
                }
                const warning = await run_ai_extract(true);
                if (warning) {
                    set_notice('warn', warning);
                    return;
                }
            }
            const input: MailRecordInput = state.extract_form;
            const validation = validate_mail_record(input);
            if (!validation.valid) {
                throw new Error(Object.values(validation.errors).join('；'));
            }
            const mail_snapshot = state.extracted ?? {
                ...mail_payload(),
                sender: latest?.sender ?? '',
                url: state.manual_text ? undefined : latest?.mail_url,
                attachments: latest?.attachments ?? [],
            };
            const result = await call_bridge<UpsertResult>('/api/records/upsert', {
                body: {
                    ...state.extract_form,
                    source_subject: state.extract_form.source_subject || state.mail?.subject,
                    overwrite_fields: state.overwrite_fields,
                    snapshot_subject: mail_snapshot.subject || state.extract_form.source_subject,
                    snapshot_sender: mail_snapshot.sender,
                    snapshot_url: mail_snapshot.url,
                    snapshot_body: mail_snapshot.body,
                    snapshot_attachments: mail_snapshot.attachments,
                },
            });
            if (!result.ok) throw new Error(result.error);
            if (result.data?.conflicts.length) {
                state.conflicts = result.data.conflicts;
                state.overwrite_fields = result.data.conflicts.map((item) => item.field);
                set_notice('warn', '检测到已有记录字段冲突，请在下方确认覆盖');
                return;
            }
            state.conflicts = [];
            state.overwrite_fields = [];
            state.extracted = null;
            await read_context();
            set_notice('ok', result.data?.action === 'insert' ? '已新增客户台账并保存邮件快照' : '已合并更新客户台账并保存邮件快照');
        });
        return;
    }
    if (action === 'optimize') {
        await with_busy('optimize', async () => {
            const result = await call_bridge<{ content: string }>('/api/ai/optimize-prompt', { body: { ...mail_payload(), current_prompt: state.context?.reply_prompt ?? '', }, });
            if (!result.ok) throw new Error(result.error);
            state.optimized_prompt = result.data?.content ?? '';
            set_notice('ok', '已生成优化提示词，可微调后保存');
        });
        return;
    }
    if (action === 'save-prompt') {
        await with_busy('save-prompt', async () => {
            if (!state.optimized_prompt.trim()) {
                throw new Error('请先生成或填写优化提示词');
            }
            const result = await call_bridge<unknown>('/api/prompts/save', { body: { kind: 'reply', content: state.optimized_prompt, }, });
            if (!result.ok) throw new Error(result.error);
            await read_context();
            set_notice('ok', '已保存为当前账号回复提示词');
        });
    }
};

void read_context();

chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes.mail_bind) {
        void read_context();
    }
});

chrome.tabs.onActivated.addListener(() => {
    void read_context();
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    if (tab.active && (changeInfo.url || changeInfo.status === 'complete')) {
        setTimeout(() => void read_context(), 400);
    }
});
