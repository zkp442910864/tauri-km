import { useStateExtend } from '@/hooks';
import { open } from '@tauri-apps/plugin-shell';
import { Alert, Button, Card, Form, Input, Modal, Space, Table, Tag, Typography } from 'antd';
import dayjs from 'dayjs';
import { useEffect, useRef } from 'react';
import type { MailAssistantConfig, TencentDocsConfig } from '@shared/mail/types';
import * as api from '@/pages/MailAssistant/modules/api';

const kinds: Record<string, [string, string]> = {
    folder: ['文件夹', 'gold',],
    sheet: ['表格', 'green',],
    doc: ['文档', 'blue',],
    slide: ['幻灯片', 'orange',],
    form: ['收集表', 'purple',],
};
const root = { id: '/', title: '根目录', };

interface TencentSettingsProps {
    config: MailAssistantConfig;
    onSave: (config: MailAssistantConfig) => Promise<void>;
    onNotify: (message: string, error?: boolean) => void;
}

const default_tencent_docs: TencentDocsConfig = {
    client_id: '',
    client_secret: '',
    access_token: '',
    open_id: '',
    folder_id: '/',
};

export const TencentSettings = ({ config, onSave, onNotify, }: TencentSettingsProps) => {
    const [, update,] = useStateExtend({});
    const { current: state, } = useRef({
        draft: { ...default_tencent_docs, ...config.tencent_docs, },
        dirty: false,
        saving: false,
        testing: false,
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
            await onSave(build_next_config());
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
                    await onSave(build_next_config());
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

    return (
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
    );
};
