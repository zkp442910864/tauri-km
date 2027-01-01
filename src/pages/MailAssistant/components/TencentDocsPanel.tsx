import { useStateExtend } from '@/hooks';
import { open } from '@tauri-apps/plugin-shell';
import { Button, Card, DatePicker, Modal, Popconfirm, Space, Table, Tag, Typography } from 'antd';
import dayjs from 'dayjs';
import { useEffect, useRef } from 'react';
import type { QueueImportResult, TencentDocSyncRecord } from '@shared/mail/types';
import * as api from '@/pages/MailAssistant/modules/api';

interface TencentDocsPanelProps {
    active: boolean;
    records: readonly unknown[];
    syncs: TencentDocSyncRecord[];
    loading: boolean;
    onRefreshSyncs: () => Promise<void>;
    onImportedQueue: (result: QueueImportResult, dateKey: string) => Promise<void>;
    onNotify: (message: string, error?: boolean) => void;
}

export const TencentDocsPanel = ({
    active,
    records,
    syncs,
    loading,
    onRefreshSyncs,
    onImportedQueue,
    onNotify,
}: TencentDocsPanelProps) => {
    const [, update,] = useStateExtend({});
    const { current: state, } = useRef({
        exporting: false,
        importing_date: '' as string,
        selected_date: dayjs(),
        counts: null as Map<string, number> | null,
        count_error: false,
        refresh: 0,
    });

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
                return api.export_tencent_doc_day(selected_date_key, existing_for_date?.file_id);
            });
            await onRefreshSyncs();
            const message = `已导出 ${record.date_key} 共 ${record.record_count} 条记录，已更新 ${record.directory_updated} 份历史台账目录`;
            onNotify(record.directory_warning ? `${message}。${record.directory_warning}` : message, Boolean(record.directory_warning));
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
                按台账最后更新时间统计，每天保留一条同步记录。导出后自动更新同文件夹历史台账的「台账目录」。重新导出需确认覆盖，回导时读取最新文档。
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
    );
};
