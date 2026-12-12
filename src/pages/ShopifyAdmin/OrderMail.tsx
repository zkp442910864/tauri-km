import { invoke } from '@tauri-apps/api/core';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { Alert, Button, Col, Form, Input, Modal, Row, Select, Space, Typography, message } from 'antd';
import { useStateExtend } from '@/hooks';
import { log_error } from '@/utils';
import type { Details } from '@/pages/ShopifyAdmin/orders';

interface Draft { subject: string; body: string }

type Drafts = Record<'en' | 'zh', Draft>;

const copyText = async (text: string) => {
    try {
        await writeText(text);
        void message.success('已复制');
    }
    catch {
        log_error.save_error('复制订单邮件失败');
        void message.error('复制失败，请手动复制');
    }
};

interface DraftEditorProps {
    title: string;
    draft: Draft;
    change: (draft: Draft) => void;
}

const DraftEditor = ({ title, draft, change, }: DraftEditorProps) =>
    <Col xs={24} md={12}>
        <div className="un-flex un-items-center un-justify-between un-mb-8px">
            <Typography.Text strong>{title}</Typography.Text>
            <Button size="small" disabled={!draft.body.trim() || !draft.subject.trim()}
                onClick={() => void copyText(draft.subject + '\n\n' + draft.body)}>复制主题和正文</Button>
        </div>
        <Form.Item label="主题">
            <Input aria-label={title + '主题'} value={draft.subject} onChange={e => change({ ...draft, subject: e.target.value, })}
                suffix={<Button type="link" size="small" disabled={!draft.subject.trim()}
                    onClick={() => void copyText(draft.subject)}>复制</Button>} />
        </Form.Item>
        <Form.Item label="正文" className="!un-mb-8px">
            <Input.TextArea aria-label={title + '正文'} rows={10} value={draft.body}
                onChange={e => change({ ...draft, body: e.target.value, })} />
        </Form.Item>
        <Button size="small" disabled={!draft.body.trim()} onClick={() => void copyText(draft.body)}>复制{title}正文</Button>
    </Col>
;

export const OrderMail = ({ order, close, openOrder, }: { order: Details; close: () => void; openOrder: () => void }) => {
    const refunded = order.displayFinancialStatus === 'REFUNDED' && order.refunds.some(refund =>
        refund.transactions.nodes.some(t => t.status === 'SUCCESS'));
    const partial = order.displayFinancialStatus === 'PARTIALLY_REFUNDED';
    const stock = refunded ? '缺货，退款交易已成功' : partial || order.refunds.length ? '缺货，沟通退款进度，不承诺结果' : '缺货，计划退款，尚未退款';
    const [scenario, setScenario,] = useStateExtend(stock);
    const [instruction, setInstruction,] = useStateExtend('');
    const [drafts, setDrafts,] = useStateExtend<Drafts>({
        en: { subject: 'Update on your order ' + order.name, body: '', },
        zh: { subject: '订单更新 ' + order.name, body: '', },
    });
    const [busy, setBusy,] = useStateExtend(false);
    const [error, setError,] = useStateExtend('');
    const generate = async () => {
        void setBusy(true);
        void setError('');
        try {
            const result = await invoke<Drafts>('mail_order_draft', {
                orderName: order.name, products: order.lineItems.nodes.map(line => line.name),
                scenario, instruction,
            });
            if (!result.en?.body || !result.zh?.body) throw new Error('缺少双语草稿');
            void setDrafts(result);
        }
        catch {
            log_error.save_error('生成订单邮件失败');
            void setError('生成失败，请检查配置中的 AI 模型。也可以手动编辑邮件。');
        }
        finally {
            void setBusy(false);
        }
    };
    return <Modal open title={'AI 邮件草稿 · ' + order.name} width={960} onCancel={close} maskClosable={false}
        footer={<Space>
            <Button onClick={close}>关闭</Button>
            <Button type="primary" onClick={openOrder}>打开 Shopify 订单 ↗</Button>
        </Space>}>
        <Form layout="vertical" disabled={busy}>
            <Space wrap>
                <Select className="un-w-270px" value={scenario} onChange={v => void setScenario(v)}
                    options={[stock, '询问是否愿意等待补货', '退货沟通', '自定义',].map(value => ({ value, label: value, }))} />
                <Button type="primary" loading={busy} onClick={() => void generate()}>生成中英文草稿</Button>
                <Typography.Text type="secondary">仅生成内容，不会发送邮件</Typography.Text>
            </Space>
            <Form.Item className="un-mt-12px" extra="AI 会收到订单号、商品名、场景和补充要求。请勿填写客户隐私。">
                <Input value={instruction} maxLength={500} onChange={e => void setInstruction(e.target.value)} placeholder="补充要求（选填）" />
            </Form.Item>
            {error && <Alert className="un-mb-12px" type="error" message={error} />}
            <Row gutter={[20, 16,]}>
                <DraftEditor title="英文" draft={drafts.en} change={en => void setDrafts(prev => ({ ...prev, en, }))} />
                <DraftEditor title="中文" draft={drafts.zh} change={zh => void setDrafts(prev => ({ ...prev, zh, }))} />
            </Row>
        </Form>
    </Modal>;
};
