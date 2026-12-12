import { useStateExtend } from '@/hooks';
import { log_error } from '@/utils';
import { Alert, Badge, Button, Space, Tabs, Tag, Typography, message } from 'antd';
import { useCallback, useEffect, useRef } from 'react';
import type {
    BridgeStatus,
    CustomerMailRecord,
    CustomerMailReplyQueueItem,
    MailAssistantConfig,
    QueueImportResult,
    TencentDocSyncRecord
} from '@shared/mail/types';
import { AccountsPanel } from './components/AccountsPanel';
import { AiConfigPanel } from './components/AiConfigPanel';
import { PromptCenterPanel } from './components/PromptCenterPanel';
import { RecordsPanel } from './components/RecordsPanel';
import { ReplyQueuePanel } from './components/ReplyQueuePanel';
import { TencentDocsPanel } from './components/TencentDocsPanel';
import * as api from './modules/api';
import { useMailEvents } from './modules/useMailEvents';

const default_config: MailAssistantConfig = {
    ai: { base_url: '', api_key: '', model: '', timeout_ms: 60000, temperature: 0.3, json_mode: true, },
    bridge: { port: 17800, },
    tencent_docs: { client_id: '', client_secret: '', access_token: '', open_id: '', folder_id: '/', },
    cft_path: '',
    system_senders: [],
    selectors: {},
    accounts: [],
    prompt_history: [],
};

const MailAssistant = () => {
    const [, update,] = useStateExtend({});
    const [msgApi, contextHolder,] = message.useMessage();
    const { current: state, } = useRef({
        config: default_config,
        bridge: null as BridgeStatus | null,
        records: [] as CustomerMailRecord[],
        queue: [] as CustomerMailReplyQueueItem[],
        tencent_syncs: [] as TencentDocSyncRecord[],
        active_tab: 'accounts',
        loaded: false,
        loading: false,
        restarting: false,
        records_loaded: false,
        records_loading: false,
        queue_loaded: false,
        queue_loading: false,
        tencent_loaded: false,
        tencent_loading: false,
        search: {
            email: '',
            order_no: '',
            phone: '',
            start_at: null as number | null,
            end_at: null as number | null,
        },
    });

    const notify = useCallback((content: string, error = false) => {
        if (error) {
            void msgApi.error(content);
        }
        else {
            void msgApi.success(content);
        }
    }, [msgApi,]);

    const refresh_config = useCallback(async () => {
        state.loading = true;
        const result = await log_error.capture_error(api.get_config, '读取邮件配置');
        if (result && typeof result === 'object' && 'ai' in result) {
            state.config = result;
        }
        const bridge = await log_error.capture_error(api.get_bridge_status, '读取 Bridge 状态');
        state.bridge = bridge && typeof bridge === 'object' && 'running' in bridge ? bridge : null;
        state.loaded = true;
        state.loading = false;
        void update({});
    }, [state, update,]);

    const refresh_records = useCallback(async () => {
        if (state.records_loading) return;
        state.records_loading = true;
        const { email, order_no, phone, start_at, end_at, } = state.search;
        const result = await log_error.capture_error(
            () => api.query_records({ email, order_no, phone, start_at, end_at, }),
            '读取客户台账'
        );
        state.records = Array.isArray(result) ? result : [];
        state.records_loaded = true;
        state.records_loading = false;
        void update({});
    }, [state, update,]);

    const refresh_queue = useCallback(async () => {
        if (state.queue_loading) return;
        state.queue_loading = true;
        const result = await log_error.capture_error(() => api.query_queue('all'), '读取待发队列');
        state.queue = Array.isArray(result) ? result : [];
        state.queue_loaded = true;
        state.queue_loading = false;
        void update({});
    }, [state, update,]);

    const refresh_tencent_syncs = useCallback(async () => {
        if (state.tencent_loading) return;
        state.tencent_loading = true;
        const result = await log_error.capture_error(() => api.list_tencent_doc_syncs(), '读取腾讯文档同步记录');
        state.tencent_syncs = Array.isArray(result) ? result : [];
        state.tencent_loaded = true;
        state.tencent_loading = false;
        void update({});
    }, [state, update,]);

    const notify_import_result = useCallback(async (sourceLabel: string, result: QueueImportResult) => {
        await refresh_queue();
        state.active_tab = 'queue';
        void update({});
        const parts = [
            `新增 ${result.imported} 条`,
            result.updated > 0 ? `更新 ${result.updated} 条` : '',
            result.skipped_empty_action > 0 ? `跳过空操作 ${result.skipped_empty_action} 条` : '',
            result.unmatched.length > 0 ? `未匹配 ${result.unmatched.length} 条` : '',
        ].filter(Boolean);
        notify(`${sourceLabel}完成：${parts.join('，')}`, result.imported === 0 && result.updated === 0);
    }, [notify, refresh_queue, state, update,]);

    const handle_import_excel = useCallback(async () => {
        try {
            const result = await api.run_logged('导入 Excel 批量处理', () => api.import_queue_xlsx());
            if (!result) return;
            await notify_import_result('Excel 导入', result);
        }
        catch (error) {
            notify(String(error), true);
        }
    }, [notify, notify_import_result,]);

    const open_tencent_tab = useCallback(() => {
        state.active_tab = 'tencent';
        void update({});
    }, [state, update,]);

    useMailEvents(
        useCallback(() => {
            void refresh_config();
        }, [refresh_config,]),
        useCallback(() => {
            void refresh_records();
        }, [refresh_records,]),
        useCallback(() => {
            void refresh_queue();
        }, [refresh_queue,]),
        useCallback(() => {
            void refresh_tencent_syncs();
        }, [refresh_tencent_syncs,])
    );

    useEffect(() => {
        if (!state.loaded && !state.loading) {
            void refresh_config();
        }
    }, [refresh_config, state,]);

    useEffect(() => {
        if (state.loaded && !state.records_loaded && !state.records_loading) {
            void refresh_records();
        }
    }, [refresh_records, state, state.loaded, state.records_loaded,]);

    useEffect(() => {
        if (state.loaded && !state.queue_loaded && !state.queue_loading) {
            void refresh_queue();
        }
    }, [refresh_queue, state, state.loaded, state.queue_loaded,]);

    useEffect(() => {
        if (state.loaded && !state.tencent_loaded && !state.tencent_loading) {
            void refresh_tencent_syncs();
        }
    }, [refresh_tencent_syncs, state, state.loaded, state.tencent_loaded,]);

    const save = async (config: MailAssistantConfig) => {
        await api.run_logged('保存邮件配置', async () => {
            const result = await api.save_config(config);
            state.config = result;
            void update({});
        });
    };

    const restart_bridge = async () => {
        state.restarting = true;
        void update({});
        try {
            await api.run_logged('重启本地 Bridge', async () => {
                await api.restart_bridge();
                await refresh_config();
                notify('本地 Bridge 已重启');
            });
        }
        catch (error) {
            notify(String(error), true);
        }
        finally {
            state.restarting = false;
            void update({});
        }
    };

    return (
        <div className="p-16 un-bg-gray-50 un-min-h-100vh">
            {contextHolder}
            <div className="un-max-w-1160px un-mx-auto">
                <div className="un-flex un-items-center un-justify-between un-flex-wrap un-gap-12px m-b-12 p-x-16 p-y-12 un-bg-white un-rounded-10px un-border un-border-solid un-border-gray-200">
                    <Space size="middle" wrap>
                        <Typography.Title level={4} className="!m-0">邮件 AI 助手</Typography.Title>
                        {state.bridge?.running ?
                            <Tag color="success">
                                <Badge status="processing" color="green" /> Bridge 运行中 · 127.0.0.1:{state.bridge.port}
                            </Tag>
                            :
                            <Tag color="error">Bridge 未启动</Tag>
                        }
                    </Space>
                    <Space>
                        <Button size="small" loading={state.restarting} onClick={() => void restart_bridge()}>重启 Bridge</Button>
                        <Button size="small" loading={state.loading} onClick={() => void refresh_config()}>刷新状态</Button>
                    </Space>
                </div>
                {state.bridge?.error &&
                    <Alert
                        className="m-b-12"
                        type="error"
                        showIcon
                        message="本地 Bridge 启动异常"
                        description={state.bridge.error}
                        action={<Button size="small" danger loading={state.restarting} onClick={() => void restart_bridge()}>重试启动</Button>}
                    />
                }
                <Tabs
                    activeKey={state.active_tab}
                    onChange={(key) => {
                        state.active_tab = key;
                        void update({});
                    }}
                    items={[
                        {
                            key: 'accounts',
                            label: `账号与浏览器 (${state.config.accounts.length})`,
                            children: <AccountsPanel config={state.config} onSave={save} onNotify={notify} />,
                        },
                        {
                            key: 'ai',
                            label: 'AI 与高级配置',
                            children: <AiConfigPanel config={state.config} onSave={save} onNotify={notify} />,
                        },
                        {
                            key: 'prompts',
                            label: '提示词中心',
                            children: <PromptCenterPanel config={state.config} onRefresh={refresh_config} onNotify={notify} />,
                        },
                        {
                            key: 'records',
                            label: `客户台账 (${state.records.length})`,
                            children: <RecordsPanel
                                records={state.records}
                                search={state.search}
                                onSearchChange={(patch) => {
                                    Object.assign(state.search, patch);
                                    void update({});
                                }}
                                onRefresh={refresh_records}
                                onImportExcel={handle_import_excel}
                                onOpenTencentDocs={open_tencent_tab}
                                onNotify={notify}
                            />,
                        },
                        {
                            key: 'queue',
                            label: `待发队列 (${state.queue.filter((item) => item.status !== 'sent').length})`,
                            children: <ReplyQueuePanel
                                items={state.queue}
                                loading={state.queue_loading}
                                onRefresh={refresh_queue}
                                onImportExcel={handle_import_excel}
                                onOpenTencentDocs={open_tencent_tab}
                                onNotify={notify}
                            />,
                        },
                        {
                            key: 'tencent',
                            label: `腾讯文档同步 (${state.tencent_syncs.length})`,
                            children: <TencentDocsPanel
                                active={state.active_tab === 'tencent'}
                                records={state.records}
                                config={state.config}
                                syncs={state.tencent_syncs}
                                loading={state.tencent_loading}
                                onSaveConfig={save}
                                onRefreshSyncs={refresh_tencent_syncs}
                                onImportedQueue={(result, dateKey) => notify_import_result(`腾讯文档 (${dateKey}) 导入`, result)}
                                onNotify={notify}
                            />,
                        },
                    ]}
                />
            </div>
        </div>
    );
};

export default MailAssistant;
