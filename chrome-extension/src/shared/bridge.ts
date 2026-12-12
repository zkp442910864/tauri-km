import { DEFAULT_BRIDGE_PORT, EXTENSION_ORIGIN } from '@shared/mail/constants';

export interface BindData {
    account_id: string;
    account_name: string;
    token: string;
    port: number;
    mail_url: string;
}

export interface BridgeRequestOptions {
    method?: 'GET' | 'POST';
    body?: unknown;
    anonymous?: boolean;
    port?: number;
    keepalive?: boolean;
}

export const get_bind_data = async (): Promise<BindData | null> => {
    const data = await chrome.storage.local.get('mail_bind');
    return (data.mail_bind as BindData | undefined) ?? null;
};

export const set_bind_data = async (data: BindData) => {
    await chrome.storage.local.set({ mail_bind: data });
};

export const bridge_fetch = async <T>(path: string, options: BridgeRequestOptions = {}): Promise<T> => {
    const bind = await get_bind_data();
    const port = options.port ?? bind?.port ?? DEFAULT_BRIDGE_PORT;
    const headers: Record<string, string> = { 'X-Extension-Origin': EXTENSION_ORIGIN, };
    if (!options.anonymous) {
        if (!bind) {
            throw new Error('扩展尚未绑定账号');
        }
        headers.Authorization = `Bearer ${bind.token}`;
    }
    if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json';
    }
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        keepalive: options.keepalive,
    });
    const text = await response.text();
    let data: unknown = text;
    try {
        data = JSON.parse(text);
    }
    catch {
        //
    }
    if (!response.ok) {
        const message = typeof data === 'object' && data && 'error' in data
            ? String((data as {error: unknown}).error)
            : `Bridge 返回 ${response.status}`;
        throw new Error(message);
    }
    return data as T;
};
