import { useStateExtend } from '@/hooks';
import { Button, Card, Form, Input, Modal, Popconfirm, Segmented, Space, Table, Tag, Typography } from 'antd';
import dayjs from 'dayjs';
import { useRef } from 'react';
import type { CustomerMailReplyQueueItem, ReplyQueueStatus } from '@shared/mail/types';
import * as api from '../modules/api';

interface ReplyQueuePanelProps {
    items: CustomerMailReplyQueueItem[];
    loading: boolean;
    onRefresh: () => Promise<void>;
    onImportExcel: () => Promise<void>;
    onOpenTencentDocs: () => void;
    onNotify: (message: string, error?: boolean) => void;
}

const STATUS_META: Record<ReplyQueueStatus, { label: string; color: string }> = {
    no_reply: { label: '不需回复', color: 'default', },
    pending: { label: '待生成', color: 'default', },
    draft: { label: '草稿待审', color: 'processing', },
    ready: { label: '待发送', color: 'gold', },
    sent: { label: '已发送', color: 'success', },
    failed: { label: '生成失败', color: 'error', },
};

export const ReplyQueuePanel = ({ items, loading, onRefresh, onImportExcel, onOpenTencentDocs, onNotify, }: ReplyQueuePanelProps) => {
    const [, update,] = useStateExtend({});
    const { current: state, } = useRef({
        filter: 'all' as ReplyQueueStatus | 'all',
        generating_ids: new Set<number>(),
        batch_generating: false,
        batch_marking: false,
        importing: false,
        editing: null as CustomerMailReplyQueueItem | null,
        saving: false,
    });

    const filtered_items = state.filter === 'all'
        ? items
        : items.filter((item) => item.status === state.filter);
    const pending_items = items.filter((item) => item.status === 'pending' || item.status === 'failed');
    const draft_items = items.filter((item) => item.status === 'draft' && item.reply_text.trim().length > 0);

    const handle_import = async () => {
        if (state.importing) return;
        state.importing = true;
        void update({});
        try {
            await onImportExcel();
        }
        finally {
            state.importing = false;
            void update({});
        }
    };

    const generate_items = async (ids: number[], is_batch: boolean) => {
        if (ids.length === 0) return;
        if (is_batch) {
            state.batch_generating = true;
        }
        else {
            ids.forEach((id) => state.generating_ids.add(id));
        }
        void update({});
        try {
            const updated = await api.run_logged('批量生成回复草稿', () => api.generate_queue(ids));
            await onRefresh();
            if (state.editing && updated.length === 1 && updated[0].id === state.editing.id) {
                state.editing = { ...updated[0], };
            }
            const ok_count = updated.filter((item) => item.status === 'draft').length;
            const fail_count = updated.filter((item) => item.status === 'failed').length;
            onNotify(`草稿生成完成：成功 ${ok_count} 条${fail_count > 0 ? `，失败 ${fail_count} 条` : ''}`, fail_count > 0 && ok_count === 0);
        }
        catch (error) {
            onNotify(String(error), true);
        }
        finally {
            if (is_batch) {
                state.batch_generating = false;
            }
            else {
                ids.forEach((id) => state.generating_ids.delete(id));
            }
            void update({});
        }
    };

    const mark_ready = async (ids: number[]) => {
        if (ids.length === 0) return;
        state.batch_marking = true;
        void update({});
        try {
            const count = await api.run_logged('标记待发送', () => api.mark_queue_ready(ids));
            await onRefresh();
            onNotify(`已标记 ${count} 条为待发送，可在邮箱扩展「待发队列」一键填入发送`);
        }
        catch (error) {
            onNotify(String(error), true);
        }
        finally {
            state.batch_marking = false;
            void update({});
        }
    };

    const save_edit = async (next_status?: ReplyQueueStatus) => {
        const current = state.editing;
        if (!current) return;
        state.saving = true;
        void update({});
        try {
            await api.run_logged('保存待发回复', () => api.update_queue_item({
                id: current.id,
                suggested_action: current.suggested_action,
                reply_text: current.reply_text,
                reply_zh: current.reply_zh,
                status: next_status ?? current.status,
            }));
            state.editing = null;
            await onRefresh();
            onNotify(next_status === 'ready' ? '已保存并标记为待发送' : '已保存草稿');
        }
        catch (error) {
            onNotify(String(error), true);
        }
        finally {
            state.saving = false;
            void update({});
        }
    };

    const toggle_reply = async (item: CustomerMailReplyQueueItem) => {
        const status = item.status === 'no_reply'
            ? item.reply_text.trim() ? 'draft' : 'pending'
            : 'no_reply';
        try {
            await api.run_logged('更新回复状态', () => api.update_queue_item({ id: item.id, status, }));
            await onRefresh();
            onNotify(`已标记为${STATUS_META[status].label}`);
        }
        catch (error) {
            onNotify(String(error), true);
        }
    };

    const remove_item = async (id: number) => {
        try {
            await api.run_logged('删除待发记录', () => api.delete_queue_item(id));
            await onRefresh();
            onNotify('已从队列移除');
        }
        catch (error) {
            onNotify(String(error), true);
        }
    };

    const columns = [
        {
            title: '客户 / 订单号',
            width: '19%',
            render: (_: unknown, item: CustomerMailReplyQueueItem) =>
                <div>
                    <div className="un-font-medium">{item.customer_email}</div>
                    <div className="un-text-12px un-text-gray-500">
                        {item.order_no ? `订单：${item.order_no}` : '未关联订单'}
                    </div>
                </div>
            ,
        },
        {
            title: '建议操作',
            dataIndex: 'suggested_action',
            width: '19%',
            render: (value: string) =>
                <div className="un-px-8px un-py-4px un-rounded-4px un-text-13px" style={{ backgroundColor: '#f5c6c4', color: '#000000', }}>
                    {value}
                </div>
            ,
        },
        {
            title: '回复草稿',
            render: (_: unknown, item: CustomerMailReplyQueueItem) =>
                item.status === 'failed' && item.error_message
                    ? <Typography.Text type="danger">{item.error_message}</Typography.Text>
                    : item.reply_text
                        ? <div>
                            <Typography.Paragraph className="!m-0" ellipsis={{ rows: 2, }}>{item.reply_text}</Typography.Paragraph>
                            {item.reply_zh &&
                                <Typography.Paragraph className="!m-0 un-text-12px" type="secondary" ellipsis={{ rows: 1, }}>
                                    译：{item.reply_zh}
                                </Typography.Paragraph>
                            }
                        </div>
                        : <Typography.Text type="secondary">尚未生成草稿</Typography.Text>
            ,
        },
        {
            title: '状态',
            dataIndex: 'status',
            width: 92,
            render: (value: ReplyQueueStatus) => {
                const meta = STATUS_META[value] ?? { label: value, color: 'default', };
                return <Tag color={meta.color}>{meta.label}</Tag>;
            },
        },
        {
            title: '更新时间',
            dataIndex: 'updated_at',
            width: 116,
            render: (value: number) => dayjs(value).format('YYYY-MM-DD HH:mm:ss'),
        },
        {
            title: '操作',
            width: '25%',
            render: (_: unknown, item: CustomerMailReplyQueueItem) => {
                const busy = state.generating_ids.has(item.id) || state.batch_generating;
                return (
                    <Space size={0} wrap>
                        {item.status !== 'no_reply' && <>
                            <Button
                                type="link"
                                size="small"
                                loading={state.generating_ids.has(item.id)}
                                disabled={busy}
                                onClick={() => void generate_items([item.id,], false)}
                            >
                                {item.reply_text ? '重写' : '生成'}
                            </Button>
                            <Button
                                type="link"
                                size="small"
                                onClick={() => {
                                    state.editing = { ...item, };
                                    void update({});
                                }}
                            >
                                审阅
                            </Button>
                            {item.status === 'draft' && item.reply_text.trim() &&
                                <Button
                                    type="link"
                                    size="small"
                                    onClick={() => void mark_ready([item.id,])}
                                >
                                    标记待发
                                </Button>
                            }
                        </>}
                        {item.status !== 'sent' &&
                            <Button type="link" size="small" disabled={busy || state.batch_marking} onClick={() => void toggle_reply(item)}>
                                {item.status === 'no_reply' ? '恢复回复' : '不需回复'}
                            </Button>
                        }
                        <Popconfirm title="确认从待发队列删除?" onConfirm={() => void remove_item(item.id)}>
                            <Button type="link" size="small" danger>删除</Button>
                        </Popconfirm>
                    </Space>
                );
            },
        },
    ];

    return (
        <Card
            title="批量处理与待发队列"
            extra={
                <Space wrap>
                    <Button onClick={onOpenTencentDocs}>
                        从腾讯文档导入
                    </Button>
                    <Button type="primary" loading={state.importing} onClick={() => void handle_import()}>
                        导入 Excel 批量处理
                    </Button>
                    <Button
                        loading={state.batch_generating}
                        disabled={pending_items.length === 0}
                        onClick={() => void generate_items(pending_items.map((item) => item.id), true)}
                    >
                        批量生成 AI 草稿 ({pending_items.length})
                    </Button>
                    <Button
                        loading={state.batch_marking}
                        disabled={draft_items.length === 0}
                        onClick={() => void mark_ready(draft_items.map((item) => item.id))}
                    >
                        批量标记待发 ({draft_items.length})
                    </Button>
                    <Button onClick={() => void onRefresh()}>刷新</Button>
                </Space>
            }
        >
            <Typography.Paragraph type="secondary">
                流程：导出台账 Excel → 业务人员填写末列「建议操作」→ 在此导入并批量生成 AI 回复草稿 → 审阅标记「待发送」→ 在阿里邮箱扩展「待发队列」一键填入或发送。
            </Typography.Paragraph>
            <div className="m-b-12">
                <Segmented
                    value={state.filter}
                    onChange={(value) => {
                        state.filter = value as ReplyQueueStatus | 'all';
                        void update({});
                    }}
                    options={[
                        { label: `全部 (${items.length})`, value: 'all', },
                        { label: `待生成 (${items.filter((i) => i.status === 'pending').length})`, value: 'pending', },
                        { label: `草稿待审 (${items.filter((i) => i.status === 'draft').length})`, value: 'draft', },
                        { label: `待发送 (${items.filter((i) => i.status === 'ready').length})`, value: 'ready', },
                        { label: `已发送 (${items.filter((i) => i.status === 'sent').length})`, value: 'sent', },
                        { label: `不需回复 (${items.filter((i) => i.status === 'no_reply').length})`, value: 'no_reply', },
                        { label: `失败 (${items.filter((i) => i.status === 'failed').length})`, value: 'failed', },
                    ]}
                />
            </div>
            <Table<CustomerMailReplyQueueItem>
                rowKey="id"
                size="small"
                loading={loading}
                dataSource={filtered_items}
                columns={columns}
                tableLayout="fixed"
                className="un-break-words"
                pagination={{ pageSize: 20, hideOnSinglePage: true, }}
            />
            <Modal
                title={state.editing ? `审阅回复 · ${state.editing.customer_email}` : '审阅回复'}
                open={Boolean(state.editing)}
                width={1080}
                centered
                onCancel={() => {
                    state.editing = null;
                    void update({});
                }}
                footer={
                    state.editing &&
                        <Space>
                            <Button
                                loading={state.generating_ids.has(state.editing.id)}
                                onClick={() => {
                                    if (state.editing) {
                                        void generate_items([state.editing.id,], false);
                                    }
                                }}
                            >
                                重新生成 AI 草稿
                            </Button>
                            <Button
                                loading={state.saving}
                                onClick={() => void save_edit('draft')}
                            >
                                保存为草稿
                            </Button>
                            <Button
                                type="primary"
                                loading={state.saving}
                                disabled={!state.editing.reply_text.trim()}
                                onClick={() => void save_edit('ready')}
                            >
                                保存并标记待发
                            </Button>
                        </Space>
                }
            >
                {state.editing &&
                    <Form layout="vertical">
                        <Form.Item label="客户信息与台账摘要">
                            <div className="p-8 un-bg-gray-50 un-rounded-6px un-text-13px">
                                <Space size="middle" wrap>
                                    <span><b>客户邮箱：</b>{state.editing.customer_email}</span>
                                    <span><b>订单号：</b>{state.editing.order_no ?? '未关联'}</span>
                                </Space>
                                <div className="m-t-4"><b>摘要：</b>{state.editing.summary}</div>
                            </div>
                        </Form.Item>
                        <Form.Item label="建议操作（来自 Excel）">
                            <Input.TextArea
                                rows={8}
                                value={state.editing.suggested_action}
                                onChange={(e) => {
                                    if (state.editing) {
                                        state.editing.suggested_action = e.target.value;
                                        void update({});
                                    }
                                }}
                            />
                        </Form.Item>
                        <div className="un-grid un-grid-cols-1 md:un-grid-cols-2 un-gap-x-16px">
                            <Form.Item label="回复正文（将填入客户邮箱）">
                                <Input.TextArea
                                    rows={8}
                                    value={state.editing.reply_text}
                                    placeholder="点击下方「重新生成 AI 草稿」或手动编写回复正文"
                                    onChange={(e) => {
                                        if (state.editing) {
                                            state.editing.reply_text = e.target.value;
                                            void update({});
                                        }
                                    }}
                                />
                            </Form.Item>
                            <Form.Item label="中文对照（核对用）">
                                <Input.TextArea
                                    rows={8}
                                    value={state.editing.reply_zh}
                                    onChange={(e) => {
                                        if (state.editing) {
                                            state.editing.reply_zh = e.target.value;
                                            void update({});
                                        }
                                    }}
                                />
                            </Form.Item>
                        </div>
                    </Form>
                }
            </Modal>
        </Card>
    );
};
