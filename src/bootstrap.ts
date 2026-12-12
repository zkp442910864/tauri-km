import { GLOBAL_DATA } from '@/pages/Home/modules/global_data';
import { init_shopify_admin_api } from '@/pages/Home/modules/shopify_admin_api';
import { loadShopifyConfig } from '@/pages/Home/modules/store';
import { init_database } from '@/pages/Home/modules/database';
import { log_error } from '@/utils';
import { message } from 'antd';

export const bootstrap_promise = (async () => {
    const { name, config, } = GLOBAL_DATA.CURRENT_STORE;
    try {
        const saved = await loadShopifyConfig(name);
        GLOBAL_DATA.CURRENT_STORE = { name, config: { ...config, ...saved, }, };
    }
    catch {
        log_error.save_error('读取店铺配置失败');
        void message.error('读取店铺配置失败，请重启应用后重试');
    }
    init_shopify_admin_api();
    await init_database();
})();

export const bootstrap = () => bootstrap_promise;
