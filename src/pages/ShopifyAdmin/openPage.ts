import { message } from 'antd';
import { open } from '@tauri-apps/plugin-shell';
import { GLOBAL_DATA } from '@/pages/Home/modules/global_data';
import { log_error } from '@/utils';

export const openPage = async (url: string) => {
    try {
        const page = new URL(url);
        if (page.protocol !== 'https:' || page.username || page.password) throw new Error();
        await open(page.href);
    }
    catch {
        log_error.save_error('打开 Shopify 页面失败');
        void message.error('无法打开页面，请检查链接或系统浏览器');
    }
};

export const openAdmin = (id: string, resource: 'orders' | 'products' = 'orders') => {
    const host = GLOBAL_DATA.CURRENT_STORE.config.store_domain.replace(/^https:\/\//, '').replace(/\/$/, '');
    const number = id.split('/').at(-1);
    if (!/^[a-z0-9-]+\.myshopify\.com$/i.test(host) || !number || !/^\d+$/.test(number)) {
        void message.error('店铺域名或资源编号无效');
        return;
    }
    void openPage('https://' + host + '/admin/' + resource + '/' + number);
};
