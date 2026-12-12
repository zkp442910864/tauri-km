import { invoke } from '@tauri-apps/api/core';
import type { IConfig } from '@/pages/Home/modules/types/index.type';

// Rust 读写原有 web_cache_data，返回的密钥和固定令牌均为掩码。
export const loadShopifyConfig = (name: string) =>
    invoke<IConfig['config'] | null>('load_shopify_config', { name, });

export const saveShopifyConfig = ({ name, config, }: IConfig) =>
    invoke<IConfig['config']>('save_shopify_config', { name, config, });

export const testShopifyConnection = ({ name, config, }: IConfig) =>
    invoke<string>('test_shopify_connection', { name, config, });
