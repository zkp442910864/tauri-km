import { shopify_admin_api } from '@/pages/Home/modules/shopify_admin_api';
import { OrderError, read, type Details } from '@/pages/ShopifyAdmin/orders';

export type Quantities = Record<string, number>;
export interface Item { id: string; name: string; max: number }
interface Page<T> { nodes: T[]; pageInfo: { hasNextPage: boolean } }
interface Amount { amount: string; currencyCode: string }
interface Transaction {
    gateway: string;
    parentTransaction: { id: string } | null;
    amountSet: { presentmentMoney: Amount };
}
interface Quote {
    refundLineItems: { lineItem: { id: string }; quantity: number }[];
    amountSet: { presentmentMoney: Amount };
    suggestedTransactions: Transaction[];
}

const selected = (items: Item[], quantities: Quantities) => items.flatMap(item => {
    const quantity = quantities[item.id] ?? 0;
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > item.max) {
        throw new OrderError('数量已超出可操作范围，请重新选择');
    }
    return quantity ? [{ id: item.id, quantity, },] : [];
});

export const refundItems = (order: Details) => order.lineItems.nodes
    .filter(line => line.refundableQuantity > 0)
    .map(line => ({ id: line.id, name: line.name, max: line.refundableQuantity, }));

// 金额只使用 Shopify 返回的支付币种字符串，按十进制精确核对各笔退款合计。
const units = (amount: string) => {
    if (!/^\d+(\.\d{1,9})?$/.test(amount)) throw new OrderError('退款金额格式异常');
    const [whole, part = '',] = amount.split('.');
    return BigInt(whole + part.padEnd(9, '0'));
};

export async function quoteRefund(order: Details, quantities: Quantities, shipping: boolean) {
    const lines = selected(refundItems(order), quantities).map(({ id, quantity, }) =>
        ({ lineItemId: id, quantity, restockType: 'NO_RESTOCK', }));
    if (!lines.length && !shipping) throw new OrderError('请选择退款商品或运费');
    const { data, } = await read<{ order: { updatedAt: string; refundable: boolean; suggestedRefund: Quote } }>(`
        query Estimate($id:ID!, $lines:[RefundLineItemInput!]!, $shipping:Boolean!) {
            order(id:$id) { updatedAt refundable
                suggestedRefund(refundLineItems:$lines, refundShipping:$shipping) {
                    amountSet { presentmentMoney { amount currencyCode } }
                    refundLineItems { lineItem { id } quantity }
                    suggestedTransactions { gateway parentTransaction { id }
                        amountSet { presentmentMoney { amount currencyCode } }
                    }
                }
            }
        }`, { id: order.id, lines, shipping, });
    if (!data.order?.refundable || data.order.updatedAt !== order.updatedAt) throw new OrderError('订单已变化或不可退款，请刷新详情');
    const quote = data.order.suggestedRefund;
    const total = quote?.amountSet.presentmentMoney;
    if (!total || units(total.amount) <= 0) throw new OrderError('本次可退金额为零');
    if (quote.refundLineItems.length !== lines.length || lines.some(line =>
        !quote.refundLineItems.some(item => item.lineItem.id === line.lineItemId && item.quantity === line.quantity))) {
        throw new OrderError('预估商品与选择不一致，请在 Shopify 中核对');
    }
    const transactions = quote.suggestedTransactions.map(tx => {
        const value = tx.amountSet.presentmentMoney;
        if (!tx.parentTransaction || !tx.gateway || value.currencyCode !== total.currencyCode || units(value.amount) <= 0) {
            throw new OrderError('原支付交易或币种异常，请在 Shopify 中核对');
        }
        return { orderId: order.id, parentId: tx.parentTransaction.id, gateway: tx.gateway, kind: 'REFUND', amount: value.amount, };
    });
    if (transactions.reduce((sum, tx) => sum + units(tx.amount), BigInt(0)) !== units(total.amount)) {
        throw new OrderError('原路可退金额与预计退款不一致，请在 Shopify 中核对');
    }
    return { total, input: {
        orderId: order.id, refundLineItems: lines, currency: total.currencyCode, transactions,
        shipping: shipping ? { fullRefund: true, } : undefined,
    }, };
}

interface Payload {
    userErrors: { message: string }[];
    refund?: { id: string; transactions: Page<{ status: string }> };
}
export class UnknownOutcome extends OrderError {}
async function submit(query: string, variables: Record<string, unknown>) {
    const unknown = new UnknownOutcome('提交结果未确认，请到 Shopify 核对记录，勿重复提交');
    const result = await shopify_admin_api.get_data<{ data?: { action?: Payload } }>(query, variables).catch(() => {
        throw unknown;
    });
    const action = result?.data?.action;
    if (action?.userErrors?.length) throw new OrderError(action.userErrors.map(e => e.message).join(' · '));
    if (!action?.refund?.id) throw unknown;
    return action;
}

export async function issueRefund(order: Details, quantities: Quantities, shipping: boolean,
    preview: Awaited<ReturnType<typeof quoteRefund>>, note: string, notify: boolean) {
    const fresh = await quoteRefund(order, quantities, shipping);
    if (JSON.stringify(fresh) !== JSON.stringify(preview)) throw new OrderError('退款金额或支付渠道已变化，请重新核算');
    // 同一订单版本和退款明细重复打开时仍使用同一幂等键。
    const bytes = new TextEncoder().encode(JSON.stringify([order.id, order.updatedAt, fresh.input,]));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const key = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    const result = await submit(`mutation Refund($input:RefundInput!, $key:String!) {
        action:refundCreate(input:$input) @idempotent(key:$key) {
            refund { id transactions(first:100) { nodes { status } pageInfo { hasNextPage } } }
            userErrors { message }
        }
    }`, { input: { ...fresh.input, note, notify, }, key, });
    const tx = result.refund?.transactions;
    if (tx?.nodes.some(t => ['FAILURE', 'ERROR',].includes(t.status))) {
        throw new UnknownOutcome('退款记录已创建，但存在失败的支付交易，请到 Shopify 核对');
    }
    return tx && !tx.pageInfo.hasNextPage && tx.nodes.length === fresh.input.transactions.length && tx.nodes.every(t => t.status === 'SUCCESS') ?
        '原路退款交易成功' : '已提交退款，交易结果待核对';
}
