import { ProductLinks } from '@/pages/ShopifyAdmin/ProductLinks';
import { canManageTracking } from '@/pages/ShopifyAdmin/tracking';
import { Alert, Button, Card, DatePicker, Input, Popover, Select, Space, Table, Tabs, Tag, Typography } from 'antd';
import { Link, useLocation } from 'react-router';
import { useCallback } from 'react';
import { useStateExtend } from '@/hooks';
import { GLOBAL_DATA } from '@/pages/Home/modules/global_data';
import { OrderDrawer, Status } from '@/pages/ShopifyAdmin/OrderDrawer';
import { canReadProducts, configured, filters, orders, scopes, type Order, type Search } from '@/pages/ShopifyAdmin/orders';
import { useRead } from '@/pages/ShopifyAdmin/useRead';
import { refreshOrders, useShop } from '@/store/shop';

const initial: Search = { tab: '全部', field: 'name', term: '', dates: [], reverse: true, cursors: [], };
const fields = { name: '订单号', email: '邮箱', customer: '客户关键词', sku: 'SKU', };
const rights = [
    ['orders', '查看订单',], ['all_orders', '历史订单',], ['customers', '客户资料',], ['products', '商品链接',],
    ['merchant_managed_fulfillment_orders', '商家发货任务',],
];

const OrderTable = ({ limited, permissions, }: { limited: boolean; permissions: string[] }) => {
    const [search, setSearch,] = useStateExtend(initial);
    const [draft, setDraft,] = useStateExtend('');
    const [selected, setSelected,] = useStateExtend<{ row: Order; action?: 'mail' | 'refund' | 'tracking' } | null>(null);
    const allowed = canReadProducts(permissions);
    const load = useCallback(() => orders(search, allowed), [search, allowed,]);
    const refresh = useShop(state => state.refresh);
    const { data, error, refreshing, } = useRead(load, refresh);
    const apply = (patch: Partial<Search>) => void setSearch(prev => ({ ...prev, cursors: [], ...patch, }));
    const cursor = data?.pageInfo.hasNextPage && data.pageInfo.endCursor;
    return <>
        <Tabs activeKey={search.tab} onChange={tab => apply({ tab: tab as Search['tab'], })}
            items={Object.keys(filters).map(key => ({ key, label: key, }))} />
        <Space wrap className="un-mb-16px">
            <Space.Compact>
                <Select<Search['field']> value={search.field} className="un-w-120px"
                    onChange={field => apply({ field, term: draft, })}
                    options={Object.entries(fields).map(([value, label,]) => ({ value, label, }))} />
                <Input.Search className="un-w-280px" placeholder={'按' + fields[search.field] + '搜索'}
                    value={draft} allowClear onChange={e => void setDraft(e.target.value)}
                    onSearch={term => apply({ term, })} />
            </Space.Compact>
            <DatePicker.RangePicker onChange={range => apply({ dates: range?.[0] && range[1] ?
                [range[0].startOf('day').toISOString(), range[1].add(1, 'day').startOf('day').toISOString(),] : [], })} />
            {limited && <Typography.Text type="secondary">仅可访问近 60 天</Typography.Text>}
        </Space>
        {error && <Alert type="error" showIcon message={error} action={<Button onClick={refreshOrders}>重试</Button>} />}
        {!allowed && <Alert type="warning" message="查看商品链接需要 read_products 权限" />}
        <Table<Order> rowKey="id" size="middle" pagination={false} dataSource={data?.nodes ?? []}
            scroll={{ x: 1020, }} loading={refreshing || !data && !error} locale={{ emptyText: error ? '查询未完成' : '没有符合条件的订单', }}
            onChange={(_, __, sort) => {
                if (!Array.isArray(sort)) apply({ reverse: sort.order !== 'ascend', });
            }}
            columns={[
                { title: '订单号', width: 128, render: (_, item) => <Button type="link" className="!un-p-0" onClick={() => void setSelected({ row: item, })}>{item.name}</Button>, },
                { title: '下单时间', width: 134, key: 'createdAt', sorter: true, sortOrder: search.reverse ? 'descend' : 'ascend',
                    sortDirections: ['descend', 'ascend', 'descend',], render: (_, item) => new Date(item.createdAt).toLocaleString(), },
                { title: '商品', render: (_, item) => <>
                    {item.lineItems.nodes.map(line => <ProductLinks key={line.id} line={line} />)}
                    {!item.lineItems.nodes.length && '—'}
                    {item.lineItems.pageInfo.hasNextPage && <Button type="link" size="small" className="!un-p-0"
                        onClick={() => void setSelected({ row: item, })}>查看全部商品</Button>}
                </>, },
                { title: '付款状态', width: 100, render: (_, item) => <Status value={item.displayFinancialStatus} />, },
                { title: '发货状态', width: 100, render: (_, item) => <Status value={item.cancelledAt ? 'CANCELLED' : item.displayFulfillmentStatus} />, },
                { title: '操作', fixed: 'right', width: 266, render: (_, item) => <Space size={6}>
                    <Button size="small" onClick={() => void setSelected({ row: item, })}>详情</Button>
                    <Button size="small" onClick={() => void setSelected({ row: item, action: 'mail', })}>AI 邮件</Button>
                    <Button size="small" onClick={() => void setSelected({ row: item, action: 'tracking', })}>设置单号</Button>
                    <Button size="small" danger onClick={() => void setSelected({ row: item, action: 'refund', })}>退款</Button>
                </Space>, },
            ]} />
        <div className="un-flex un-justify-end un-mt-16px">
            <Space>
                <Typography.Text type="secondary">第 {search.cursors.length + 1} 页 · 每页 25 条</Typography.Text>
                <Button disabled={!search.cursors.length} onClick={() => apply({ cursors: search.cursors.slice(0, -1), })}>上一页</Button>
                <Button disabled={!cursor} onClick={() => cursor && apply({ cursors: [...search.cursors, cursor,], })}>下一页</Button>
            </Space>
        </div>
        {selected && <OrderDrawer {...selected} permissions={permissions} close={() => void setSelected(null)} />}
    </>;
};

const Panel = () => {
    const refresh = useShop(state => state.refresh);
    const { data, error, refreshing, } = useRead(configured() ? scopes : null, refresh);
    const has = (scope: string) => data?.includes('read_' + scope) || data?.includes('write_' + scope);
    const canRead = has('orders');
    return <Card title={<Space wrap>Shopify 后台 <Typography.Text type="secondary">{GLOBAL_DATA.CURRENT_STORE.config.store_domain}</Typography.Text></Space>}
        extra={<Space>
            {data && <Popover title="应用授权范围" content={<Space direction="vertical">
                {rights.map(([scope, label,]) => <div key={scope}><Tag color={has(scope) ? 'green' : 'default'}>{has(scope) ? '已授权' : '未授权'}</Tag>{label}</div>)}
                <div><Tag color={data.includes('write_orders') ? 'green' : 'default'}>{data.includes('write_orders') ? '已授权' : '未授权'}</Tag>修改订单</div>
                <div><Tag color={canManageTracking(data) ? 'green' : 'default'}>{canManageTracking(data) ? '已授权' : '未授权'}</Tag>发货与物流单号</div>
            </Space>}><Button>查看权限</Button></Popover>}
            <Button loading={refreshing} onClick={refreshOrders}>刷新</Button>
        </Space>}>
        {!configured() || error || data && !canRead ?
            <Alert showIcon type="warning" message={!configured() ? '请先填写 Shopify 店铺配置' : error || '当前应用缺少 read_orders 权限，请在 Shopify 中授权后刷新'}
                action={<Link to="/Settings">打开配置</Link>} /> :
            data ? <OrderTable permissions={data} limited={!has('all_orders')} /> : '正在检查店铺权限…'}
    </Card>;
};

const ShopifyAdmin = () => {
    const revision = useShop(state => state.revision);
    const location = useLocation();
    if (location.pathname.toLowerCase() !== '/shopifyadmin') return null;
    return <div className="un-min-h-screen un-bg-gray-50 p-16">
        <Panel key={revision} />
    </div>;
};
export default ShopifyAdmin;
