import { shopify_admin_api } from '@/pages/Home/modules/shopify_admin_api';
import { GLOBAL_DATA } from '@/pages/Home/modules/global_data';

interface Money { shopMoney: { amount: string; currencyCode: string } }
interface Page<T> { nodes: T[]; pageInfo: { endCursor: string | null; hasNextPage: boolean } }
export interface ProductLine {
    id: string;
    name: string;
    product?: { id: string; onlineStoreUrl: string | null } | null;
}
interface Line extends ProductLine {
    sku: string | null;
    quantity: number;
    refundableQuantity: number;
    originalUnitPriceSet: Money;
}
interface Summary {
    id: string;
    name: string;
    createdAt: string;
    cancelledAt: string | null;
    displayFinancialStatus: string | null;
    displayFulfillmentStatus: string;
}
export interface Order extends Summary {
    lineItems: Page<ProductLine>;
}
export interface Details extends Summary {
    currentTotalPriceSet: Money;
    customer?: { displayName: string } | null;

    updatedAt: string;
    refundable: boolean;
    refunds: { id: string; createdAt: string; totalRefundedSet: Money; transactions: { nodes: { status: string }[] } }[];
    email?: string | null;
    phone?: string | null;
    shippingAddress?: { formatted: string[]; phone: string | null; name: string | null } | null;
    lineItems: Page<Line>;
    currentSubtotalPriceSet: Money;
    totalShippingPriceSet: Money;
    currentTotalTaxSet: Money;
    totalReceivedSet: Money;
    totalRefundedSet: Money;
    fulfillments: { id: string; status: string; trackingInfo: { company: string | null; number: string | null }[] }[];
}

export const money = (value: Money) => value.shopMoney.currencyCode + ' ' + value.shopMoney.amount;
export const configured = () => {
    const { store_domain, client_id, client_secret, access_token, api_version, } = GLOBAL_DATA.CURRENT_STORE.config;
    const auth = client_id || client_secret ? client_id && client_secret : access_token;
    return Boolean(store_domain && auth && api_version);
};

export const filters = {
    全部: '',
    待发货: 'status:open (fulfillment_status:unfulfilled OR fulfillment_status:partial) -financial_status:refunded -financial_status:voided',
    已发货: 'fulfillment_status:fulfilled',
    部分退款: 'financial_status:partially_refunded',
    已退款: 'financial_status:refunded',
    已取消: 'status:cancelled',
};
export interface Search {
    tab: keyof typeof filters;
    field: 'name' | 'email' | 'sku' | 'customer';
    term: string;
    dates: string[];
    reverse: boolean;
    cursors: string[];
}

export const buildQuery = ({ tab, field, term, dates, }: Search) => {
    const value = term.trim().replace(/[\\":()]/g, '\\$&');
    const prefix = field === 'customer' ? '' : field + ':';
    return [
        filters[tab], value && prefix + '"' + value + '"',
        dates[0] && 'created_at:>=\'' + dates[0] + '\'',
        dates[1] && 'created_at:<\'' + dates[1] + '\'',
    ].filter(Boolean).join(' ');
};

interface Result<T> {
    data?: T;
    errors?: { extensions?: { code?: string }; path?: (string | number)[] }[];
    extensions?: { search?: { warnings?: unknown[] }[] };
}
export class OrderError extends Error {}

export async function read<T>(query: string, variables?: Record<string, unknown>) {
    const response = await shopify_admin_api.get_data<Result<T>>(query, variables).catch((error: unknown) => {
        const status = String(error);
        if (status.startsWith('Shopify 授权')) throw new OrderError(status);
        if (/HTTP 40[13]/.test(status)) throw new OrderError('访问被拒绝，请检查店铺令牌和应用权限');
        if (status.includes('HTTP 429')) throw new OrderError('请求过于频繁，请稍后重试');
        throw new OrderError('无法连接 Shopify，请检查网络、店铺域名及 API 版本');
    });
    if (response?.extensions?.search?.some(item => item.warnings?.length)) throw new OrderError('当前 API 不支持此搜索条件，请修改筛选');
    const errors = response?.errors ?? [];
    const restricted = errors.length > 0 && errors.every(item =>
        item.extensions?.code === 'ACCESS_DENIED' && item.path?.some(key => ['customer', 'email', 'phone', 'shippingAddress',].includes(String(key))));
    if (!response?.data || errors.length && !restricted) {
        if (errors.some(e => e.extensions?.code === 'ACCESS_DENIED')) throw new OrderError('访问受限，请检查订单和客户数据权限');
        if (errors.some(e => e.extensions?.code === 'THROTTLED')) throw new OrderError('Shopify 限流，请稍后刷新');
        throw new OrderError('Shopify 查询失败，请检查 API 版本及应用权限');
    }
    return { data: response.data, restricted, };
}

export const scopes = async () => {
    const { data, } = await read<{ currentAppInstallation: { accessScopes: { handle: string }[] } }>(
        'query { currentAppInstallation { accessScopes { handle } } }'
    );
    return data.currentAppInstallation.accessScopes.map(scope => scope.handle);
};

export const pending = async () => {
    const { data, } = await read<{ ordersCount: { count: number; precision: string } }>(
        'query Pending($q:String!) { ordersCount(query:$q) { count precision } }', { q: filters.待发货, }
    );
    return data.ordersCount.count + (data.ordersCount.precision === 'EXACT' ? '' : '+');
};

const price = '{ shopMoney { amount currencyCode } }';
const summary = `
    id name createdAt cancelledAt displayFinancialStatus displayFulfillmentStatus

`;
export const canReadProducts = (permissions: string[]) =>
    permissions.includes('read_products') || permissions.includes('write_products');
const productFields = (allowed: boolean) => allowed ? 'product { id onlineStoreUrl }' : '';
export const orders = async (search: Search, allowed: boolean) => {
    const { data, } = await read<{ orders: Page<Order> }>(`
        query Orders($q:String!, $cursor:String, $reverse:Boolean!) {
            orders(first:25, after:$cursor, query:$q, sortKey:CREATED_AT, reverse:$reverse) {
                nodes {
                    ${summary}
                    lineItems(first:3) {
                        nodes { id name ${productFields(allowed)} }
                        pageInfo { endCursor hasNextPage }
                    }
                }
                pageInfo { endCursor hasNextPage }
            }
        }`, { q: buildQuery(search), cursor: search.cursors.at(-1) ?? null, reverse: search.reverse, });
    return data.orders;
};

export const details = async (id: string, allowed: boolean) => {
    const lines = `lineItems(first:100, after:$after) {
    nodes { id name ${productFields(allowed)} sku quantity refundableQuantity originalUnitPriceSet ${price} }
    pageInfo { endCursor hasNextPage }
}`;
    const { data, restricted, } = await read<{ order: Details | null }>(`
        query OrderDetails($id:ID!, $after:String) {
            order(id:$id) {
                ${summary} updatedAt refundable currentTotalPriceSet ${price} customer { displayName }
                refunds(first:100) { id createdAt totalRefundedSet ${price} transactions(first:20) { nodes { status } } }
                email phone shippingAddress { formatted phone name }
                currentSubtotalPriceSet ${price} totalShippingPriceSet ${price}
                currentTotalTaxSet ${price} totalReceivedSet ${price} totalRefundedSet ${price}
                fulfillments { id status trackingInfo { company number } }
                ${lines}
            }
        }`, { id, });
    const order = data.order;
    if (!order) throw new OrderError('订单不存在或已超出可访问范围');
    let page = order.lineItems.pageInfo;
    while (page.hasNextPage) {
        const after = page.endCursor;
        if (!after) throw new OrderError('商品分页信息缺失');
        const next = await read<{ order: { lineItems: Page<Line> } }>(
            `query MoreLines($id:ID!, $after:String) { order(id:$id) { ${lines} } }`, { id, after, });
        order.lineItems.nodes.push(...next.data.order.lineItems.nodes);
        page = next.data.order.lineItems.pageInfo;
    }
    return { order, restricted, };
};
