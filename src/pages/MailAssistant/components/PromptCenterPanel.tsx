import { useStateExtend } from '@/hooks';
import { log_error } from '@/utils';
import { Button, Card, Col, Empty, Input, List, Popconfirm, Row, Select, Space, Tag, Typography } from 'antd';
import { useCallback, useEffect, useRef } from 'react';
import type { MailAssistantConfig, MailPromptHistoryItem, MailPromptKind } from '@shared/mail/types';
import * as api from '../modules/api';

interface PromptCenterPanelProps {
    config: MailAssistantConfig;
    onRefresh: () => Promise<void>;
    onNotify: (message: string, error?: boolean) => void;
}

export const PromptCenterPanel = ({ config, onRefresh, onNotify, }: PromptCenterPanelProps) => {
    const [, update,] = useStateExtend({});
    const { current: state, } = useRef({
        account_id: config.accounts[0]?.id ?? '',
        kind: 'reply' as MailPromptKind,
        history: [] as MailPromptHistoryItem[],
        diff_id: '',
        draft: '',
        dirty: false,
        saving: false,
    });

    const account = config.accounts.find((item) => item.id === state.account_id) ?? config.accounts[0];
    const content = account ? state.kind === 'reply' ? account.reply_prompt : account.extract_prompt : '';

    const load_history = useCallback(async () => {
        if (!state.account_id) return;
        const result = await log_error.capture_error(() => api.prompt_history(state.account_id, state.kind), '读取提示词历史');
        state.history = Array.isArray(result) ? result : [];
        void update({});
    }, [state, update,]);

    useEffect(() => {
        const valid = config.accounts.some((item) => item.id === state.account_id);
        if (!valid) {
            state.account_id = config.accounts[0]?.id ?? '';
            state.dirty = false;
            state.diff_id = '';
        }
        if (!state.dirty) {
            const current_account = config.accounts.find((item) => item.id === state.account_id) ?? config.accounts[0];
            state.draft = current_account ? state.kind === 'reply' ? current_account.reply_prompt : current_account.extract_prompt : '';
        }
        void load_history();
    }, [config.accounts, content, load_history, state,]);

    const save_prompt = async () => {
        if (!account) return;
        state.saving = true;
        void update({});
        try {
            await api.run_logged('保存提示词', async () => {
                await api.save_prompt(account.id, state.kind, state.draft);
                state.dirty = false;
                await load_history();
                await onRefresh();
                onNotify('提示词已保存并记录版本');
            });
        }
        catch (error) {
            onNotify(String(error), true);
        }
        finally {
            state.saving = false;
            void update({});
        }
    };

    const restore = async (id: string) => {
        try {
            await api.run_logged('回退提示词', async () => {
                await api.restore_prompt(id);
                state.dirty = false;
                await onRefresh();
                await load_history();
                onNotify('已回退提示词版本');
            });
        }
        catch (error) {
            onNotify(String(error), true);
        }
    };

    const selected = state.history.find((item) => item.id === state.diff_id);

    return (
        <Card
            title={
                <Space>
                    <span>提示词中心</span>
                    {state.dirty && <Tag color="warning">有未保存修改</Tag>}
                </Space>
            }
            extra={
                <Space wrap>
                    <Select
                        className="un-w-180px"
                        placeholder="选择账号"
                        value={state.account_id || undefined}
                        onChange={(account_id) => {
                            state.account_id = account_id;
                            state.dirty = false;
                            state.diff_id = '';
                            const next_account = config.accounts.find((item) => item.id === account_id);
                            state.draft = next_account ? state.kind === 'reply' ? next_account.reply_prompt : next_account.extract_prompt : '';
                            void load_history();
                            void update({});
                        }}
                        options={config.accounts.map((item) => ({ label: item.name, value: item.id, }))}
                    />
                    <Select
                        className="un-w-130px"
                        value={state.kind}
                        onChange={(kind: MailPromptKind) => {
                            state.kind = kind;
                            state.dirty = false;
                            state.diff_id = '';
                            state.draft = account ? kind === 'reply' ? account.reply_prompt : account.extract_prompt : '';
                            void load_history();
                            void update({});
                        }}
                        options={[{ label: '回复提示词', value: 'reply', }, { label: '摘录提示词', value: 'extract', },]}
                    />
                </Space>
            }
        >
            {!account ? <Empty description="请先配置账号" /> :
                <Row gutter={16}>
                    <Col xs={24} lg={14}>
                        <Input.TextArea
                            rows={14}
                            showCount
                            placeholder="编写当前账号的业务提示词（JSON 输出结构约束由后端自动追加）"
                            value={state.draft}
                            onChange={(e) => {
                                state.draft = e.target.value;
                                state.dirty = true;
                                void update({});
                            }}
                        />
                        <Space className="m-t-12">
                            <Button type="primary" loading={state.saving} disabled={!state.dirty} onClick={() => void save_prompt()}>
                                保存当前版本
                            </Button>
                            {state.dirty &&
                                <Button
                                    onClick={() => {
                                        state.draft = content;
                                        state.dirty = false;
                                        void update({});
                                    }}
                                >
                                    放弃修改
                                </Button>
                            }
                        </Space>
                    </Col>
                    <Col xs={24} lg={10}>
                        <Card size="small" title={`历史版本 (${state.history.length}/50)`}>
                            <List
                                size="small"
                                locale={{ emptyText: '保存后将自动记录历史版本', }}
                                dataSource={state.history}
                                className="un-max-h-340px un-overflow-auto"
                                renderItem={(item) =>
                                    <List.Item
                                        actions={[
                                            <Button
                                                key="diff"
                                                size="small"
                                                type={state.diff_id === item.id ? 'primary' : 'link'}
                                                onClick={() => {
                                                    state.diff_id = state.diff_id === item.id ? '' : item.id;
                                                    void update({});
                                                }}
                                            >
                                                对比
                                            </Button>,
                                            <Popconfirm key="restore" title="确认回退到该版本?" onConfirm={() => void restore(item.id)}>
                                                <Button size="small" type="link">回退</Button>
                                            </Popconfirm>,
                                        ]}
                                    >
                                        <List.Item.Meta
                                            title={<Typography.Text className="un-text-12px">{new Date(item.created_at).toLocaleString()}</Typography.Text>}
                                            description={<Typography.Text type="secondary" ellipsis>{item.content}</Typography.Text>}
                                        />
                                    </List.Item>
                                }
                            />
                        </Card>
                        {selected &&
                            <Card size="small" className="m-t-12" title="版本对比预览" extra={<Button size="small" type="text" onClick={() => {
                                state.diff_id = '';
                                void update({});
                            }}>关闭</Button>}>
                                <Typography.Text type="secondary" strong>历史版本 ({new Date(selected.created_at).toLocaleString()})</Typography.Text>
                                <Typography.Paragraph className="m-t-4 p-8 un-bg-gray-50 un-rounded-6px un-whitespace-pre-wrap un-max-h-140px un-overflow-auto">
                                    {selected.content}
                                </Typography.Paragraph>
                                <Typography.Text strong>当前编辑器内容</Typography.Text>
                                <Typography.Paragraph className="m-t-4 !m-b-0 p-8 un-bg-blue-50 un-rounded-6px un-whitespace-pre-wrap un-max-h-140px un-overflow-auto">
                                    {state.draft}
                                </Typography.Paragraph>
                            </Card>
                        }
                    </Col>
                </Row>
            }
        </Card>
    );
};
