import { Alert, AutoComplete, Button, Checkbox, Input, InputNumber, Modal, Select, Space, Spin, Table } from 'antd';
import { useCallback, useRef } from 'react';
import { useStateExtend } from '@/hooks';
import { log_error } from '@/utils';
import { type Details, OrderError } from '@/pages/ShopifyAdmin/orders';
import { UnknownOutcome } from '@/pages/ShopifyAdmin/afterSales';
import { useRead } from '@/pages/ShopifyAdmin/useRead';
import {
    canManageTracking, prepareTracking, saveTracking, trackingOptions, type ShippingForm, type Target
} from '@/pages/ShopifyAdmin/tracking';

interface Props {
    order: Details;
    permissions: string[];
    close: () => void;
    complete: (status: string) => void;
}

const carriers = ['USPS', 'UPS', 'FedEx', 'DHL Express', 'Amazon Logistics', 'China Post', 'YunExpress',].map(value => ({ value, }));

export const TrackingModal = ({ order, permissions, close, complete, }: Props) => {
    const allowed = canManageTracking(permissions);
    const load = useCallback(() => trackingOptions(order), [order,]);
    const { data, error, } = useRead(allowed ? load : null);
    const [selected, select,] = useStateExtend('');
    const target = data?.length === 1 ? data[0] : data?.find(t => t.id === selected);
    const [busy, setBusy,] = useStateExtend(false);
    const [review, setReview,] = useStateExtend(false);
    const reason = !allowed ? '当前应用没有发货写入权限，请检查 Shopify 应用权限。' : error;
    return <Modal open title={order.name + ' · 设置单号'} width={610} maskClosable={false}
        keyboard={!busy} closable={!busy} onCancel={close} footer={null}>
        {reason ? <Alert type="warning" message={reason} /> : !data ? <Spin /> :
            <Space direction="vertical" size="middle" className="un-w-full">
                {data.length === 1 ? target?.label :
                    <Select className="un-w-full" placeholder="选择发货任务或已发货包裹" disabled={review || busy}
                        value={selected || undefined} onChange={v => void select(v)}
                        options={data.map(t => ({ value: t.id, label: t.label, }))} />}
                {target && (target.kind === 'update' && target.tracking.length > 1 ?
                    <Alert type="warning" message="此包裹有多个单号，请在 Shopify 中修改，避免覆盖其他单号。" /> :
                    <TrackingEditor key={target.id} order={order} target={target} close={close} complete={complete}
                        busy={busy} setBusy={v => void setBusy(v)} review={review} setReview={v => void setReview(v)} />)}
            </Space>}
    </Modal>;
};

interface EditorProps extends Omit<Props, 'permissions'> {
    target: Target;
    busy: boolean;
    review: boolean;
    setBusy: (value: boolean) => void;
    setReview: (value: boolean) => void;
}

const TrackingEditor = ({ order, target, close, complete, busy, setBusy, review, setReview, }: EditorProps) => {
    const current = target.kind === 'update' ? target.tracking[0] : undefined;
    const [form, setForm,] = useStateExtend<ShippingForm>({
        company: current?.company ?? '', number: current?.number ?? '', url: current?.url ?? '', notify: false,
        quantities: target.kind === 'create' ? Object.fromEntries(target.items.map(i => [i.id, i.max,])) : {},
    });
    const [failure, setFailure,] = useStateExtend('');
    const lock = useRef(false);
    const change = (patch: Partial<ShippingForm>) => {
        void setFailure('');
        void setForm(prev => ({ ...prev, ...patch, }));
    };
    const proceed = async () => {
        if (lock.current) return;
        lock.current = true;
        try {
            if (!review) {
                prepareTracking(target, form);
                setReview(true);
                return;
            }
            setBusy(true);
            complete(await saveTracking(order, target, form));
        }
        catch (e) {
            if (e instanceof UnknownOutcome) {
                complete(e.message);
                return;
            }
            if (!(e instanceof OrderError)) log_error.save_error('设置快递单号异常');
            void setFailure(e instanceof OrderError ? e.message : '操作失败，请核对 Shopify 订单状态');
            setReview(false);
        }
        finally {
            lock.current = false;
            setBusy(false);
        }
    };
    const creating = target.kind === 'create';
    return <Space direction="vertical" size="middle" className="un-w-full">
        <Alert showIcon type={creating ? 'warning' : 'info'} message={creating ?
            '确认后会将以下数量标记为已发货。暂不发货的商品请填 0。' : '仅更新此包裹的物流信息，不会重复发货。'} />
        {creating && <Table size="small" rowKey="id" pagination={false} dataSource={target.items} columns={[
            { title: '商品', dataIndex: 'name', },
            { title: '待发', dataIndex: 'max', width: 64, },
            { title: '本次发货', width: 115, render: (_, item) => review ? form.quantities[item.id] :
                <InputNumber min={0} max={item.max} precision={0} value={form.quantities[item.id]}
                    onChange={v => change({ quantities: { ...form.quantities, [item.id]: v ?? 0, }, })} />, },
        ]} />}
        {review ? <div className="un-break-all">
            <div>快递公司 · {form.company.trim() || '自动识别'}</div>
            <div>快递单号 · <strong>{form.number.trim()}</strong></div>
            {form.url.trim() && <div>查询链接 · {form.url.trim()}</div>}
            <div>{form.notify ? 'Shopify 将通知客户' : '不通知客户'}</div>
        </div> : <>
            <AutoComplete className="un-w-full" options={carriers} placeholder="快递公司（可选，可直接输入）"
                value={form.company} onChange={company => change({ company, url: '', })} />
            <Input placeholder="快递单号（必填）" value={form.number} onChange={e => change({ number: e.target.value, url: '', })} />
            <Input placeholder="物流查询链接（可选，https://）" value={form.url} onChange={e => change({ url: e.target.value, })} />
            <Checkbox checked={form.notify} onChange={e => change({ notify: e.target.checked, })}>由 Shopify 通知客户</Checkbox>
        </>}
        {failure && <Alert type="error" message={failure} />}
        <div className="un-flex un-justify-end un-gap-8px">
            <Button disabled={busy} onClick={close}>取消</Button>
            {review && <Button disabled={busy} onClick={() => setReview(false)}>返回修改</Button>}
            <Button type="primary" loading={busy} disabled={!form.number.trim()} onClick={() => void proceed()}>
                {!review ? '核对物流信息' : creating ? '确认发货并设置单号' : '确认更新单号'}
            </Button>
        </div>
    </Space>;
};
