import { Button, Card, Collapse, Form, Input, InputNumber, Space, Switch, Tag, Typography } from 'antd';
import { useStateExtend } from '@/hooks';
import { useEffect, useRef } from 'react';
import type { MailAssistantConfig } from '@shared/mail/types';
import * as api from '../modules/api';

interface AiConfigPanelProps {
    config: MailAssistantConfig;
    onSave: (config: MailAssistantConfig) => Promise<void>;
    onNotify: (message: string, error?: boolean) => void;
}

const format_selectors = (selectors: Record<string, string>) =>
    Object.entries(selectors).map(([key, value,]) => `${key}=${value}`).join('\n');

const parse_selectors = (raw: string): Record<string, string> =>
    Object.fromEntries(
        raw
            .split('\n')
            .map((line) => line.split('='))
            .filter((item) => item[0]?.trim() && item[1])
            .map(([key, ...rest]) => [key.trim(), rest.join('=').trim(),])
    );

export const AiConfigPanel = ({ config, onSave, onNotify, }: AiConfigPanelProps) => {
    const [, update,] = useStateExtend({});
    const { current: state, } = useRef({
        draft: config,
        system_senders_text: config.system_senders.join(', '),
        selectors_text: format_selectors(config.selectors),
        dirty: false,
        saving: false,
        testing: false,
    });

    useEffect(() => {
        if (!state.dirty) {
            state.draft = config;
            state.system_senders_text = config.system_senders.join(', ');
            state.selectors_text = format_selectors(config.selectors);
            void update({});
        }
    }, [config, state, update,]);

    const build_next = (): MailAssistantConfig => ({
        ...config,
        ai: { ...state.draft.ai, },
        bridge: { ...state.draft.bridge, },
        cft_path: state.draft.cft_path,
        system_senders: state.system_senders_text.split(/[,，]/).map((item) => item.trim()).filter(Boolean),
        selectors: parse_selectors(state.selectors_text),
    });

    const patch_ai = (patch: Partial<MailAssistantConfig['ai']>) => {
        state.draft = { ...state.draft, ai: { ...state.draft.ai, ...patch, }, };
        state.dirty = true;
        void update({});
    };

    const patch_draft = (patch: Partial<MailAssistantConfig>) => {
        state.draft = { ...state.draft, ...patch, };
        state.dirty = true;
        void update({});
    };

    const save = async () => {
        state.saving = true;
        void update({});
        try {
            await onSave(build_next());
            state.dirty = false;
            onNotify('配置已保存');
        }
        catch (error) {
            onNotify(String(error), true);
        }
        finally {
            state.saving = false;
            void update({});
        }
    };

    const test = async () => {
        state.testing = true;
        void update({});
        try {
            await api.run_logged('AI 连通性测试', async () => {
                if (state.dirty) {
                    await onSave(build_next());
                    state.dirty = false;
                }
                const result = await api.test_ai();
                onNotify(`连通性正常：${result.model}`);
            });
        }
        catch (error) {
            onNotify(String(error), true);
        }
        finally {
            state.testing = false;
            void update({});
        }
    };

    const reset = () => {
        state.draft = config;
        state.system_senders_text = config.system_senders.join(', ');
        state.selectors_text = format_selectors(config.selectors);
        state.dirty = false;
        void update({});
    };

    return (
        <Card
            title={
                <Space>
                    <span>AI 模型配置</span>
                    {state.dirty && <Tag color="warning">有未保存更改</Tag>}
                </Space>
            }
            extra={
                <Space>
                    {state.dirty && <Button onClick={reset}>放弃修改</Button>}
                    <Button loading={state.testing} onClick={() => void test()}>测试连通性</Button>
                    <Button type="primary" loading={state.saving} disabled={!state.dirty} onClick={() => void save()}>保存配置</Button>
                </Space>
            }
        >
            <Typography.Paragraph type="secondary">
                API Key 仅保存在本地 Rust 端配置，前端只展示掩码；修改完成后请点击「保存配置」。
            </Typography.Paragraph>
            <Form layout="vertical" className="un-max-w-720px">
                <Form.Item label="API Base URL">
                    <Input
                        placeholder="https://api.openai.com/v1"
                        value={state.draft.ai.base_url}
                        onChange={(e) => patch_ai({ base_url: e.target.value, })}
                    />
                </Form.Item>
                <Form.Item label="API Key">
                    <Input.Password
                        value={state.draft.ai.api_key}
                        placeholder="留空或保持掩码表示不修改"
                        onChange={(e) => patch_ai({ api_key: e.target.value, })}
                    />
                </Form.Item>
                <Form.Item label="模型名称">
                    <Input
                        placeholder="gpt-4o-mini"
                        value={state.draft.ai.model}
                        onChange={(e) => patch_ai({ model: e.target.value, })}
                    />
                </Form.Item>
                <Space className="un-w-100%" size="large" wrap>
                    <Form.Item label="超时 (ms)">
                        <InputNumber min={1000} step={5000} value={state.draft.ai.timeout_ms} onChange={(value) => patch_ai({ timeout_ms: value ?? 60000, })} />
                    </Form.Item>
                    <Form.Item label="温度">
                        <InputNumber min={0} max={2} step={0.1} value={state.draft.ai.temperature} onChange={(value) => patch_ai({ temperature: value ?? 0.3, })} />
                    </Form.Item>
                    <Form.Item label="JSON 模式">
                        <Switch checked={state.draft.ai.json_mode} onChange={(json_mode) => patch_ai({ json_mode, })} />
                    </Form.Item>
                </Space>
                <Collapse
                    className="m-t-8"
                    items={[
                        {
                            key: 'advanced',
                            label: '高级设置（Bridge 端口、CfT 路径、系统代发地址与 DOM 选择器）',
                            children:
                                <div>
                                    <Form.Item label="Bridge 本地端口（修改后需重启 Bridge）">
                                        <InputNumber
                                            min={1024}
                                            max={65535}
                                            value={state.draft.bridge.port}
                                            onChange={(port) => patch_draft({ bridge: { port: port ?? 17800, }, })}
                                        />
                                    </Form.Item>
                                    <Form.Item label="全局 Chrome for Testing 路径">
                                        <Input
                                            placeholder="留空则自动使用内置或已下载的 CfT"
                                            value={state.draft.cft_path}
                                            onChange={(e) => patch_draft({ cft_path: e.target.value, })}
                                        />
                                    </Form.Item>
                                    <Form.Item label="系统代发地址（逗号分隔）">
                                        <Input
                                            placeholder="mailer@shopify.com"
                                            value={state.system_senders_text}
                                            onChange={(e) => {
                                                state.system_senders_text = e.target.value;
                                                state.dirty = true;
                                                void update({});
                                            }}
                                        />
                                    </Form.Item>
                                    <Form.Item label="DOM 选择器覆盖（每行 key=value）" className="!m-b-0">
                                        <Input.TextArea
                                            rows={4}
                                            placeholder={'subject=[data-testid="subject-with-tags"]\nbody=iframe.e_iframe'}
                                            value={state.selectors_text}
                                            onChange={(e) => {
                                                state.selectors_text = e.target.value;
                                                state.dirty = true;
                                                void update({});
                                            }}
                                        />
                                    </Form.Item>
                                </div>
                            ,
                        },
                    ]}
                />
            </Form>
        </Card>
    );
};
