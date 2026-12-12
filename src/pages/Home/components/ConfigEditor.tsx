import { useStateExtend } from '@/hooks';
import { open } from '@tauri-apps/plugin-shell';
import { log_error } from '@/utils';
import { Button, Form, Input, Select, Space, Typography, message } from 'antd';
import { useShop } from '@/store/shop';
import { GLOBAL_DATA, update_current_config } from '@/pages/Home/modules/global_data';
import { testShopifyConnection } from '@/pages/Home/modules/store';
import { IConfig } from '@/pages/Home/modules/types/index.type';

const dashboardUrl = 'https://dev.shopify.com/dashboard/143420203/apps/199488045057';

const appsUrl = 'https://dev.shopify.com/dashboard/143420203/apps';
const openDashboard = async (url: string) => {
    try {
        await open(url);
    }
    catch {
        log_error.save_error('打开 Shopify 开发者后台失败');
        void message.error('无法打开浏览器，请复制链接手动访问');
    }
};

/**
 * 配置编辑器组件 —— 以表单形式编辑当前店铺配置。
 *
 * 功能：
 * - 展示当前 GLOBAL_DATA 中的配置数据
 * - 支持编辑所有配置字段（access_token、api_version、store_domain 等）
 * - amazon_domains 支持动态列表编辑（站点代码 + 域名）
 * - amazon_collection_urls 支持多值标签输入
 * - 保存时同步更新 GLOBAL_DATA 内存 + Tauri Store 持久化
 */
export const ConfigEditor = () => {
    const [form,] = Form.useForm<IConfig['config']>();
    const [loading, setLoading,] = useStateExtend(false);

    /** 初始化表单值为当前配置 */
    const init_values: IConfig['config'] = {
        ...GLOBAL_DATA.CURRENT_STORE.config,
        amazon_domains: (GLOBAL_DATA.CURRENT_STORE.config.amazon_domains || []).slice(),
        amazon_collection_urls: [...GLOBAL_DATA.CURRENT_STORE.config.amazon_collection_urls,],
    };

    const [testing, setTesting,] = useStateExtend(false);
    const clientId = Form.useWatch('client_id', form) ?? init_values.client_id;
    const secret = Form.useWatch('client_secret', form) ?? init_values.client_secret;

    const submit = async (test: boolean) => {
        const busy = test ? setTesting : setLoading;
        void busy(true);
        try {
            const values = await form.validateFields();
            values.store_domain = 'https://' + values.store_domain.trim().replace(/^https:\/\//i, '').replace(/\/$/, '').toLowerCase();
            values.access_token = values.access_token?.trim() || '';
            values.client_id = values.client_id?.trim() || '';
            values.client_secret = values.client_secret?.trim() || '';
            const draft = { name: GLOBAL_DATA.CURRENT_STORE.name, config: values, };
            if (test) {
                const domain = await testShopifyConnection(draft);
                void message.success(`${values.client_id ? 'Client ID' : 'Access Token'} 连接成功 · ${domain}（未保存）`);
                return;
            }
            const saved = await update_current_config(draft);
            form.setFieldsValue(saved);
            useShop.setState(state => ({ revision: state.revision + 1, }));
            void message.success('配置已保存');
        }
        catch (error) {
            if (error && typeof error === 'object' && 'errorFields' in error) return;
            const fallback = test ? '测试连接失败' : '保存店铺配置失败';
            log_error.save_error(fallback);
            void message.error(typeof error === 'string' && /^(Shopify |Client ID |店铺域名|请同时|请先配置)/.test(error) ? error : fallback);
        }
        finally {
            void busy(false);
        }
    };

    return (
        <div className="p-20">
            <Form
                form={form}
                layout="vertical"
                disabled={loading || testing}
                initialValues={init_values}
                className="un-max-w-600px"
            >
                <Typography.Title level={5}>Shopify 配置</Typography.Title>
                <Typography.Paragraph type="secondary">
                    {clientId ? '优先使用 Client ID，令牌自动续期。授权失败时不会切换到旧应用。' : '当前使用固定 Access Token。填写新应用的两项凭证后将优先使用 Client ID。'}
                </Typography.Paragraph>
                <Form.Item label="Client ID" name="client_id" dependencies={['client_secret',]}
                    rules={[{ required: Boolean(secret), pattern: /^\S+$/, message: '请填写 Client ID，或清空 Client Secret', },]}>
                    <Input allowClear placeholder="新应用的 Client ID"
                        addonAfter={<Typography.Link href={appsUrl} onClick={event => {
                            event.preventDefault();
                            void openDashboard(appsUrl);
                        }}>应用列表 ↗</Typography.Link>} />
                </Form.Item>
                <Form.Item label="Client Secret" name="client_secret" dependencies={['client_id',]}
                    extra="两项留空可切回固定 Token。保存后密钥仅显示掩码。"
                    rules={[{ required: Boolean(clientId), pattern: /^\S+$/, message: '请填写 Client Secret，或清空 Client ID', },]}>
                    <Input.Password allowClear autoComplete="new-password" placeholder="新应用的 Client Secret" />
                </Form.Item>
                <Form.Item
                    label="Access Token"
                    name="access_token"
                    dependencies={['client_id',]}
                    rules={[{ required: !clientId, pattern: /^\S+$/, message: '请填写固定 Token 或新应用凭证', },]}
                >
                    <Input.Password
                        placeholder="Shopify Admin API Access Token"
                        addonAfter={<Typography.Link href={dashboardUrl} title={dashboardUrl} onClick={event => {
                            event.preventDefault();
                            void openDashboard(dashboardUrl);
                        }}>开发者后台 ↗</Typography.Link>}
                    />
                </Form.Item>
                <Form.Item
                    label="API Version"
                    name="api_version"
                    rules={[{ required: true, pattern: /^20\d{2}-(01|04|07|10)$/, message: '请输入季度版本，如 2026-10', },]}
                >
                    <Input placeholder="如 2026-10" />
                </Form.Item>
                <Form.Item
                    label="Store Domain"
                    name="store_domain"
                    rules={[{ required: true, pattern: /^(https:\/\/)?[a-z0-9-]+\.myshopify\.com\/?$/i, message: '请填写店铺的 xxx.myshopify.com 域名', },]}
                >
                    <Input placeholder="如 mystore.myshopify.com" />
                </Form.Item>
                <Form.Item
                    label="Shopify Store URL"
                    name="shopify_store_url"
                >
                    <Input placeholder="Shopify 后台完整 URL" />
                </Form.Item>
                <Form.Item
                    label="Shopify Domain"
                    name="shopify_domain"
                >
                    <Input placeholder="Shopify 域名" />
                </Form.Item>

                <Typography.Title level={5}>Amazon 配置</Typography.Title>
                <Form.List name="amazon_domains">
                    {(fields, { add, remove, }) =>
                        <>
                            {fields.map((field, index) =>
                                <Space key={field.key} align="baseline" className="un-mb-8px!">
                                    <Form.Item
                                        {...field}
                                        name={[field.name, 'site',]}
                                        rules={[{ required: true, message: '请输入站点代码', },]}
                                        className="un-mb-0!"
                                    >
                                        <Input placeholder="站点代码，如 us" className="un-w-100px" />
                                    </Form.Item>
                                    <Form.Item
                                        {...field}
                                        name={[field.name, 'domain',]}
                                        rules={[{ required: true, message: '请输入域名', },]}
                                        className="un-mb-0!"
                                    >
                                        <Input placeholder="如 https://www.amazon.com" className="un-w-300px" />
                                    </Form.Item>
                                    {index > 0 && <span className="color-red pointer un-text-16px" onClick={() => remove(field.name)}>✕</span>}
                                </Space>
                            )}
                            <Form.Item>
                                <Button type="dashed" onClick={() => add()} block>
                                    + 添加 Amazon 站点
                                </Button>
                            </Form.Item>
                        </>
                    }
                </Form.List>
                <Form.Item
                    label="Amazon Collection URLs"
                    name="amazon_collection_urls"
                    tooltip="品牌集合页面的路径，支持多个"
                >
                    <Select
                        mode="tags"
                        placeholder="输入路径后回车添加，如 /stores/page/xxx"
                        tokenSeparators={[',',]}
                    />
                </Form.Item>

                <Form.Item className="un-m-0!">
                    <Space>
                        <Button loading={testing} disabled={loading} onClick={() => void submit(true)}>测试连接</Button>
                        <Button type="primary" loading={loading} disabled={testing} onClick={() => void submit(false)}>
                            保存配置
                        </Button>
                    </Space>
                </Form.Item>
            </Form>
        </div>
    );
};
