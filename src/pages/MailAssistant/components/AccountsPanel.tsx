import { useStateExtend } from '@/hooks';
import { confirm, log_error } from '@/utils';
import { Button, Card, Empty, Form, Input, InputNumber, Modal, Space, Switch, Table, Tag, Typography } from 'antd';
import { useRef } from 'react';
import type { MailAccount, MailAssistantConfig } from '@shared/mail/types';
import { DEFAULT_MAIL_URL } from '@shared/mail/constants';
import * as api from '../modules/api';

interface AccountsPanelProps {
    config: MailAssistantConfig;
    onSave: (config: MailAssistantConfig) => Promise<void>;
    onNotify: (message: string, error?: boolean) => void;
}

const empty_account = (): MailAccount => ({
    id: `account-${Date.now()}`,
    name: '',
    email: '',
    password: '',
    mail_url: DEFAULT_MAIL_URL,
    profile_dir: '',
    chrome_path: '',
    keywords: [],
    reply_prompt: '你是专业的客服助手，请根据邮件上下文与历史台账生成礼貌回复。',
    extract_prompt: '请主要从联系表单的 Comment 内容及后续邮件往来正文中提取客户信息并生成中文客户摘要；联系电话以 Comment 或邮件正文为准，排除表单头部电话。',
    remote_debugging: { enabled: false, port: 9222, },
});

export const AccountsPanel = ({ config, onSave, onNotify, }: AccountsPanelProps) => {
    const [, update,] = useStateExtend({});
    const { current: state, } = useRef({
        editing: null as MailAccount | null,
        editing_is_new: false,
        keywords_text: '',
        saving: false,
        busy_key: '',
        bind_modal: null as { account_name: string; code: string } | null,
    });

    const open_create = () => {
        state.editing = empty_account();
        state.editing_is_new = true;
        state.keywords_text = '';
        void update({});
    };

    const open_edit = (account: MailAccount) => {
        state.editing = {
            ...account,
            remote_debugging: { ...account.remote_debugging, },
        };
        state.editing_is_new = false;
        state.keywords_text = account.keywords.join(', ');
        void update({});
    };

    const patch_editing = (patch: Partial<MailAccount>) => {
        if (!state.editing) return;
        state.editing = { ...state.editing, ...patch, };
        void update({});
    };

    const save_editing = async () => {
        if (!state.editing) return;
        const trimmed_name = state.editing.name.trim();
        if (!trimmed_name) {
            onNotify('请填写账号名称', true);
            return;
        }
        const next_account: MailAccount = {
            ...state.editing,
            name: trimmed_name,
            email: state.editing.email.trim(),
            mail_url: state.editing.mail_url.trim() || DEFAULT_MAIL_URL,
            profile_dir: state.editing.profile_dir.trim(),
            chrome_path: state.editing.chrome_path.trim(),
            keywords: state.keywords_text.split(/[,，]/).map((item) => item.trim()).filter(Boolean),
        };
        const accounts = state.editing_is_new
            ? [...config.accounts, next_account,]
            : config.accounts.map((item) => item.id === next_account.id ? next_account : item);
        state.saving = true;
        void update({});
        try {
            await onSave({ ...config, accounts, });
            state.editing = null;
            onNotify(state.editing_is_new ? '账号已新增' : '账号配置已保存');
        }
        catch (error) {
            onNotify(String(error), true);
        }
        finally {
            state.saving = false;
            void update({});
        }
    };

    const remove_account = (account: MailAccount) => {
        void log_error.capture_error(async () => {
            await confirm('确认删除账号?', `将删除「${account.name}」及其浏览器配置，关联绑定令牌也会失效。`);
            const accounts = config.accounts.filter((item) => item.id !== account.id);
            await onSave({ ...config, accounts, });
            onNotify(`已删除账号「${account.name}」`);
        }, '删除邮件账号');
    };

    const run_busy = async <T, >(key: string, label: string, fn: () => Promise<T>, onSuccess: (result: T) => void) => {
        state.busy_key = key;
        void update({});
        try {
            const result = await api.run_logged(label, fn);
            onSuccess(result);
        }
        catch (error) {
            onNotify(String(error), true);
        }
        finally {
            state.busy_key = '';
            void update({});
        }
    };

    const generate_bind_code = (account: MailAccount) => {
        void run_busy(`bind:${account.id}`, '生成绑定码', () => api.bind_code(account.id), (code) => {
            state.bind_modal = { account_name: account.name, code, };
            void navigator.clipboard?.writeText(code).catch(() => undefined);
            onNotify('绑定码已生成并尝试复制到剪贴板');
        });
    };

    const columns = [
        {
            title: '账号',
            dataIndex: 'name',
            width: 180,
            render: (_: unknown, record: MailAccount) =>
                <div>
                    <div className="un-font-600">{record.name}</div>
                    {record.email && <Typography.Text type="secondary" className="un-text-12px">{record.email}</Typography.Text>}
                </div>
            ,
        },
        {
            title: '邮箱入口',
            dataIndex: 'mail_url',
            ellipsis: true,
            render: (value: string) => <Typography.Text type="secondary">{value}</Typography.Text>,
        },
        {
            title: '浏览器 Profile',
            dataIndex: 'profile_dir',
            width: 220,
            ellipsis: true,
            render: (value: string) => value ? <Typography.Text code>{value}</Typography.Text> : <Tag>默认隔离目录</Tag>,
        },
        {
            title: '远程调试',
            width: 110,
            render: (_: unknown, record: MailAccount) =>
                record.remote_debugging.enabled ? <Tag color="blue">:{record.remote_debugging.port}</Tag> : <Tag>关闭</Tag>,
        },
        {
            title: '操作',
            width: 270,
            fixed: 'right' as const,
            render: (_: unknown, record: MailAccount) =>
                <Space size="small">
                    <Button
                        type="primary"
                        size="small"
                        loading={state.busy_key === `launch:${record.id}`}
                        disabled={Boolean(state.busy_key) && state.busy_key !== `launch:${record.id}`}
                        onClick={() => void run_busy(`launch:${record.id}`, '启动浏览器', () => api.launch_browser(record.id), () => onNotify(`已启动「${record.name}」专属浏览器`))}
                    >
                        启动浏览器
                    </Button>
                    <Button size="small" onClick={() => open_edit(record)}>编辑</Button>
                    <Button
                        size="small"
                        loading={state.busy_key === `bind:${record.id}`}
                        onClick={() => generate_bind_code(record)}
                    >
                        绑定码
                    </Button>
                    <Button size="small" type="text" danger onClick={() => remove_account(record)}>删除</Button>
                </Space>
            ,
        },
    ];

    return (
        <Card
            title="邮箱账号与专属浏览器"
            extra={
                <Space>
                    <Button
                        loading={state.busy_key === 'cft'}
                        onClick={() => void run_busy('cft', '检查 CfT 资源', api.prepare_cft, () => onNotify('Chrome for Testing 资源就绪'))}
                    >
                        检查 CfT
                    </Button>
                    <Button type="primary" onClick={open_create}>新增账号</Button>
                </Space>
            }
        >
            <Typography.Paragraph type="secondary">
                每个账号使用独立的 Chrome for Testing 用户目录；点击「启动浏览器」后将自动加载邮件助手扩展并完成账号绑定。
            </Typography.Paragraph>
            {config.accounts.length === 0 ?
                <Empty description="尚未添加邮箱账号">
                    <Button type="primary" onClick={open_create}>立即新增账号</Button>
                </Empty>
                :
                <Table<MailAccount>
                    rowKey="id"
                    size="middle"
                    pagination={false}
                    dataSource={config.accounts}
                    columns={columns}
                    scroll={{ x: 880, }}
                />
            }

            <Modal
                open={Boolean(state.editing)}
                title={state.editing_is_new ? '新增邮箱账号' : '编辑邮箱账号'}
                okText="保存"
                cancelText="取消"
                confirmLoading={state.saving}
                onCancel={() => {
                    state.editing = null;
                    void update({});
                }}
                onOk={() => void save_editing()}
                width={560}
            >
                {state.editing &&
                    <Form layout="vertical" className="m-t-12">
                        <Form.Item label="账号名称" required>
                            <Input
                                placeholder="例如：Shopify 客服邮箱"
                                value={state.editing.name}
                                onChange={(e) => patch_editing({ name: e.target.value, })}
                            />
                        </Form.Item>
                        <Form.Item label="账号邮箱（用于自动登录与备注）">
                            <Input
                                placeholder="support@example.com"
                                value={state.editing.email}
                                onChange={(e) => patch_editing({ email: e.target.value, })}
                            />
                        </Form.Item>
                        <Form.Item label="登录密码（选填，启动浏览器后自动登录阿里邮箱）">
                            <Input.Password
                                placeholder="留空或保持掩码表示不修改"
                                value={state.editing.password ?? ''}
                                onChange={(e) => patch_editing({ password: e.target.value, })}
                            />
                        </Form.Item>
                        <Form.Item label="邮箱入口 URL">
                            <Input
                                value={state.editing.mail_url}
                                onChange={(e) => patch_editing({ mail_url: e.target.value, })}
                            />
                        </Form.Item>
                        <Form.Item label="浏览器用户目录（留空则自动隔离创建）">
                            <Space.Compact className="un-w-100%">
                                <Input
                                    placeholder="留空自动分配到应用数据目录"
                                    value={state.editing.profile_dir}
                                    onChange={(e) => patch_editing({ profile_dir: e.target.value, })}
                                />
                                <Button onClick={() => void api.pick_folder().then((path) => path && patch_editing({ profile_dir: path, }))}>选择目录</Button>
                            </Space.Compact>
                        </Form.Item>
                        <Form.Item label="Chrome for Testing 路径（账号级覆盖，选填）">
                            <Input
                                placeholder="留空则使用全局/内置 CfT"
                                value={state.editing.chrome_path}
                                onChange={(e) => patch_editing({ chrome_path: e.target.value, })}
                            />
                        </Form.Item>
                        <Form.Item label="联系表单关键词（逗号分隔，选填）">
                            <Input
                                placeholder="contact form, 新客户留言"
                                value={state.keywords_text}
                                onChange={(e) => {
                                    state.keywords_text = e.target.value;
                                    void update({});
                                }}
                            />
                        </Form.Item>
                        <Form.Item label="远程调试端口（仅排查扩展问题时开启）" className="!m-b-0">
                            <Space>
                                <Switch
                                    checked={state.editing.remote_debugging.enabled}
                                    onChange={(enabled) => patch_editing({ remote_debugging: { ...state.editing!.remote_debugging, enabled, }, })}
                                />
                                <InputNumber
                                    min={1024}
                                    max={65535}
                                    disabled={!state.editing.remote_debugging.enabled}
                                    value={state.editing.remote_debugging.port}
                                    onChange={(port) => patch_editing({ remote_debugging: { ...state.editing!.remote_debugging, port: port ?? 9222, }, })}
                                />
                            </Space>
                        </Form.Item>
                    </Form>
                }
            </Modal>

            <Modal
                open={Boolean(state.bind_modal)}
                title={`手动绑定码 · ${state.bind_modal?.account_name ?? ''}`}
                footer={[
                    <Button
                        key="copy"
                        type="primary"
                        onClick={() => {
                            if (!state.bind_modal) return;
                            void navigator.clipboard?.writeText(state.bind_modal.code).then(() => onNotify('绑定码已复制'));
                        }}
                    >
                        复制绑定码
                    </Button>,
                    <Button
                        key="close"
                        onClick={() => {
                            state.bind_modal = null;
                            void update({});
                        }}
                    >
                        关闭
                    </Button>,
                ]}
                onCancel={() => {
                    state.bind_modal = null;
                    void update({});
                }}
            >
                {state.bind_modal &&
                    <div>
                        <Typography.Paragraph type="secondary">
                            该一次性绑定码 60 秒内有效；在 Chrome 扩展侧边栏「未绑定」输入框中粘贴即可完成绑定。
                        </Typography.Paragraph>
                        <Input readOnly value={state.bind_modal.code} />
                    </div>
                }
            </Modal>
        </Card>
    );
};
