import { DEFAULT_SYSTEM_SENDERS } from '@shared/mail/constants';
import type { MailAttachment } from '@shared/mail/types';

export interface MailContext {
    mail_url?: string;
    subject: string;
    sender: string;
    customer_email: string;
    body: string;
    body_detected: boolean;
    is_contact_form: boolean;
    recipient_is_system: boolean;
    manual_text: string;
    attachments: MailAttachment[];
}

export interface InsertReplyOptions {
    expected_url?: string;
    auto_open?: boolean;
    auto_send?: boolean;
    selectors?: Record<string, string>;
}

export interface InsertReplyResult {
    ok: boolean;
    opened_reply: boolean;
    sent: boolean;
    error?: string;
}

export interface NavigateMailResult {
    ok: boolean;
    mail_id?: string;
    boundary?: 'start' | 'end';
    error?: string;
}

export interface LocateMailOptions {
    customer_email: string;
    customer_name?: string | null;
    order_no?: string | null;
    source_subject?: string | null;
    selectors?: Record<string, string>;
    system_senders?: string[];
    keywords?: string[];
    account_email?: string;
}

export interface LocateMailResult {
    ok: boolean;
    already_open?: boolean;
    mail_id?: string;
    matched_count?: number;
    error?: string;
}

export interface MailSiteAdapter {
    read_context(selectors: Record<string, string>, system_senders: string[], keywords: string[], account_email?: string): MailContext;
    insert_reply(html: string): boolean;
    insert_reply_async(html: string, options?: InsertReplyOptions): Promise<InsertReplyResult>;
    navigate_mail(direction: 'prev' | 'next', overrides?: Record<string, string>): Promise<NavigateMailResult>;
    locate_mail(options: LocateMailOptions): Promise<LocateMailResult>;
    selectors: Record<string, string>;
}

const default_selectors: Record<string, string> = {
    subject: '[data-testid="subject-with-tags"], [data-testid="mail-subject"], .mail-subject, h1.subject, .subject',
    sender: '[data-testid="mail-detail-card-v2-header"], [data-testid="mail-sender"], .mail-sender, .sender, [email]',
    body: '[data-testid="mail-detail-card-v2-container"] iframe.e_iframe, [data-testid="mail-detail-card-v2-container"] [data-testid="mail-body-plain-text-renderer"], iframe.e_iframe, [data-testid="mail-body-plain-text-renderer"], [data-testid="mail-body"], .mail-body, .mail-content, .content',
    reply: '.rooster-editor-content[contenteditable="true"], [contenteditable="true"], iframe',
    recipient: '[data-testid="mail-recipient-summary-v2"], [data-testid="recipient"], .recipient, [data-field="to"]',
    attachments: '[data-testid="mail-detail-card-v2-container"] [data-testid*="attachment-item"], [data-testid="mail-detail-card-v2-container"] [data-testid*="attachment-card"], [data-testid*="mail-attachment-item"], .mail-attachment-item, .attachment-item',
    search_input: '[data-testid*="search"] input, input[data-testid*="search"], input[type="search"], input[placeholder*="搜索邮件"], input[placeholder*="搜索"], input[aria-label*="搜索"], input[placeholder*="Search" i], input[aria-label*="Search" i]',
    search_button: '[data-testid*="search-btn"], [data-testid*="search-submit"], [data-testid*="search"] button[type="submit"]',
};

const read_element_text = (element: Element): string => {
    if (element instanceof HTMLIFrameElement) {
        try {
            return element.contentDocument?.body?.innerText?.trim() ?? '';
        }
        catch {
            return '';
        }
    }
    if (element instanceof HTMLElement) {
        return (element.innerText || element.textContent || '').trim();
    }
    return element.textContent?.trim() ?? '';
};

const pick_text = (selector: string) => {
    for (const element of Array.from(document.querySelectorAll(selector))) {
        if (element instanceof HTMLElement && !is_visible(element)) continue;
        const text = read_element_text(element);
        if (text) {
            return text;
        }
    }
    return '';
};

const normalize_http_url = (raw?: string | null): string | null => {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) return null;
    try {
        const parsed = new URL(trimmed, location.href);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null;
    }
    catch {
        return null;
    }
};

const add_attachment = (list: MailAttachment[], raw_name: string, raw_url?: string | null) => {
    const url = normalize_http_url(raw_url);
    const name = raw_name.replace(/\s+/g, ' ').trim() || url || '';
    if (!name && !url) return;
    const existing = list.find((item) => (url ? item.url === url : !item.url && item.name === name));
    if (existing) {
        if ((!existing.name || existing.name === existing.url) && name && name !== url) {
            existing.name = name;
        }
        return;
    }
    list.push({ name, url, });
};

const extract_chips_from_root = (root: Document | Element, list: MailAttachment[]) => {
    root.querySelectorAll('.gmail_chip, .gmail_drive_chip').forEach((chip) => {
        const anchors = Array.from(chip.querySelectorAll<HTMLAnchorElement>('a[href]'));
        const href = anchors.map((anchor) => normalize_http_url(anchor.getAttribute('href') || anchor.href)).find(Boolean) ?? null;
        const anchor_name = anchors
            .map((anchor) => (anchor.textContent ?? '').replace(/\s+/g, ' ').trim())
            .find(Boolean) ?? '';
        const title_name = (chip.querySelector('[title="file_name"]')?.textContent ?? '').replace(/\s+/g, ' ').trim();
        const fallback_name = chip instanceof HTMLElement
            ? (chip.innerText || chip.textContent || '').replace(/\s+/g, ' ').trim()
            : '';
        add_attachment(list, anchor_name || title_name || fallback_name, href);
    });
};

const preview_cards = () => Array.from(document.querySelectorAll<HTMLElement>(
    '[data-testid="mail-detail-card-v2-container"] [role="button"]:is([aria-label="预览"], [aria-label="Preview"])'
)).filter(is_visible);

const preview_name = (card: HTMLElement) => card.innerText.trim().split('\n')[0].trim();

export const read_attachment_images = async (expected_url: string) => {
    const images: string[] = [];
    const cards = preview_cards().filter((card) => /\.(png|jpe?g|webp)$/i.test(preview_name(card)));
    if (!expected_url || expected_url !== active_mail_url()) throw new Error('邮件已切换');
    for (const card of cards.slice(0, 4)) {
        const img = card.querySelector('img');
        if (!img) continue;
        const url = new URL(img.src, location.href);
        if (url.origin !== location.origin || url.pathname !== '/attachment/downloadex') continue;
        try {
            img.loading = 'eager';
            await Promise.race([img.decode(), sleep(3000)]);
            if (!img.complete || Math.max(img.naturalWidth, img.naturalHeight) < 128 || img.src !== url.href) continue;
            const canvas = document.createElement('canvas');
            const scale = Math.min(1, 2200 / Math.max(img.naturalWidth, img.naturalHeight));
            canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
            canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
            const ctx = canvas.getContext('2d');
            if (!ctx) continue;
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            for (const quality of [0.88, 0.7, 0.5,]) {
                const data = canvas.toDataURL('image/jpeg', quality);
                if (data.length <= 400000 && data.startsWith('data:image/jpeg;base64,')) {
                    images.push(data);
                    break;
                }
            }
        }
        catch {
            continue;
        }
    }
    if (expected_url !== active_mail_url()) throw new Error('邮件已切换');
    return { images, total: cards.length, };
};

const extract_attachments = (selectors: Record<string, string>): MailAttachment[] => {
    const list: MailAttachment[] = [];
    const body_selector = selectors.body || default_selectors.body;
    for (const element of Array.from(document.querySelectorAll(body_selector))) {
        if (element instanceof HTMLElement && !is_visible(element)) continue;
        if (element instanceof HTMLIFrameElement) {
            try {
                if (element.contentDocument) {
                    extract_chips_from_root(element.contentDocument, list);
                }
            }
            catch {
                // ignore inaccessible iframe
            }
        }
        else {
            extract_chips_from_root(element, list);
        }
    }

    for (const card of preview_cards()) {
        add_attachment(list, preview_name(card));
    }
    const attachment_selector = selectors.attachments || default_selectors.attachments;
    const attachment_nodes = Array.from(document.querySelectorAll<HTMLElement>(attachment_selector))
        .filter((el) => is_visible(el) && !el.closest('iframe') && !el.matches('button, [role="button"], [data-testid*="download"], [data-testid*="preview"]'));
    const leaf_nodes = attachment_nodes.filter(
        (el) => !attachment_nodes.some((other) => other !== el && el.contains(other))
    );
    for (const node of leaf_nodes) {
        const anchor = node.querySelector<HTMLAnchorElement>('a[href]');
        const href = normalize_http_url(anchor?.getAttribute('href') || anchor?.href);
        const attr_name = node.getAttribute('data-file-name')
            || node.getAttribute('title')
            || node.querySelector<HTMLElement>('[title]')?.getAttribute('title')
            || '';
        const raw_text = (node.innerText || node.textContent || '')
            .replace(/\b(下载|预览|转存|查看|打开|download|preview)\b/gi, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        add_attachment(list, attr_name || raw_text, href);
    }
    return list;
};

const pick_sender_text = (selector: string) => {
    for (const element of Array.from(document.querySelectorAll(selector))) {
        if (element instanceof HTMLElement && !is_visible(element)) continue;
        if (element.matches('[data-testid="mail-detail-card-v2-header"]')) {
            const recipient_area = element.querySelector('[data-testid="mail-recipient-summary-v2-area"], [data-testid="mail-recipient-summary-v2"]');
            const pieces: string[] = [];
            element.querySelectorAll<HTMLElement>('*').forEach((node) => {
                if (recipient_area?.contains(node)) return;
                const email_attr = node.getAttribute('email') || node.getAttribute('data-email') || node.getAttribute('title') || '';
                if (email_attr.includes('@')) {
                    pieces.push(email_attr.trim());
                }
                if (node.children.length === 0) {
                    const value = (node.textContent ?? '').trim();
                    if (value) pieces.push(value);
                }
            });
            const text = pieces.join('\n').trim();
            if (text) {
                return text;
            }
        }
        const text = read_element_text(element);
        if (text) {
            return text;
        }
    }
    return '';
};

const email_reg = /[\w.+-]+@[\w-]+\.[\w.-]+/g;

const extract_emails = (text: string): string[] => {
    const matches = text.match(email_reg) ?? [];
    return Array.from(new Set(matches.map((item) => item.toLowerCase())));
};

const pick_email = (text: string, excluded: string[] = []) => {
    const blocked = new Set(excluded.map((item) => item.trim().toLowerCase()).filter(Boolean));
    const list = extract_emails(text);
    return list.find((email) => !blocked.has(email) && !Array.from(blocked).some((item) => email.includes(item))) ?? '';
};

const pick_body_labeled_email = (body: string, excluded: string[]) => {
    const match = body.match(/(?:^|[\r\n\s])(?:email|e-mail|mail|邮箱|客户邮箱|联系邮箱)\s*[:：]\s*[\r\n\s]*([\w.+-]+@[\w-]+\.[\w.-]+)/i);
    return pick_email(match?.[1] ?? '', excluded);
};

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

const is_visible = (element: HTMLElement): boolean => {
    if (element.checkVisibility && !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, })) return false;
    const style = window.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
};

const collapse_ws = (text: string) => text.replace(/\s+/g, '');

const html_to_plain_text = (html: string) => html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, '\'');

const find_reply_editor = (selectors: Record<string, string>): HTMLElement | null => {
    const candidates = Array.from(document.querySelectorAll<HTMLElement>(selectors.reply || default_selectors.reply));
    return candidates.find((element) => {
        if (!is_visible(element)) {
            return false;
        }
        if (element instanceof HTMLIFrameElement) {
            if (element.classList.contains('e_iframe')) {
                return false;
            }
            try {
                const doc = element.contentDocument;
                return Boolean(doc?.body?.isContentEditable || doc?.designMode === 'on');
            }
            catch {
                return false;
            }
        }
        return element.isContentEditable;
    }) ?? null;
};

const find_reply_button = (selectors: Record<string, string>): HTMLElement | null => {
    if (selectors.reply_button) {
        const custom = Array.from(document.querySelectorAll<HTMLElement>(selectors.reply_button)).find(is_visible);
        if (custom) {
            return custom;
        }
    }
    const by_title = Array.from(document.querySelectorAll<HTMLElement>('button[title="回复"], button[title="Reply"], [role="button"][title="回复"], [role="button"][title="Reply"]'))
        .find(is_visible);
    if (by_title) {
        return by_title;
    }
    const buttons = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]')).filter(is_visible);
    return buttons.find((el) => {
        const text = collapse_ws(el.innerText || el.textContent || '');
        return text === '回复' || text.toLowerCase() === 'reply';
    }) ?? null;
};

const is_send_button = (el: HTMLElement): boolean => {
    if (!is_visible(el) || (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') {
        return false;
    }
    const text = collapse_ws(el.innerText || el.textContent || '');
    return text === '发送' || text.toLowerCase() === 'send';
};

const find_send_button = (editor: HTMLElement, selectors: Record<string, string>): HTMLElement | null => {
    let current: HTMLElement | null = editor;
    for (let depth = 0; depth < 12 && current; depth += 1) {
        if (selectors.send_button) {
            const custom = Array.from(current.querySelectorAll<HTMLElement>(selectors.send_button)).find(is_visible);
            if (custom) {
                return custom;
            }
        }
        const buttons = Array.from(current.querySelectorAll<HTMLElement>('button, [role="button"]')).filter(is_send_button);
        const primary = buttons.find((btn) => btn.className.includes('primary'));
        if (primary) {
            return primary;
        }
        if (buttons.length > 0) {
            return buttons[0];
        }
        current = current.parentElement;
    }
    const global_buttons = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]')).filter(is_send_button);
    return global_buttons.find((btn) => btn.className.includes('primary')) ?? global_buttons[0] ?? null;
};

const contains_inserted_text = (target: HTMLElement, plain_text: string): boolean => {
    const expected_sample = collapse_ws(plain_text).slice(0, 40);
    if (!expected_sample) {
        return true;
    }
    const actual = collapse_ws(target.innerText || target.textContent || '');
    return actual.includes(expected_sample);
};

const place_caret_at_start = (doc: Document, target: HTMLElement) => {
    try {
        const selection = doc.getSelection();
        if (!selection) {
            return;
        }
        const range = doc.createRange();
        range.setStart(target, 0);
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
    }
    catch {
        // ignore caret placement failure
    }
};

const insert_into_editor = (editor: HTMLElement, html: string): boolean => {
    const plain_text = html_to_plain_text(html);
    const doc = editor instanceof HTMLIFrameElement ? editor.contentDocument : document;
    const target = editor instanceof HTMLIFrameElement ? doc?.body : editor;
    if (!doc || !target) {
        return false;
    }
    target.focus();
    place_caret_at_start(doc, target);
    doc.execCommand('insertHTML', false, html);
    target.dispatchEvent(new Event('input', { bubbles: true, }));
    if (contains_inserted_text(target, plain_text)) {
        return true;
    }
    const block = doc.createElement('div');
    block.innerHTML = html;
    target.insertBefore(block, target.firstChild);
    target.dispatchEvent(new Event('input', { bubbles: true, }));
    return contains_inserted_text(target, plain_text);
};

const find_mail_list_items = (): HTMLElement[] => {
    const list = Array.from(document.querySelectorAll<HTMLElement>(
        '[data-testid="module-layout-list-container"] [role="listitem"][data-mail-id], [role="listitem"][data-mail-id], [data-autolog-container="mail-list-item"]'
    )).filter(is_visible);
    return Array.from(new Set(list));
};

export const mail_id_from_url = (address: string): string => {
    try {
        const url = new URL(address);
        if (url.origin !== 'https://qiye.aliyun.com' || !url.pathname.startsWith('/alimail/entries/') || url.username || url.password) return '';
        const selected = url.searchParams.get('locateMailId');
        if (selected) return selected;
        const last = url.pathname.split('/').filter(Boolean).pop() ?? '';
        if (!last || last.length < 12) return '';
        const normalized = last.replace(/-/g, '+').replace(/_/g, '/');
        const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
        const parsed = JSON.parse(atob(padded)) as { id?: string };
        return typeof parsed.id === 'string' ? parsed.id : '';
    }
    catch {
        return '';
    }
};

const current_mail_id_from_url = () => mail_id_from_url(location.href);

const active_mail_url = () => {
    const id = current_mail_id_from_url();
    if (!id) return undefined;
    const selected = find_mail_list_items().filter((row) =>
        row.getAttribute('aria-current') === 'true' || row.getAttribute('aria-selected') === 'true'
    );
    if (selected.length && !selected.some((row) => row.dataset.mailId === id)) return undefined;
    const url = new URL(location.href);
    for (const key of Array.from(url.searchParams.keys())) {
        if (!['keyword', 'chatList', 'locateMailId', 'usedFilterKeys',].includes(key)) url.searchParams.delete(key);
    }
    url.hash = '';
    return url.href;
};

const find_active_mail_index = (items: HTMLElement[]): number => {
    const by_aria = items.findIndex((item) => {
        const current = item.getAttribute('aria-current');
        return Boolean(current && current !== 'false');
    });
    if (by_aria !== -1) {
        return by_aria;
    }
    const by_selected = items.findIndex((item) => item.getAttribute('aria-selected') === 'true');
    if (by_selected !== -1) {
        return by_selected;
    }
    const url_id = current_mail_id_from_url();
    if (url_id) {
        return items.findIndex((item) => item.getAttribute('data-mail-id') === url_id);
    }
    return -1;
};

const set_native_input_value = (input: HTMLInputElement, value: string) => {
    if (!Reflect.set(HTMLInputElement.prototype, 'value', value, input)) {
        input.value = value;
    }
    input.dispatchEvent(new Event('input', { bubbles: true, }));
    input.dispatchEvent(new Event('change', { bubbles: true, }));
};

const find_search_input = (selector: string): HTMLInputElement | null => {
    const candidates = Array.from(document.querySelectorAll<HTMLInputElement>(selector))
        .filter((el) => {
            if (!is_visible(el) || el.disabled || el.readOnly) return false;
            if (el.type === 'hidden' || el.type === 'checkbox' || el.type === 'radio') return false;
            if (el.closest('[data-testid="mail-detail-card-v2-container"]')) return false;
            return true;
        });
    if (candidates.length === 0) {
        return null;
    }
    candidates.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    return candidates[0];
};

const find_search_trigger = (): HTMLElement | null => {
    const candidates = Array.from(document.querySelectorAll<HTMLElement>(
        '[data-testid*="search"], [aria-label*="搜索"], [title*="搜索"], button[class*="search" i]'
    )).filter((el) => {
        if (!is_visible(el)) return false;
        const rect = el.getBoundingClientRect();
        return rect.top >= 0 && rect.top < 140;
    });
    return candidates[0] ?? null;
};

const find_search_submit_button = (input: HTMLInputElement, selector: string): HTMLElement | null => {
    const container = input.closest('form, [data-testid*="search"], header, [class*="search" i]') ?? input.parentElement;
    if (container) {
        const local_candidates = Array.from(container.querySelectorAll<HTMLElement>(
            `${selector}, button, [role="button"]`
        )).filter((el) => {
            if (!is_visible(el) || el === input) return false;
            const label = collapse_ws(`${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('title') ?? ''} ${el.textContent ?? ''}`);
            if (/清除|清空|关闭|取消|clear|close|reset/i.test(label)) return false;
            if (el.getAttribute('type') === 'submit') return true;
            return /搜索|查找|search/i.test(label);
        });
        if (local_candidates.length > 0) {
            return local_candidates[0];
        }
    }
    const global_candidates = Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(is_visible);
    return global_candidates[0] ?? null;
};

const score_mail_item = (item: HTMLElement, options: LocateMailOptions): number => {
    const text = (item.innerText || item.textContent || '').toLowerCase();
    if (/\[已发送\]|\[已删除\]|\[草稿\]/.test(text)) return -1;
    let score = 0;
    const order_no = (options.order_no ?? '').trim().toLowerCase();
    if (order_no.length >= 5 && text.includes(order_no)) {
        score += 50;
    }
    const email = options.customer_email.trim().toLowerCase();
    if (email && extract_emails(text).includes(email)) {
        score += 30;
    }
    const name = (options.customer_name ?? '').trim().toLowerCase();
    if (name.length >= 2 && text.includes(name)) {
        score += 15;
    }
    const subject = (options.source_subject ?? '')
        .replace(/^(?:re|fwd|fw|回复|转发)\s*[:：]\s*/i, '')
        .trim()
        .toLowerCase();
    if (subject.length >= 4 && text.includes(subject)) {
        score += 20;
    }
    return score;
};

const pick_best_mail_item = (items: HTMLElement[], options: LocateMailOptions): { item: HTMLElement; score: number } => {
    let best_item = items[0];
    let best_score = score_mail_item(items[0], options);
    for (let index = 1; index < items.length; index += 1) {
        const candidate = items[index];
        const score = score_mail_item(candidate, options);
        if (score > best_score) {
            best_item = candidate;
            best_score = score;
        }
    }
    return { item: best_item, score: best_score, };
};

const open_mail_list_item = async (target: HTMLElement, selectors: Record<string, string>): Promise<string> => {
    const target_id = target.getAttribute('data-mail-id') ?? '';
    const prev_url = location.href;
    const prev_body = pick_text(selectors.body);
    target.scrollIntoView({ block: 'nearest', });
    const click_target = target.querySelector<HTMLElement>('[data-testid="mail-multi-line-layout-v2"]') ?? target;
    click_target.click();
    for (let attempt = 0; attempt < 24; attempt += 1) {
        await sleep(150);
        const current_selected = target.getAttribute('aria-current');
        const url_changed = location.href !== prev_url;
        const next_body = pick_text(selectors.body);
        const body_ready = Boolean(next_body) && (next_body !== prev_body || url_changed);
        if ((current_selected && current_selected !== 'false') && body_ready) {
            await sleep(120);
            break;
        }
    }
    return target_id;
};

export class AliyunMailAdapter implements MailSiteAdapter {
    selectors = default_selectors;

    read_context(overrides: Record<string, string>, system_senders: string[], keywords: string[], account_email = ''): MailContext {
        const selectors = { ...default_selectors, ...overrides, };
        const subject = pick_text(selectors.subject).replace(/\s*添加标签\s*$/u, '').trim();
        const sender_text = pick_sender_text(selectors.sender);
        const picked_body = pick_text(selectors.body);
        const attachments = extract_attachments(selectors);
        const body_detected = Boolean(picked_body) || attachments.length > 0;
        const body = picked_body;
        const recipient = pick_text(selectors.recipient);
        const system = system_senders.length ? system_senders : DEFAULT_SYSTEM_SENDERS;
        const excluded = [...system, account_email,];
        const all_text = `${subject}\n${sender_text}\n${body}`;
        const sender_email = pick_email(sender_text);
        const sender_is_system = system.some((item) => item && sender_text.toLowerCase().includes(item.toLowerCase()));
        const looks_like_contact_form = /contact form|new customer message/i.test(all_text);
        const is_contact_form = keywords.some((item) => item && all_text.toLowerCase().includes(item.toLowerCase()))
            || sender_is_system
            || looks_like_contact_form;
        const email_in_body = pick_body_labeled_email(body, excluded);
        const customer_email = (is_contact_form || !sender_email)
            ? email_in_body || pick_email(body, excluded) || sender_email
            : sender_email;
        const recipient_is_system = sender_is_system
            || system.some((item) => item && recipient.toLowerCase().includes(item.toLowerCase()));
        return {
            mail_url: body_detected ? active_mail_url() : undefined,
            subject,
            sender: sender_text,
            customer_email,
            body,
            body_detected,
            is_contact_form,
            recipient_is_system,
            manual_text: '',
            attachments,
        };
    }

    insert_reply(html: string): boolean {
        const editor = find_reply_editor(default_selectors);
        if (!editor) {
            return false;
        }
        return insert_into_editor(editor, html);
    }

    async insert_reply_async(html: string, options?: InsertReplyOptions): Promise<InsertReplyResult> {
        const selectors = { ...default_selectors, ...(options?.selectors ?? {}), };
        const changed = () => Boolean(options?.expected_url && (!active_mail_url()
            || current_mail_id_from_url() !== mail_id_from_url(options.expected_url)));
        const mismatch = { ok: false, opened_reply: false, sent: false, error: '原信已切换，操作已取消', };
        if (changed()) return mismatch;
        let opened_reply = false;
        let editor = find_reply_editor(selectors);
        if (!editor && options?.auto_open !== false) {
            const reply_button = find_reply_button(selectors);
            if (reply_button) {
                reply_button.click();
                opened_reply = true;
                for (let attempt = 0; attempt < 26; attempt += 1) {
                    await sleep(150);
                    editor = find_reply_editor(selectors);
                    if (editor) {
                        await sleep(200);
                        break;
                    }
                }
            }
        }
        if (!editor) {
            return {
                ok: false,
                opened_reply,
                sent: false,
                error: opened_reply ? '已点击回复但未检测到编辑框' : '未找到打开的回复框或回复按钮',
            };
        }
        if (changed()) return mismatch;
        const inserted = insert_into_editor(editor, html);
        if (!inserted) {
            return {
                ok: false,
                opened_reply,
                sent: false,
                error: '回复内容写入编辑框失败',
            };
        }
        if (options?.auto_send) {
            await sleep(250);
            if (changed()) return mismatch;
            const send_button = find_send_button(editor, selectors);
            if (!send_button) {
                return {
                    ok: true,
                    opened_reply,
                    sent: false,
                    error: '已填入回复框，但未找到发送按钮，请手动点击发送',
                };
            }
            send_button.click();
            return { ok: true, opened_reply, sent: true, };
        }
        return { ok: true, opened_reply, sent: false, };
    }

    async navigate_mail(direction: 'prev' | 'next', overrides?: Record<string, string>): Promise<NavigateMailResult> {
        const selectors = { ...default_selectors, ...(overrides ?? {}), };
        const items = find_mail_list_items();
        if (items.length === 0) {
            return { ok: false, error: '未找到邮件列表，请确认当前在阿里邮箱列表页', };
        }
        const current_index = find_active_mail_index(items);
        let target_index: number;
        if (current_index === -1) {
            target_index = 0;
        }
        else {
            target_index = direction === 'prev' ? current_index - 1 : current_index + 1;
        }
        if (target_index < 0) {
            return { ok: false, boundary: 'start', error: '已经是第一封邮件', };
        }
        if (target_index >= items.length) {
            return { ok: false, boundary: 'end', error: '已经是当前列表最后一封邮件', };
        }
        const target = items[target_index];
        const target_id = await open_mail_list_item(target, selectors);
        return { ok: true, mail_id: target_id, };
    }

    async locate_mail(options: LocateMailOptions): Promise<LocateMailResult> {
        const query = options.customer_email.trim();
        if (!query) {
            return { ok: false, error: '客户邮箱为空，无法定位', };
        }
        const selectors = { ...default_selectors, ...(options.selectors ?? {}), };
        const current = this.read_context(
            selectors,
            options.system_senders ?? [],
            options.keywords ?? [],
            options.account_email ?? ''
        );
        if (current.body_detected && current.customer_email.trim().toLowerCase() === query.toLowerCase()) {
            return { ok: true, already_open: true, mail_id: current_mail_id_from_url(), };
        }

        const open_match = async (items: HTMLElement[]): Promise<LocateMailResult> => {
            const best = pick_best_mail_item(items, options);
            if (best.score <= 0) return { ok: false, error: '未找到匹配的收件邮件', };
            const mail_id = await open_mail_list_item(best.item, selectors);
            for (let attempt = 0; attempt < 12; attempt++) {
                const opened = this.read_context(selectors, options.system_senders ?? [], options.keywords ?? [], options.account_email ?? '');
                if (opened.body_detected && opened.customer_email.trim().toLowerCase() === query.toLowerCase()) {
                    return { ok: true, mail_id, matched_count: items.length, };
                }
                await sleep(150);
            }
            return { ok: false, error: '已找到搜索结果，但未能确认正文和客户邮箱，请手动打开对应来信', };
        };
        const highlighted = (items: HTMLElement[]) => items.filter((item) =>
            Array.from(item.querySelectorAll('mark.highlight')).some((mark) =>
                mark.textContent?.trim().toLowerCase() === query.toLowerCase()
            )
        );
        const visible_matches = highlighted(find_mail_list_items());
        if (visible_matches.length) return open_match(visible_matches);

        let search_input = find_search_input(selectors.search_input);
        if (!search_input) {
            const trigger = find_search_trigger();
            if (trigger) {
                trigger.click();
                await sleep(250);
                search_input = find_search_input(selectors.search_input);
            }
        }

        if (!search_input) {
            const existing_items = find_mail_list_items();
            if (existing_items.length > 0) {
                const best = pick_best_mail_item(existing_items, options);
                if (best.score > 0) {
                    return open_match(existing_items);
                }
            }
            return { ok: false, error: '未找到阿里邮箱搜索框，请确认当前在邮箱主界面', };
        }

        const prev_url = location.href;
        const prev_items = find_mail_list_items();
        const prev_ids = prev_items.map((el) => el.getAttribute('data-mail-id') ?? '').join(',');
        const already_searched = search_input.value.trim().toLowerCase() === query.toLowerCase();

        search_input.focus();
        set_native_input_value(search_input, query);
        await sleep(120);
        for (const type of ['keydown', 'keypress', 'keyup',] as const) {
            search_input.dispatchEvent(new KeyboardEvent(type, {
                key: 'Enter',
                code: 'Enter',
                keyCode: 13,
                which: 13,
                bubbles: true,
                cancelable: true,
            }));
        }

        await sleep(320);
        const after_enter_ids = find_mail_list_items().map((el) => el.getAttribute('data-mail-id') ?? '').join(',');
        if (after_enter_ids === prev_ids && location.href === prev_url && !already_searched) {
            const submit_btn = find_search_submit_button(search_input, selectors.search_button);
            if (submit_btn) {
                submit_btn.click();
            }
        }

        let matched_items: HTMLElement[] = [];
        for (let attempt = 0; attempt < 28; attempt += 1) {
            const items = find_mail_list_items();
            const next_ids = items.map((el) => el.getAttribute('data-mail-id') ?? '').join(',');
            const changed = next_ids !== prev_ids || location.href !== prev_url;
            const matches = highlighted(items);
            if (matches.length) return open_match(matches);
            if (items.length > 0 && (changed || already_searched) && items.some((item) => score_mail_item(item, options) > 0)) {
                await sleep(180);
                matched_items = find_mail_list_items();
                if (!matched_items.length) continue;
                break;
            }
            if (changed && items.length === 0 && attempt >= 6) {
                const list_container = document.querySelector<HTMLElement>('[data-testid="module-layout-list-container"]');
                const container_text = list_container?.innerText ?? '';
                if (/没有找到|无搜索结果|暂无邮件|没有相关邮件|no results/i.test(container_text)) {
                    break;
                }
            }
            await sleep(160);
        }

        if (matched_items.length === 0) {
            return { ok: false, matched_count: 0, error: `未搜索到 ${query} 的相关邮件`, };
        }

        return open_match(matched_items);
    }
}
