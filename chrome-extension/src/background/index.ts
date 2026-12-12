import { bridge_fetch, get_bind_data, set_bind_data, type BindData } from '../shared/bridge';

interface ExtensionMessage {
    type: string;
    payload?: Record<string, unknown>;
    code?: string;
    port?: number;
}

const consumed_codes = new Set<string>();

const bind_with_code = async (code: string, port?: number) => {
    const bind = await bridge_fetch<BindData>('/api/bind', {
        method: 'POST',
        body: { code },
        anonymous: true,
        port,
    });
    await set_bind_data(bind);
    if (bind.mail_url) {
        const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1/*', });
        const tab = tabs.find((item) => item.url?.includes(`code=${code}`)) ?? tabs[0];
        if (tab?.id !== undefined) {
            await chrome.tabs.update(tab.id, { url: bind.mail_url, });
        }
        else {
            await chrome.tabs.create({ url: bind.mail_url, });
        }
    }
    return bind;
};

const try_bind_tab_url = async (url?: string) => {
    if (!url || !url.includes('/bind?code=')) {
        return;
    }
    const parsed = new URL(url);
    const code = parsed.searchParams.get('code') ?? '';
    if (!code || consumed_codes.has(code)) {
        return;
    }
    consumed_codes.add(code);
    const port = parsed.port ? Number(parsed.port) : undefined;
    try {
        await bind_with_code(code, port);
    }
    catch {
        consumed_codes.delete(code);
    }
};

const scan_bind_tabs = async () => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1/*', });
    for (const tab of tabs) {
        await try_bind_tab_url(tab.url);
    }
};

const schedule_scan_bind_tabs = () => {
    void scan_bind_tabs();
    setTimeout(() => void scan_bind_tabs(), 600);
    setTimeout(() => void scan_bind_tabs(), 1800);
};

let empty_exit_timer: ReturnType<typeof setTimeout> | null = null;
let exit_in_flight = false;

const cancel_empty_exit = () => {
    exit_in_flight = false;
    if (empty_exit_timer) {
        clearTimeout(empty_exit_timer);
        empty_exit_timer = null;
    }
};

const check_empty_tabs_and_exit = async () => {
    if (exit_in_flight) {
        return;
    }
    try {
        const [tabs, windows] = await Promise.all([
            chrome.tabs.query({}),
            chrome.windows.getAll(),
        ]);
        if (tabs.length > 0 && windows.length > 0) {
            return;
        }
        const bind = await get_bind_data();
        if (!bind) {
            return;
        }
        exit_in_flight = true;
        await bridge_fetch('/api/browser/exit', {
            method: 'POST',
            body: {},
            keepalive: true,
        });
    }
    catch {
        exit_in_flight = false;
    }
};

const schedule_empty_tabs_check = () => {
    void check_empty_tabs_and_exit();
    if (empty_exit_timer) {
        clearTimeout(empty_exit_timer);
    }
    empty_exit_timer = setTimeout(() => {
        empty_exit_timer = null;
        void check_empty_tabs_and_exit();
    }, 300);
};

chrome.runtime.onInstalled.addListener(() => {
    void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    schedule_scan_bind_tabs();
});

chrome.runtime.onStartup.addListener(() => {
    schedule_scan_bind_tabs();
});

chrome.tabs.onCreated.addListener((tab) => {
    cancel_empty_exit();
    void try_bind_tab_url(tab.pendingUrl ?? tab.url);
});

chrome.windows.onCreated.addListener(() => {
    cancel_empty_exit();
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    if (changeInfo.url || changeInfo.status === 'complete') {
        void try_bind_tab_url(changeInfo.url ?? tab.url);
    }
});

chrome.tabs.onRemoved.addListener(() => {
    schedule_empty_tabs_check();
});

chrome.windows.onRemoved.addListener(() => {
    schedule_empty_tabs_check();
});

schedule_scan_bind_tabs();

chrome.runtime.onMessage.addListener((message: ExtensionMessage, _sender, sendResponse) => {
    if (message.type === 'mail-bind-code' && message.code) {
        void (async () => {
            try {
                if (consumed_codes.has(message.code!)) {
                    sendResponse({ ok: true, });
                    return;
                }
                consumed_codes.add(message.code!);
                const bind = await bind_with_code(message.code!, message.port);
                sendResponse({ ok: true, bind, });
            }
            catch (error) {
                consumed_codes.delete(message.code!);
                sendResponse({ ok: false, error: String(error), });
            }
        })();
        return true;
    }
    if (message.type === 'mail-bridge' && message.payload) {
        const { path, options, } = message.payload as {
            path: string;
            options?: { method?: 'GET' | 'POST'; body?: unknown; anonymous?: boolean };
        };
        void bridge_fetch(path, options)
            .then((data) => sendResponse({ ok: true, data, }))
            .catch((error: unknown) => sendResponse({ ok: false, error: String(error), }));
        return true;
    }
    return false;
});
