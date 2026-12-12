import { shopify_admin_api } from '@/pages/Home/modules/shopify_admin_api';
import { OrderError, read, type Details } from '@/pages/ShopifyAdmin/orders';
import { UnknownOutcome } from '@/pages/ShopifyAdmin/afterSales';

interface Tracking { company: string | null; number: string | null; url: string | null }
interface Package { id: string; name: string; status: string; trackingInfo: Tracking[] }
interface Connection<T> { nodes: T[]; pageInfo: { hasNextPage: boolean } }
interface Task {
    id: string;
    assignedLocation: { name: string };
    supportedActions: { action: string }[];
    lineItems: Connection<{ id: string; remainingQuantity: number; lineItem: { name: string } }>;
}
interface Snapshot {
    updatedAt: string;
    cancelledAt: string | null;
    displayFinancialStatus: string | null;
    fulfillments: Package[];
    fulfillmentOrders: Connection<Task>;
}
export type Target =
    | { kind: 'create'; id: string; label: string; items: { id: string; name: string; max: number }[] }
    | { kind: 'update'; id: string; label: string; tracking: Tracking[] };

export const canManageTracking = (permissions: string[]) =>
    permissions.some(scope => /^write_(assigned|merchant_managed|third_party)_fulfillment_orders$/.test(scope));

export async function trackingOptions(order: Details): Promise<Target[]> {
    const { data, } = await read<{ order: Snapshot }>(`
        query ShippingOptions($id:ID!) {
            order(id:$id) {
                updatedAt cancelledAt displayFinancialStatus
                fulfillments { id name status trackingInfo { company number url } }
                fulfillmentOrders(first:10) {
                    pageInfo { hasNextPage }
                    nodes {
                        id assignedLocation { name } supportedActions { action }
                        lineItems(first:50) {
                            pageInfo { hasNextPage }
                            nodes { id remainingQuantity lineItem { name } }
                        }
                    }
                }
            }
        }`, { id: order.id, });
    const snapshot = data.order;
    if (!snapshot || snapshot.updatedAt !== order.updatedAt) throw new OrderError('订单已变化，请刷新订单后重试');
    if (snapshot.cancelledAt || ['REFUNDED', 'VOIDED',].includes(snapshot.displayFinancialStatus ?? '')) {
        throw new OrderError('已取消、全额退款或已作废的订单不能设置单号');
    }
    const options: Target[] = [];
    const tasks = snapshot.fulfillmentOrders;
    if (tasks.pageInfo.hasNextPage || tasks.nodes.some(task => task.lineItems.pageInfo.hasNextPage)) {
        throw new OrderError('包裹或商品较多，请打开 Shopify 订单处理');
    }
    for (const task of tasks.nodes) {
        if (!task.supportedActions.some(a => a.action === 'CREATE_FULFILLMENT')) continue;
        const items = task.lineItems.nodes.filter(i => i.remainingQuantity > 0).map(i =>
            ({ id: i.id, name: i.lineItem.name, max: i.remainingQuantity, }));
        if (items.length) options.push({
            id: task.id, kind: 'create', items,
            label: '新发货 · ' + task.assignedLocation.name + ' · ' + items[0].name,
        });
    }
    for (const pkg of snapshot.fulfillments) {
        if (pkg.status !== 'SUCCESS') continue;
        options.push({
            kind: 'update', id: pkg.id, tracking: pkg.trackingInfo,
            label: '已发货 · ' + pkg.name + ' · ' + (pkg.trackingInfo.map(t => t.number).filter(Boolean).join(', ') || '暂无单号'),
        });
    }
    if (!options.length) throw new OrderError('没有可发货任务或可修改的包裹，请检查订单状态和发货权限');
    return options;
}

export interface ShippingForm {
    company: string;
    number: string;
    url: string;
    notify: boolean;
    quantities: Record<string, number>;
}

export function prepareTracking(target: Target, form: ShippingForm) {
    const number = form.number.trim();
    const company = form.company.trim();
    const url = form.url.trim();
    if (!number || /[\s,，]/.test(number)) throw new OrderError('请输入一个有效的快递单号');
    if (url) {
        try {
            const link = new URL(url);
            if (link.protocol !== 'https:' || link.username || link.password) throw new Error();
        }
        catch {
            throw new OrderError('请填写有效的 HTTPS 物流查询链接或留空');
        }
    }
    const trackingInfo = { number, company: company || undefined, url: url || undefined, };
    if (target.kind === 'update') {
        if (target.tracking.length > 1) throw new OrderError('此包裹包含多个单号，请在 Shopify 中修改，避免覆盖其他单号');
        return { id: target.id, trackingInfo, notify: form.notify, };
    }
    const lines = target.items.flatMap(item => {
        const quantity = form.quantities[item.id] ?? 0;
        if (!Number.isInteger(quantity) || quantity < 0 || quantity > item.max) throw new OrderError('发货数量超出可发范围');
        return quantity ? [{ id: item.id, quantity, },] : [];
    });
    if (!lines.length) throw new OrderError('请至少选择一件待发货商品');
    return { fulfillment: {
        trackingInfo, notifyCustomer: form.notify,
        lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: target.id, fulfillmentOrderLineItems: lines, },],
    }, };
}

const fields = 'fulfillment { id status trackingInfo { number } } userErrors { message }';
const create = `mutation Ship($fulfillment:FulfillmentInput!) {
    action:fulfillmentCreate(fulfillment:$fulfillment) { ${fields} }
}`;
const update = `mutation UpdateTracking($id:ID!, $trackingInfo:FulfillmentTrackingInput!, $notify:Boolean!) {
    action:fulfillmentTrackingInfoUpdate(fulfillmentId:$id, trackingInfoInput:$trackingInfo, notifyCustomer:$notify) { ${fields} }
}`;
interface Result {
    data?: { action?: { fulfillment?: Package; userErrors: { message: string }[] } };
    errors?: { extensions?: { code?: string } }[];
}

export async function saveTracking(order: Details, target: Target, form: ShippingForm) {
    const variables = prepareTracking(target, form);
    const latest = (await trackingOptions(order)).find(item => item.id === target.id);
    if (JSON.stringify(latest) !== JSON.stringify(target)) throw new OrderError('发货任务或包裹已变化，请刷新订单后重试');
    const unknown = new UnknownOutcome('物流提交结果未确认，请在 Shopify 中核对，勿重复提交');
    const response = await shopify_admin_api.get_data<Result>(target.kind === 'create' ? create : update, variables)
        .catch(() => {
            throw unknown;
        });
    const action = response?.data?.action;
    if (response?.errors?.some(e => e.extensions?.code === 'ACCESS_DENIED')) throw new OrderError('没有发货权限，请检查应用和员工权限');
    if (action?.userErrors?.length) throw new OrderError(action.userErrors.map(e => e.message).join(' · '));
    const pkg = action?.fulfillment;
    if (!pkg?.id || pkg.status !== 'SUCCESS' || !pkg.trackingInfo?.some(t => t.number === form.number.trim())) throw unknown;
    return target.kind === 'create' ? '发货成功，已设置快递单号' : '快递单号更新成功';
}
