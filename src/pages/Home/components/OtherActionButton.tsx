import { Button, Dropdown } from 'antd';
import { FC, ReactNode } from 'react';
import { useStateExtend } from '@/hooks';
import { open } from '@tauri-apps/plugin-shell';
import { appDataDir, join } from '@tauri-apps/api/path';
import { confirm, log_error, LogOrErrorSet } from '@/utils';
import { DB_NAME, reset_database, table } from '../modules/database';
import { shopify_admin_api } from '../modules/shopify_admin_api';
import { AmazonAction } from '../modules/core/amazon_action';
import { amazon_choice_fn } from './AmazonChoice';
import { config_editor_fn } from './ConfigEditor';

/**
 * 其他操作按钮组件 —— 提供下拉菜单形式的辅助操作集合。
 *
 * 包含以下操作：
 * - Amazon 数据写入库
 * - 打开数据库文件
 * - 重置数据库
 * - 打开临时文件夹
 * - 配置管理
 *
 * @param children - 按钮内容
 * @param assign_skus - 当前已指定的 SKU 列表（用于筛选操作范围）
 * @param site - 当前选中的站点代码（如 'us'、'ca'）
 */
export const OtherActionButton: FC<{children: ReactNode, assign_skus: string[], site: string}> = ({
    children,
    assign_skus,
    site,
}) => {
    const [loading, setLoading,] = useStateExtend(false);

    return (
        <Dropdown
            menu={{
                items: [
                    {
                        key: 'amazon_in_sql_data',
                        label: 'amazon数据写入库',
                    },
                    {
                        key: 'open_sql_file',
                        label: '打开sql文件',
                    },
                    {
                        key: 'open_web_cache_data_file',
                        label: '打开web_cache_data文件',
                    },
                    {
                        key: 'open_config_editor',
                        label: '配置管理',
                    },
                    {
                        key: 'reset_db',
                        label: '重置数据库',
                    },
                    {
                        key: 'check_low_price',
                        label: '价格异常检查',
                    },
                ],
                onClick: (e) => {
                    const handleClick = async () => {
                        const key = e.key;
                        const title = (e.domEvent.target as HTMLSpanElement).innerText;

                        void setLoading(true);
                        await log_error.capture_error(async () => {
                            if (key === 'amazon_in_sql_data') {
                                await confirm(title);
                                const amazon_data = await new AmazonAction(assign_skus, site);
                                await table.amazon_product.push_data(amazon_data.sku_data);
                            }
                            else if (key === 'open_sql_file') {
                                const base_url = await appDataDir();
                                const url = await join(base_url, DB_NAME);
                                await open(url);
                            }
                            else if (key === 'open_web_cache_data_file') {
                                const base_url = await appDataDir();
                                const url = await join(base_url, 'web_cache_data');
                                await open(url);
                            }
                            else if (key === 'reset_db') {
                                await confirm(title);
                                await reset_database();
                            }
                            else if (key === 'open_amazon_choice') {
                                await amazon_choice_fn();
                            }
                            else if (key === 'open_config_editor') {
                                await config_editor_fn();
                            }
                            else if (key === 'check_low_price') {
                                const log = LogOrErrorSet.get_instance();
                                log.push_log('开始在线查询 Shopify 产品价格...', { title: true, });
                                const products = await shopify_admin_api.get_all_product_prices();
                                log.push_log(`共查询到 ${products.length} 个活跃产品`);
                                const low_products = products.filter(p => {
                                    const price = parseFloat(p.price);
                                    return !isNaN(price) && price > 0 && price < 5;
                                });
                                if (low_products.length === 0) {
                                    log.push_log('✅ 所有产品价格正常，无低于 $5 的异常产品');
                                }
                                else {
                                    log.push_log(`⚠️ 发现 ${low_products.length} 个产品价格低于 $5:`, { error: true, });
                                    low_products.forEach(item => {
                                        log.push_log(`  SKU: ${item.sku} | 价格: $${parseFloat(item.price).toFixed(2)} | 标题: ${item.title}`);
                                    });
                                }
                                log.push_log(`价格检查完成，共 ${products.length} 个产品，${low_products.length} 个异常`, { is_fill_row: true, });
                            }
                        });
                        void setLoading(false);
                    };
                    void handleClick();
                },
            }}
            placement="bottomLeft"
        >
            <Button loading={loading}>{children}</Button>
        </Dropdown>
    );
};

