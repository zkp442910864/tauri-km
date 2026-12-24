import { defaultRecordSearch, type RecordSearch } from '@/pages/MailAssistant/modules/recordSearch';
import { useStateExtend } from '@/hooks';
import { confirm, log_error } from '@/utils';
import { open } from '@tauri-apps/plugin-shell';
import { Button, Card, DatePicker, Empty, Form, Input, Modal, Popconfirm, Space, Table, Tag, Typography } from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import { useCallback, useRef } from 'react';
import type { CustomerMailRecord, CustomerMailSnapshot, MailAttachment } from '@shared/mail/types';
import { validate_mail_record } from '@shared/mail/validation';
import * as api from '../modules/api';

type TimePresetKey = 'today' | 'yesterday' | 'last7days';

const get_preset_range = (preset: TimePresetKey): [Dayjs, Dayjs] => {
    if (preset === 'today') {
        return [dayjs().startOf('day'), dayjs().endOf('day'),];
    }
    if (preset === 'yesterday') {
        const target = dayjs().subtract(1, 'day');
        return [target.startOf('day'), target.endOf('day'),];
    }
    return [dayjs().subtract(6, 'day').startOf('day'), dayjs().endOf('day'),];
};

const TIME_PRESETS: Array<{ key: TimePresetKey; label: string }> = [
    { key: 'today', label: '今天', },
    { key: 'yesterday', label: '昨天', },
    { key: 'last7days', label: '近七天', },
];

const parse_snapshot_attachments = (extracted_json: string): MailAttachment[] => {
    try {
        const parsed = JSON.parse(extracted_json) as { attachments?: unknown };
        if (!Array.isArray(parsed?.attachments)) return [];
        return parsed.attachments
            .filter((item): item is MailAttachment =>
                Boolean(item && typeof item === 'object' && typeof (item as MailAttachment).name === 'string')
            )
            .map((item) => ({
                name: item.name.trim(),
                url: typeof item.url === 'string' && /^https?:\/\//i.test(item.url.trim()) ? item.url.trim() : null,
            }))
            .filter((item) => Boolean(item.name || item.url));
    }
    catch {
        return [];
    }
};

interface RecordsPanelProps {
    records: CustomerMailRecord[];
    search: RecordSearch;
    onSearchChange: (patch: Partial<RecordsPanelProps['search']>) => void;
    onRefresh: () => Promise<void>;
    onImportExcel: () => Promise<void>;
    onOpenTencentDocs: () => void;
    onNotify: (message: string, error?: boolean) => void;
}

export const RecordsPanel = ({ records, search, onSearchChange, onRefresh, onImportExcel, onOpenTencentDocs, onNotify, }: RecordsPanelProps) => {
    const [, update,] = useStateExtend({});
    const { current: state, } = useRef({
        editing: null as CustomerMailRecord | null,
        loading: false,
        exporting: false,
        snapshot_record: null as CustomerMailRecord | null,
        snapshots: [] as CustomerMailSnapshot[],
        snapshots_loading: false,
    });

    const load = useCallback(async () => {
        state.loading = true;
        void update({});
        await onRefresh();
        state.loading = false;
        void update({});
    }, [onRefresh, state, update,]);

    const apply_time_range = (range: [Dayjs, Dayjs] | null) => {
        if (!range) {
            onSearchChange({ start_at: null, end_at: null, });
        }
        else {
            onSearchChange({
                start_at: range[0].startOf('day').valueOf(),
                end_at: range[1].endOf('day').valueOf(),
            });
        }
        setTimeout(() => void load(), 0);
    };

    const picker_value: [Dayjs, Dayjs] | null = search.start_at !== null && search.end_at !== null
        ? [dayjs(search.start_at), dayjs(search.end_at),]
        : null;
    const today = defaultRecordSearch();
    const has_filters = Boolean(search.email || search.order_no || search.phone ||
        search.start_at !== today.start_at || search.end_at !== today.end_at);

    const save_edit = async () => {
        const record = state.editing;
        if (!record) return;
        const validation = validate_mail_record(record);
        if (!validation.valid) {
            onNotify(Object.values(validation.errors).join('；'), true);
            return;
        }
        try {
            await api.run_logged('更新客户台账', async () => {
                await api.update_record(record);
                state.editing = null;
                await onRefresh();
                onNotify('台账已更新');
            });
        }
        catch (error) {
            onNotify(String(error), true);
        }
    };

    const remove = (record: CustomerMailRecord) => {
        void log_error.capture_error(async () => {
            await confirm('二次确认删除?', `将删除 ${record.customer_email} 的记录`);
            await api.delete_record(record.id);
            await onRefresh();
            onNotify('台账已删除');
        }, '删除客户台账');
    };

    const open_snapshots = async (record: CustomerMailRecord) => {
        state.snapshot_record = record;
        state.snapshots = [];
        state.snapshots_loading = true;
        void update({});
        try {
            state.snapshots = await api.run_logged('加载邮件快照', () => api.query_snapshots(record.id));
        }
        catch (error) {
            onNotify(String(error), true);
        }
        finally {
            state.snapshots_loading = false;
            void update({});
        }
    };

    const columns = [
        { title: '客户邮箱', dataIndex: 'customer_email', width: 220, },
        { title: '订单号', dataIndex: 'order_no', width: 170, render: (value: string | null) => value ?? <Tag>未关联</Tag>, },
        { title: '摘要', dataIndex: 'summary', ellipsis: true, },
        {
            title: '更新时间', dataIndex: 'updated_at', width: 170,
            render: (value: number) => dayjs(value).format('YYYY-MM-DD HH:mm:ss'),
        },
        {
            title: '操作', width: 190, fixed: 'right' as const,
            render: (_: unknown, record: CustomerMailRecord) =>
                <Space>
                    <Button type="link" onClick={() => void open_snapshots(record)}>快照</Button>
                    <Button type="link" onClick={() => {
                        state.editing = { ...record, }; void update({});
                    }}>编辑</Button>
                    <Popconfirm title="确认删除?" onConfirm={() => remove(record)}><Button type="link" danger>删除</Button></Popconfirm>
                </Space>
            ,
        },
    ];

    const handle_export = async () => {
        if (state.exporting) return;
        state.exporting = true;
        void update({});
        try {
            const exported = await api.run_logged('导出客户台账 Excel', () => api.export_xlsx(records));
            if (exported) {
                onNotify('Excel 已导出');
            }
        }
        catch (error) {
            onNotify(String(error), true);
        }
        finally {
            state.exporting = false;
            void update({});
        }
    };

    return (
        <Card
            title="客户台账"
            extra={
                <Space>
                    <Button onClick={onOpenTencentDocs}>
                        腾讯文档按天同步
                    </Button>
                    <Button onClick={() => void onImportExcel()}>
                        导入 Excel 批量处理
                    </Button>
                    <Button loading={state.exporting} onClick={() => void handle_export()}>
                        导出 Excel
                    </Button>
                    <Button onClick={() => void load()}>刷新</Button>
                </Space>
            }
        >
            <Typography.Paragraph type="secondary">一个订单一行；重置商品数据库不会影响客户台账。</Typography.Paragraph>
            <Space className="m-b-12" wrap>
                <Input
                    allowClear
                    placeholder="按客户邮箱搜索"
                    className="un-w-210px"
                    value={search.email}
                    onChange={(e) => onSearchChange({ email: e.target.value, })}
                    onPressEnter={() => void load()}
                />
                <Input
                    allowClear
                    placeholder="按订单号搜索"
                    className="un-w-170px"
                    value={search.order_no}
                    onChange={(e) => onSearchChange({ order_no: e.target.value, })}
                    onPressEnter={() => void load()}
                />
                <Input
                    allowClear
                    placeholder="按手机号搜索"
                    className="un-w-170px"
                    value={search.phone}
                    onChange={(e) => onSearchChange({ phone: e.target.value, })}
                    onPressEnter={() => void load()}
                />
                <DatePicker.RangePicker
                    allowClear
                    placeholder={['开始日期', '结束日期',]}
                    value={picker_value}
                    presets={TIME_PRESETS.map((item) => ({
                        label: item.label,
                        value: () => get_preset_range(item.key),
                    }))}
                    onChange={(values) => {
                        if (values && values[0] && values[1]) {
                            apply_time_range([values[0], values[1],]);
                        }
                        else {
                            apply_time_range(null);
                        }
                    }}
                />
                <Button type="primary" loading={state.loading} onClick={() => void load()}>检索</Button>
                {has_filters &&
                    <Button
                        onClick={() => {
                            onSearchChange(defaultRecordSearch());
                            setTimeout(() => void load(), 0);
                        }}
                    >
                        重置
                    </Button>
                }
            </Space>
            <Table<CustomerMailRecord>
                rowKey="id"
                size="small"
                loading={state.loading}
                dataSource={records}
                columns={columns}
                scroll={{ x: 920, y: 420, }}
                pagination={{ pageSize: 20, }}
            />
            <Modal
                open={!!state.editing}
                title="编辑客户台账"
                okText="保存"
                cancelText="取消"
                onCancel={() => {
                    state.editing = null;
                    void update({});
                }}
                onOk={() => void save_edit()}
            >
                {state.editing &&
                    <Form layout="vertical">
                        {([
                            ['customer_email', '客户邮箱', true,], ['customer_name', '名称', false,], ['order_no', '订单号', false,],
                            ['phone', '电话', false,], ['address', '地址', false,], ['summary', '摘要', true,], ['source_subject', '来源主题', false,],
                        ] as const).map(([key, label, required,]) =>
                            <Form.Item key={key} label={label} required={required}>
                                {key === 'summary' ?
                                    <Input.TextArea
                                        rows={3}
                                        value={state.editing![key] ?? ''}
                                        onChange={(e) => {
                                            state.editing = { ...state.editing!, summary: e.target.value, };
                                            void update({});
                                        }}
                                    />
                                    :
                                    <Input
                                        value={state.editing![key] ?? ''}
                                        onChange={(e) => {
                                            state.editing = { ...state.editing!, [key]: required ? e.target.value : e.target.value || null, };
                                            void update({});
                                        }}
                                    />
                                }
                            </Form.Item>
                        )}
                    </Form>
                }
            </Modal>
            <Modal
                open={Boolean(state.snapshot_record)}
                title={state.snapshot_record ? `邮件快照 · ${state.snapshot_record.customer_email}` : '邮件快照'}
                width={720}
                footer={null}
                onCancel={() => {
                    state.snapshot_record = null;
                    state.snapshots = [];
                    void update({});
                }}
            >
                {state.snapshots_loading ?
                    <Typography.Paragraph type="secondary">加载快照中…</Typography.Paragraph>
                    : state.snapshots.length === 0 ?
                        <Empty description="暂无该台账的邮件快照" />
                        :
                        <Space direction="vertical" className="un-w-100%" size={12}>
                            {state.snapshots.map((item) => {
                                const attachments = parse_snapshot_attachments(item.extracted_json);
                                return (
                                    <Card
                                        key={item.id}
                                        size="small"
                                        title={item.subject || '无主题'}
                                        extra={<Typography.Text type="secondary">{new Date(item.created_at).toLocaleString()}</Typography.Text>}
                                    >
                                        {item.sender &&
                                            <Typography.Paragraph type="secondary" className="!m-b-8">
                                                发件人：{item.sender}
                                            </Typography.Paragraph>
                                        }
                                        {attachments.length > 0 &&
                                            <Space wrap size={6} className="m-b-8">
                                                <Typography.Text type="secondary">附件：</Typography.Text>
                                                {attachments.map((att, idx) =>
                                                    att.url ?
                                                        <Button
                                                            key={`${att.url}-${idx}`}
                                                            type="link"
                                                            size="small"
                                                            className="!p-0 !h-auto"
                                                            onClick={() => void open(att.url!)}
                                                        >
                                                            {att.name || att.url}
                                                        </Button>
                                                        :
                                                        <Tag key={`${att.name}-${idx}`} className="!m-0">
                                                            {att.name}
                                                        </Tag>
                                                )}
                                            </Space>
                                        }
                                        <pre className="whitespace-pre-wrap break-words bg-[#f9fafb] border border-solid border-[#e5e7eb] rounded-6px p-10px max-h-260px overflow-y-auto m-0 text-12px">
                                            {item.body}
                                        </pre>
                                    </Card>
                                );
                            })}
                        </Space>
                }
            </Modal>
        </Card>
    );
};
