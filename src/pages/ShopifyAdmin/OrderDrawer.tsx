import { TrackingModal } from '@/pages/ShopifyAdmin/TrackingModal';
import { Alert, Button, Descriptions, Divider, Drawer, Modal, Space, Spin, Table, Tag, Typography } from 'antd';
import { openAdmin } from '@/pages/ShopifyAdmin/openPage';
import { ProductLinks } from '@/pages/ShopifyAdmin/ProductLinks';
import { useCallback } from 'react';
import { canReadProducts, details, money, type Order, type Details } from '@/pages/ShopifyAdmin/orders';
import { useRead } from '@/pages/ShopifyAdmin/useRead';
import { useStateExtend } from '@/hooks';
import { refreshOrders, useShop } from '@/store/shop';
import { AfterSalesModal } from '@/pages/ShopifyAdmin/AfterSalesModal';
import { OrderMail } from '@/pages/ShopifyAdmin/OrderMail';

const labels: Record<string, string> = {
    PAID: '已付款', PENDING: '待处理', AUTHORIZED: '已授权', VOIDED: '已作废', EXPIRED: '已过期',
    PARTIALLY_PAID: '部分付款', REFUNDED: '已退款', PARTIALLY_REFUNDED: '部分退款',
    FULFILLED: '已发货', UNFULFILLED: '未发货', PARTIALLY_FULFILLED: '部分发货',
    ON_HOLD: '已暂停', SCHEDULED: '计划发货', IN_PROGRESS: '处理中', RESTOCKED: '已入库',
    SUCCESS: '成功', CANCELLED: '已取消', FAILURE: '失败', ERROR: '异常', OPEN: '处理中',
};
export const Status = ({ value, }: { value: string | null }) => {
    const color = value === 'PAID' ? 'green' : value === 'UNFULFILLED' ? 'gold' :
        value === 'PARTIALLY_FULFILLED' ? 'orange' : value === 'FULFILLED' ? 'blue' : undefined;
    return <Tag color={color}>{value ? labels[value] ?? value : '—'}</Tag>;
};

interface DrawerProps {
    row: Order;
    close: () => void;
    permissions: string[];
    action?: 'mail' | 'refund' | 'tracking';
}

export const OrderDrawer = ({ row, close, permissions, action, }: DrawerProps) => {
    const [mode, setMode,] = useStateExtend<DrawerProps['action']>(action);
    const [result, setResult,] = useStateExtend('');
    const allowed = canReadProducts(permissions);
    const load = useCallback(() => details(row.id, allowed), [row.id, allowed,]);
    const refresh = useShop(state => state.refresh);
    const { data, error, refreshing, } = useRead(load, refresh);
    const dismiss = () => void setMode(undefined);
    const complete = (status: string) => {
        dismiss();
        void setResult(status);
        refreshOrders();
    };
    const order = data?.order;
    const address = order?.shippingAddress;
    const phone = address?.phone || order?.phone;
    return <Drawer open width="min(740px, 96vw)" onClose={close} title={row.name}
        extra={<Space wrap>
            <Button disabled={!order || refreshing} onClick={() => void setMode('mail')}>AI 邮件</Button>
            <Button disabled={!order || refreshing} onClick={() => void setMode('tracking')}>设置单号</Button>
            <Button danger disabled={!order || refreshing} onClick={() => void setMode('refund')}>退款</Button>
            <Button onClick={() => void openAdmin(row.id)}>在 Shopify 中打开 ↗</Button>
        </Space>}>
        {result && <Alert className="un-mb-12px" showIcon type={result.includes('成功') ? 'success' : 'warning'} message={result} />}
        {refreshing && <Spin />}
        {error ? <Alert type="error" message={error} /> : !order ? <Spin /> :
            <>
                <Space wrap>
                    {new Date(order.createdAt).toLocaleString()}
                    <Status value={order.displayFinancialStatus} />
                    <Status value={order.cancelledAt ? 'CANCELLED' : order.displayFulfillmentStatus} />
                </Space>
                <Divider orientation="left">商品明细</Divider>
                <Table size="small" rowKey="id" pagination={false} dataSource={order.lineItems.nodes} columns={[
                    { title: '商品', width: '38%', render: (_, line) => <ProductLinks line={line} />, },
                    { title: 'SKU', dataIndex: 'sku', render: (sku: string | null) => sku ? <Typography.Text copyable>{sku}</Typography.Text> : '—', },
                    { title: '原单价', render: (_, item) => money(item.originalUnitPriceSet), },
                    { title: '数量', dataIndex: 'quantity', align: 'right', },
                ]} />
                <Descriptions bordered size="small" column={2} className="un-mt-16px">
                    <Descriptions.Item label="当前小计">{money(order.currentSubtotalPriceSet)}</Descriptions.Item>
                    <Descriptions.Item label="运费">{money(order.totalShippingPriceSet)}</Descriptions.Item>
                    <Descriptions.Item label="当前税费">{money(order.currentTotalTaxSet)}</Descriptions.Item>
                    <Descriptions.Item label="当前总额">{money(order.currentTotalPriceSet)}</Descriptions.Item>
                    <Descriptions.Item label="累计收款">{money(order.totalReceivedSet)}</Descriptions.Item>
                    <Descriptions.Item label="已退款">{money(order.totalRefundedSet)}</Descriptions.Item>
                </Descriptions>
                {order.refunds.map(r => <div key={r.id} className="un-mt-8px">
                    退款记录 · {new Date(r.createdAt).toLocaleString()} · {money(r.totalRefundedSet)} {r.transactions.nodes.map((tx, index) =>
                        <Status key={index} value={tx.status} />)}
                </div>)}
                <Divider orientation="left">客户与收货信息</Divider>
                {data?.restricted && <Alert type="warning" message="部分客户字段未获授权" />}
                <Descriptions column={1} size="small">
                    <Descriptions.Item label="客户">{order.customer?.displayName || '—'}</Descriptions.Item>
                    <Descriptions.Item label="邮箱">{order.email ? <Typography.Text copyable>{order.email}</Typography.Text> : '—'}</Descriptions.Item>
                    <Descriptions.Item label="收件人">{address?.name || '—'}</Descriptions.Item>
                    <Descriptions.Item label="电话">{phone || '—'}</Descriptions.Item>
                    <Descriptions.Item label="地址">{address?.formatted.length ?
                        <Typography.Text copyable>{address.formatted.join(', ')}</Typography.Text> : '—'}</Descriptions.Item>
                </Descriptions>
                <Divider orientation="left">发货记录</Divider>
                {!order.fulfillments.length && '暂无发货记录'}
                {order.fulfillments.map(item => <div key={item.id} className="un-mb-12px">
                    <Status value={item.status} />
                    {!item.trackingInfo.length && '无物流单号'}
                    {item.trackingInfo.map((track, i) => <Space key={i} className="un-mr-12px">
                        {track.company}
                        {track.number ? <Typography.Text copyable>{track.number}</Typography.Text> : '无物流单号'}
                    </Space>)}
                </div>)}
                {mode === 'mail' && <OrderMail order={order} close={dismiss} openOrder={() => void openAdmin(order.id)} />}
                {mode === 'tracking' && <TrackingModal order={order} permissions={permissions} close={dismiss} complete={complete} />}
                {mode === 'refund' && <SalesAction order={order} permissions={permissions} close={dismiss} complete={complete} />}
            </>}
    </Drawer>;
};


const SalesAction = ({ order, permissions, close, complete, }: {
    order: Details; permissions: string[]; close: () => void; complete: (status: string) => void;
}) => {
    const reason = !permissions.includes('write_orders') ? '当前应用缺少 write_orders 权限' :
        !order.refundable ? '此订单目前不可退款，请核对付款和退款记录。' : '';
    if (reason) return <Modal open title={order.name} onCancel={close} footer={<Button onClick={close}>关闭</Button>}>
        <Alert type="info" message={reason} />
    </Modal>;
    return <AfterSalesModal order={order} close={close} complete={complete} />;
};
