import { useStateExtend } from '@/hooks';
import { open } from '@tauri-apps/plugin-shell';
import { Alert, Button, Card, DatePicker, Form, Input, Modal, Popconfirm, Space, Table, Tag, Typography } from 'antd';
import dayjs from 'dayjs';
import { useEffect, useRef } from 'react';
import type { MailAssistantConfig, QueueImportResult, TencentDocSyncRecord, TencentDocsConfig } from '@shared/mail/types';
import * as api from '@/pages/MailAssistant/modules/api';

const kinds: Record<string, [string, string]> = {
    folder: ['文件夹', 'gold',],
    sheet: ['表格', 'green',],
    doc: ['文档', 'blue',],
    slide: ['幻灯片', 'orange',],
    form: ['收集表', 'purple',],
};
const root = { id: '/', title: '根目录', };

interface TencentDocsPanelProps {
    active: boolean;
    records: readonly unknown[];
    config: MailAssistantConfig;
    syncs: TencentDocSyncRecord[];
    loading: boolean;
    onSaveConfig: (config: MailAssistantConfig) => Promise<void>;
    onRefreshSyncs: () => Promise<void>;
    onImportedQueue: (result: QueueImportResult, dateKey: string) => Promise<void>;
    onNotify: (message: string, error?: boolean) => void;
}

const default_tencent_docs: TencentDocsConfig = {
    client_id: '',
    client_secret: '',
    access_token: '',
    open_id: '',
    folder_id: '/',
};

export const TencentDocsPanel = ({
    active,
    records,
    config,
    syncs,
    loading,
    onSaveConfig,
    onRefreshSyncs,
    onImportedQueue,
    onNotify,
}: TencentDocsPanelProps) => {
    const [, update,] = useStateExtend({});
    const { current: state, } = useRef({
        draft: { ...default_tencent_docs, ...config.tencent_docs, },
        dirty: false,
        saving: false,
        testing: false,
        exporting: false,
        importing_date: '' as string,
        selected_date: dayjs(),
        counts: null as Map<string, number> | null,
        count_error: false,
        refresh: 0,
        browsing: false,
        path: [root,],
        folders: [] as api.TencentDriveEntry[],
        fetching: false,
        folder_error: '',
        request: 0,
    });

    useEffect(() => {
        if (!state.dirty) {
            state.draft = { ...default_tencent_docs, ...config.tencent_docs, };
            void update({});
        }
    }, [config.tencent_docs, state, update,]);

    const patch_draft = (patch: Partial<TencentDocsConfig>) => {
        state.draft = { ...state.draft, ...patch, };
        state.dirty = true;
        void update({});
    };

    const build_next_config = (): MailAssistantConfig => ({
        ...config,
        tencent_docs: {
            ...state.draft,
            folder_id: state.draft.folder_id.trim() || '/',
        },
    });

    const save = async () => {
        state.saving = true;
        void update({});
        try {
            await onSaveConfig(build_next_config());
            state.dirty = false;
            onNotify('腾讯文档配置已保存');
        }
        catch (error) {
            onNotify(String(error), true);
        }
        finally {
            state.saving = false;
            void update({});
        }
    };

    const test = async () => {
        state.testing = true;
        void update({});
        try {
            await api.run_logged('腾讯文档连通性测试', async () => {
                if (state.dirty) {
                    await onSaveConfig(build_next_config());
                    state.dirty = false;
                }
                const result = await api.test_tencent_docs();
                onNotify(`连通性正常，目录 ${result.folder_id} 当前有 ${result.item_count} 项文件`);
            });
        }
        catch (error) {
            onNotify(String(error), true);
        }
        finally {
            state.testing = false;
            void update({});
        }
    };

    const browse = async (path: typeof root[]) => {
        const request = ++state.request;
        state.path = path;
        state.browsing = true;
        state.fetching = true;
        state.folder_error = '';
        state.folders = [];
        void update({});
        try {
            const folders = await api.run_logged('读取腾讯文档目录', () => api.list_tencent_folders(path[path.length - 1].id));
            if (request === state.request) state.folders = folders;
        }
        catch (error) {
            if (request === state.request) state.folder_error = String(error);
        }
        finally {
            if (request === state.request) {
                state.fetching = false;
                void update({});
            }
        }
    };

    const open_entry = async (entry: api.TencentDriveEntry) => {
        if (entry.kind === 'folder') {
            await browse([...state.path, entry,]);
        }
        else if (entry.url) {
            try {
                await open(entry.url);
            }
            catch {
                onNotify('无法打开文档，请检查系统默认浏览器', true);
            }
        }
    };

    const credentials_changed = ['client_id', 'access_token', 'open_id',].some((key) =>
        state.draft[key as keyof TencentDocsConfig] !== config.tencent_docs[key as keyof TencentDocsConfig]);
    useEffect(() => {
        if (!active) return;
        let cancelled = false;
        state.counts = null;
        state.count_error = false;
        void update({});
        void api.run_logged('统计每日台账', () => api.query_records({ email: '', order_no: '', phone: '', }))
            .then((rows) => {
                if (cancelled) return;
                const counts = new Map<string, number>();
                for (const row of rows) {
                    const key = dayjs(row.updated_at).format('YYYY-MM-DD');
                    counts.set(key, (counts.get(key) ?? 0) + 1);
                }
                state.counts = counts;
                void update({});
            })
            .catch(() => {
                if (cancelled) return;
                state.count_error = true;
                void update({});
            });
        return () => {
            cancelled = true;
        };
    }, [active, records, state, state.refresh, update,]);

    const selected_date_key = state.selected_date.format('YYYY-MM-DD');
    const count = state.counts?.get(selected_date_key) ?? 0;
    const recent = Array.from(state.counts?.keys() ?? []).sort().reverse().slice(0, 5);
    const existing_for_date = syncs.find((item) => item.date_key === selected_date_key);

    const handle_export_day = async () => {
        if (state.exporting) return;
        state.exporting = true;
        void update({});
        try {
            const record = await api.run_logged('按天导出到腾讯文档', async () => {
                if (state.dirty) {
                    await onSaveConfig(build_next_config());
                    state.dirty = false;
                }
                return api.export_tencent_doc_day(selected_date_key, existing_for_date?.file_id);
            });
            await onRefreshSyncs();
            onNotify(`已导出 ${record.date_key} 共 ${record.record_count} 条记录到腾讯文档`);
        }
        catch (error) {
            onNotify(String(error), true);
        }
        finally {
            state.exporting = false;
            void update({});
        }
    };

    const handle_import_day = async (date_key: string) => {
        if (state.importing_date) return;
        state.importing_date = date_key;
        void update({});
        try {
            const result = await api.run_logged('从腾讯文档导入建议操作', async () => {
                if (state.dirty) {
                    await onSaveConfig(build_next_config());
                    state.dirty = false;
                }
                return api.import_tencent_doc_day(date_key);
            });
            await onRefreshSyncs();
            await onImportedQueue(result, date_key);
        }
        catch (error) {
            onNotify(String(error), true);
        }
        finally {
            state.importing_date = '';
            void update({});
        }
    };

    const handle_delete_sync = async (date_key: string) => {
        try {
            await api.run_logged('清除本地同步记录', () => api.delete_tencent_doc_sync(date_key));
            await onRefreshSyncs();
            onNotify(`已清除 ${date_key} 的本地同步记录，可重新导出`);
        }
        catch (error) {
            onNotify(String(error), true);
        }
    };

    const columns = [
        { title: '日期', dataIndex: 'date_key', width: 120, },
        {
            title: '文档名称',
            dataIndex: 'file_name',
            render: (value: string, record: TencentDocSyncRecord) =>
                <Space direction="vertical" size={0}>
                    <span>{value}</span>
                    <Typography.Text type="secondary" className="un-text-12px">{record.file_id}</Typography.Text>
                </Space>
            ,
        },
        { title: '记录数', dataIndex: 'record_count', width: 90, },
        {
            title: '导出时间',
            dataIndex: 'exported_at',
            width: 170,
            render: (value: number) => dayjs(value).format('YYYY-MM-DD HH:mm:ss'),
        },
        {
            title: '最近回导',
            dataIndex: 'last_imported_at',
            width: 170,
            render: (value: number | null) => value ? dayjs(value).format('YYYY-MM-DD HH:mm:ss') : <Tag>未回导</Tag>,
        },
        {
            title: '操作',
            width: 260,
            fixed: 'right' as const,
            render: (_: unknown, record: TencentDocSyncRecord) =>
                <Space>
                    {record.doc_url &&
                        <Button type="link" size="small" onClick={() => void open(record.doc_url)}>
                            打开文档
                        </Button>
                    }
                    <Button
                        type="link"
                        size="small"
                        loading={state.importing_date === record.date_key}
                        onClick={() => void handle_import_day(record.date_key)}
                    >
                        导入建议操作
                    </Button>
                    <Popconfirm
                        title="仅移除本地记录，不删除腾讯文档，确认清除?"
                        onConfirm={() => void handle_delete_sync(record.date_key)}
                    >
                        <Button type="link" size="small" danger>清除记录</Button>
                    </Popconfirm>
                </Space>
            ,
        },
    ];

    return (
        <Space direction="vertical" size="middle" className="un-w-full">
            <Card
                title={
                    <Space>
                        <span>腾讯文档开放平台配置</span>
                        {state.dirty && <Tag color="warning">有未保存更改</Tag>}
                    </Space>
                }
                extra={
                    <Space>
                        <Button loading={state.testing} onClick={() => void test()}>测试连通性</Button>
                        <Button type="primary" loading={state.saving} onClick={() => void save()}>保存配置</Button>
                    </Space>
                }
            >
                <Typography.Paragraph type="secondary">
                    凭证仅保存在本地应用配置中，返回界面时自动掩码，不会提交到代码仓库。
                </Typography.Paragraph>
                <Form layout="vertical">
                    <div className="un-grid un-grid-cols-2 un-gap-12px">
                        <Form.Item label="Client-Id" required>
                            <Input
                                placeholder="腾讯文档开放平台 Client-Id"
                                value={state.draft.client_id}
                                onChange={(e) => patch_draft({ client_id: e.target.value, })}
                            />
                        </Form.Item>
                        <Form.Item label="Open-Id" required>
                            <Input
                                placeholder="当前授权用户的 Open-Id"
                                value={state.draft.open_id}
                                onChange={(e) => patch_draft({ open_id: e.target.value, })}
                            />
                        </Form.Item>
                        <Form.Item label="Access-Token" required>
                            <Input.Password
                                placeholder="留空或保持掩码则沿用已保存令牌"
                                value={state.draft.access_token}
                                onChange={(e) => patch_draft({ access_token: e.target.value, })}
                            />
                        </Form.Item>
                        <Form.Item label="目标文件夹" extra={credentials_changed ? '请先保存新凭证，再浏览目录' : undefined}>
                            <Space.Compact block>
                                <Input
                                    placeholder="根目录 / 或文件夹 ID"
                                    value={state.draft.folder_id}
                                    onChange={(e) => patch_draft({ folder_id: e.target.value, })}
                                />
                                <Button disabled={credentials_changed || state.saving} onClick={() => void browse([root,])}>浏览文档与目录</Button>
                            </Space.Compact>
                        </Form.Item>
                    </div>
                </Form>
                <Modal
                    title="腾讯文档 · 我的文件"
                    width={780}
                    open={state.browsing}
                    okText="选择当前目录"
                    cancelText="取消"
                    okButtonProps={{ disabled: state.fetching || Boolean(state.folder_error), }}
                    onCancel={() => {
                        state.browsing = false;
                        void update({});
                    }}
                    onOk={() => {
                        state.browsing = false;
                        patch_draft({ folder_id: state.path[state.path.length - 1].id, });
                    }}
                >
                    <Space wrap split="/">
                        {state.path.map((folder, index) =>
                            <Button key={folder.id} type="link" size="small" onClick={() => void browse(state.path.slice(0, index + 1))}>
                                {folder.title}
                            </Button>
                        )}
                    </Space>
                    <Button size="small" loading={state.fetching} onClick={() => void browse(state.path)}>刷新</Button>
                    {state.folder_error ?
                        <Alert type="error" message={state.folder_error} /> :
                        <Table<api.TencentDriveEntry>
                            className="un-mt-12px"
                            loading={state.fetching}
                            rowKey="id"
                            dataSource={state.folders}
                            size="small"
                            pagination={false}
                            scroll={{ y: 340, }}
                            locale={{ emptyText: '当前目录为空', }}
                            footer={() => `共 ${state.folders.length} 项 · 点击名称打开文件或进入目录，仅文件夹可作为导出位置`}
                            columns={[
                                {
                                    title: '名称',
                                    ellipsis: true,
                                    render: (_, entry) =>
                                        <Typography.Link disabled={!entry.url && entry.kind !== 'folder'} onClick={() => void open_entry(entry)}>
                                            {entry.title}
                                        </Typography.Link>
                                    ,
                                },
                                {
                                    title: '类型', width: 90,
                                    render: (_, entry) =>
                                        <Tag color={kinds[entry.kind]?.[1]}>{kinds[entry.kind]?.[0] ?? entry.kind}</Tag>
                                    ,
                                },
                                { title: '所有者', dataIndex: 'owner', width: 110, ellipsis: true, },
                                {
                                    title: '最近修改', width: 156,
                                    render: (_, entry) => entry.modified ? dayjs.unix(entry.modified).format('YYYY-MM-DD HH:mm') : '—',
                                },
                                {
                                    title: '操作', width: 80,
                                    render: (_, entry) => entry.kind === 'folder' ?
                                        <Button size="small" onClick={() => {
                                            state.browsing = false;
                                            patch_draft({ folder_id: entry.id, });
                                        }}>选择</Button> :
                                        <Button size="small" type="link" disabled={!entry.url} onClick={() => void open_entry(entry)}>打开</Button>,
                                },
                            ]}
                        />
                    }
                </Modal>
            </Card>

            <Card
                title="按天导出与回导记录"
                extra={
                    <Space wrap>
                        <DatePicker
                            allowClear={false}
                            value={state.selected_date}
                            onChange={(value) => {
                                if (value) {
                                    state.selected_date = value;
                                    void update({});
                                }
                            }}
                        />
                        <Button
                            type="primary"
                            loading={state.exporting}
                            disabled={loading || !count || Boolean(state.importing_date)}
                            onClick={() => {
                                if (!existing_for_date) {
                                    void handle_export_day();
                                    return;
                                }
                                Modal.confirm({
                                    title: `确认覆盖 ${selected_date_key} 的同步记录？`,
                                    content: `将用最新的 ${count} 条台账生成新表并切换链接。当前目录下的同名旧表将移至「历史版本」，已填写的建议不会复制到新表。`,
                                    okText: '确认覆盖',
                                    okButtonProps: { danger: true, },
                                    cancelText: '取消',
                                    onOk: handle_export_day,
                                });
                            }}
                        >
                            {existing_for_date ? `重新导出 ${selected_date_key}` : `导出 ${selected_date_key} 到腾讯文档`}
                        </Button>
                        <Button onClick={() => {
                            state.refresh++;
                            void update({});
                            void onRefreshSyncs();
                        }}>刷新</Button>
                    </Space>
                }
            >
                <Typography.Paragraph type="secondary">
                    按台账最后更新时间统计，每天保留一条同步记录。重新导出需确认覆盖，回导时读取最新文档。
                </Typography.Paragraph>
                <Space wrap className="m-b-12">
                    <Tag color={count ? 'blue' : 'default'}>
                        {state.count_error ? '统计失败，请刷新' : state.counts ? `${selected_date_key} 更新 ${count} 条` : '统计中…'}
                    </Tag>
                    {recent.length > 0 && <Typography.Text type="secondary">最近有更新的日期</Typography.Text>}
                    {recent.map((key) =>
                        <Button key={key} size="small" disabled={state.exporting} onClick={() => {
                            state.selected_date = dayjs(key);
                            void update({});
                        }}>{key}（{state.counts?.get(key)} 条）</Button>
                    )}
                </Space>
                <Table<TencentDocSyncRecord>
                    rowKey="id"
                    size="small"
                    loading={loading}
                    dataSource={syncs}
                    columns={columns}
                    scroll={{ x: 900, }}
                    pagination={{ pageSize: 15, }}
                />
            </Card>
        </Space>
    );
};
