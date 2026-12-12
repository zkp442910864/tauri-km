import { Alert, Button, Checkbox, Input, InputNumber, Modal, Space, Table, Typography } from 'antd';
import { useRef } from 'react';
import { useStateExtend } from '@/hooks';
import { log_error } from '@/utils';
import { type Details, OrderError } from '@/pages/ShopifyAdmin/orders';
import {
    issueRefund, quoteRefund, refundItems, UnknownOutcome, type Item, type Quantities
} from '@/pages/ShopifyAdmin/afterSales';

interface Props {
    order: Details;
    close: () => void;
    complete: (result: string) => void;
}

export const AfterSalesModal = ({ order, close, complete, }: Props) => {
    const items = refundItems(order);
    const [quantities, setQuantities,] = useStateExtend<Quantities>({});
    const [shipping, setShipping,] = useStateExtend(false);
    const [notify, setNotify,] = useStateExtend(false);
    const [note, setNote,] = useStateExtend('商品缺货');
    const [preview, setPreview,] = useStateExtend<Awaited<ReturnType<typeof quoteRefund>> | null>(null);
    const [review, setReview,] = useStateExtend(false);
    const [busy, setBusy,] = useStateExtend(false);
    const [failure, setFailure,] = useStateExtend('');
    const lock = useRef(false);
    const count = Object.values(quantities).reduce((sum, n) => sum + n, 0);
    const action = '退款';
    const amount = preview ? preview.total.currencyCode + ' ' + preview.total.amount : '';
    const ready = (count > 0 || shipping) && !!note.trim();
    const proceed = async () => {
        if (lock.current || !ready) return;
        lock.current = true;
        void setBusy(true);
        void setFailure('');
        try {
            if (!review) {
                const estimate = await quoteRefund(order, quantities, shipping);
                void setPreview(estimate);
                void setReview(true);
                return;
            }
            if (!preview) return;
            const result = await issueRefund(order, quantities, shipping, preview, note.trim(), notify);
            complete(result);
        }
        catch (e) {
            log_error.save_error(action + '处理异常');
            if (e instanceof UnknownOutcome) {
                complete(e.message);
                return;
            }
            void setFailure(e instanceof OrderError ? e.message : '操作失败，请核对 Shopify 订单状态');
            void setReview(false);
            void setPreview(null);
        }
        finally {
            lock.current = false;
            void setBusy(false);
        }
    };

    return <Modal open title={order.name + ' · ' + (review ? '确认' : '') + action} width={660}
        maskClosable={false} closable={!busy} keyboard={!busy} onCancel={close}
        footer={<Space>
            <Button disabled={busy} onClick={close}>取消</Button>
            {review && <Button disabled={busy} onClick={() => {
                void setReview(false);
                void setPreview(null);
            }}>返回修改</Button>}
            <Button type="primary" danger={review} loading={busy} disabled={!ready} onClick={() => void proceed()}>
                {review ? '确认退款 ' + amount : '核算退款金额'}
            </Button>
        </Space>}>
        <Space direction="vertical" size="middle" className="un-w-full">
            <Alert showIcon type={review ? 'warning' : 'info'} message="原支付渠道退款，不重新入库，不会自动取消订单。" />
            <Table<Item> size="small" rowKey="id" pagination={false} dataSource={items}
                locale={{ emptyText: '没有可' + action + '的商品', }} columns={[
                    { title: '商品', dataIndex: 'name', },
                    { title: '可退', dataIndex: 'max', width: 66, },
                    { title: '本次数量', width: 120, render: (_, item) =>
                        <InputNumber min={0} max={item.max} precision={0} disabled={review || busy}
                            value={quantities[item.id] ?? 0} onChange={value =>
                                void setQuantities(prev => ({ ...prev, [item.id]: value ?? 0, }))} />, },
                ]} />
            {!!items.length && !review && <Button size="small" disabled={busy} onClick={() =>
                void setQuantities(Object.fromEntries(items.map(i => [i.id, i.max,])))}>选择全部可退商品</Button>}
            <Space wrap>
                <Checkbox checked={shipping} disabled={review || busy} onChange={e => void setShipping(e.target.checked)}>退还全部可退运费</Checkbox>
                <Checkbox checked={notify} disabled={review || busy} onChange={e => void setNotify(e.target.checked)}>Shopify 发送退款通知</Checkbox>
            </Space>
            <Input.TextArea disabled={review || busy} value={note} rows={2} maxLength={250}
                onChange={e => void setNote(e.target.value)} placeholder="退款原因（必填）" />
            {review && <Typography.Text strong>
                {order.name} · 共 {count} 件 {preview && ' · ' + preview.input.transactions.map(t => t.gateway).join(' / ') + ' · 合计 ' + amount}
            </Typography.Text>}
            {failure && <Alert type="error" message={failure} />}
        </Space>
    </Modal>;
};
