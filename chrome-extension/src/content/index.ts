import { AliyunMailAdapter, read_attachment_images } from '../shared/adapter';

const adapter = new AliyunMailAdapter();
const AUTO_LOGIN_KEY = 'mail_assistant_auto_login_attempted';

const set_input_value = (input: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (setter) {
        setter.call(input, value);
    }
    else {
        input.value = value;
    }
    input.dispatchEvent(new Event('input', { bubbles: true, }));
    input.dispatchEvent(new Event('change', { bubbles: true, }));
};

const is_visible = (element: HTMLElement) => {
    const style = window.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
};

const find_login_controls = () => {
    const password_input = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"], #password'))
        .find((el) => !el.disabled && is_visible(el));
    if (!password_input) {
        return null;
    }
    const username_input = Array.from(document.querySelectorAll<HTMLInputElement>(
        'input[name="username"], #username, input[type="email"], input[type="text"], input:not([type])'
    )).find((el) => el !== password_input && !el.disabled && !el.readOnly && is_visible(el));
    if (!username_input) {
        return null;
    }
    const submit_button = Array.from(document.querySelectorAll<HTMLElement>(
        'button[type="submit"], input[type="submit"], button'
    )).find((el) => {
        if (!is_visible(el)) return false;
        const text = (el.textContent || (el as HTMLInputElement).value || '').replace(/\s+/g, '');
        if (el.getAttribute('type') === 'submit') return true;
        return /^(登录|登入|signin|login)$/i.test(text)
            || (text.includes('登录') && !/扫码|钉钉|短信|忘记|注册|其他/.test(text));
    });
    return { username_input, password_input, submit_button, };
};

const check_agreement_if_needed = () => {
    const checkboxes = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    for (const checkbox of checkboxes) {
        if (checkbox.checked || checkbox.disabled) continue;
        const container_text = (checkbox.closest('label, div, p')?.textContent ?? '').trim();
        if (/同意|协议|隐私|条款|agree|policy/i.test(container_text)) {
            checkbox.click();
        }
    }
};

const try_auto_login = async () => {
    const is_login_page = location.hostname === 'qiye.aliyun.com'
        && (location.pathname.includes('/login') || location.pathname.includes('/auth/login'));
    if (!is_login_page) {
        return;
    }
    if (sessionStorage.getItem(AUTO_LOGIN_KEY) === '1') {
        return;
    }
    let creds: { email?: string; password?: string } | undefined;
    try {
        const result = await chrome.runtime.sendMessage({
            type: 'mail-bridge',
            payload: { path: '/api/login-credentials', },
        }) as { ok?: boolean; data?: { email?: string; password?: string } } | undefined;
        if (!result?.ok) return;
        creds = result.data;
    }
    catch {
        return;
    }
    const email = creds?.email?.trim() ?? '';
    const password = creds?.password ?? '';
    if (!email || !password) {
        return;
    }
    for (let attempt = 0; attempt < 25; attempt += 1) {
        const controls = find_login_controls();
        if (controls) {
            sessionStorage.setItem(AUTO_LOGIN_KEY, '1');
            controls.username_input.focus();
            set_input_value(controls.username_input, email);
            controls.password_input.focus();
            set_input_value(controls.password_input, password);
            check_agreement_if_needed();
            if (controls.submit_button) {
                window.setTimeout(() => controls.submit_button?.click(), 180);
            }
            return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 300));
    }
};

if (location.href.includes('/bind?code=')) {
    document.documentElement.dataset.mailBindHandled = '1';
    const parsed = new URL(location.href);
    const code = parsed.searchParams.get('code') ?? '';
    const port = parsed.port ? Number(parsed.port) : undefined;
    void chrome.runtime.sendMessage({ type: 'mail-bind-code', code, port, })
        .then((result?: { ok?: boolean; error?: string; bind?: { mail_url?: string } }) => {
            if (result?.ok) {
                document.body.innerText = '绑定成功，正在跳转到邮箱…';
                const mail_url = result.bind?.mail_url;
                if (mail_url) {
                    window.setTimeout(() => {
                        if (location.href.includes('/bind?code=')) {
                            location.replace(mail_url);
                        }
                    }, 300);
                }
            }
            else if (result?.error) {
                document.body.innerText = `绑定失败: ${result.error}`;
            }
        })
        .catch((error: unknown) => {
            document.body.innerText = `绑定失败: ${String(error)}`;
        });
}

void try_auto_login();

chrome.runtime.onMessage.addListener((message: {type: string, payload?: unknown}, _sender, sendResponse) => {
    if (window.top !== window) {
        return false;
    }
    if (message.type === 'mail-read-images') {
        void read_attachment_images(String(message.payload ?? '')).then(sendResponse, () => sendResponse(null));
        return true;
    }
    if (message.type === 'mail-read-context') {
        const payload = (message.payload ?? {}) as {
            selectors?: Record<string, string>;
            system_senders?: string[];
            keywords?: string[];
            account_email?: string;
        };
        sendResponse(adapter.read_context(
            payload.selectors ?? {},
            payload.system_senders ?? [],
            payload.keywords ?? [],
            payload.account_email ?? ''
        ));
        return true;
    }
    if (message.type === 'mail-navigate') {
        const payload = (message.payload ?? {}) as {
            direction?: 'prev' | 'next';
            selectors?: Record<string, string>;
        };
        const direction = payload.direction === 'prev' ? 'prev' : 'next';
        void adapter.navigate_mail(direction, payload.selectors ?? {}).then((result) => {
            sendResponse(result);
        });
        return true;
    }
    if (message.type === 'mail-locate') {
        const payload = (message.payload ?? {}) as {
            customer_email?: string;
            customer_name?: string | null;
            order_no?: string | null;
            source_subject?: string | null;
            selectors?: Record<string, string>;
            system_senders?: string[];
            keywords?: string[];
            account_email?: string;
        };
        void adapter.locate_mail({
            customer_email: String(payload.customer_email ?? ''),
            customer_name: payload.customer_name ?? null,
            order_no: payload.order_no ?? null,
            source_subject: payload.source_subject ?? null,
            selectors: payload.selectors ?? {},
            system_senders: payload.system_senders ?? [],
            keywords: payload.keywords ?? [],
            account_email: payload.account_email ?? '',
        }).then((result) => {
            sendResponse(result);
        });
        return true;
    }
    if (message.type === 'mail-insert-reply') {
        const payload = (message.payload ?? {}) as {
            html?: string;
            expected_url?: string;
            auto_open?: boolean;
            auto_send?: boolean;
            selectors?: Record<string, string>;
        };
        const html = String(payload.html ?? '');
        void adapter.insert_reply_async(html, {
            expected_url: payload.expected_url,
            auto_open: payload.auto_open ?? true,
            auto_send: payload.auto_send ?? false,
            selectors: payload.selectors ?? {},
        }).then((result) => {
            if (!result.ok) {
                void navigator.clipboard.writeText(html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''));
            }
            sendResponse({ ...result, fallback_clipboard: !result.ok, });
        });
        return true;
    }
    return false;
});
