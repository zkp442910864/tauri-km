import { Alert, Button, Card, Spin, Tabs, message } from 'antd';
import { useCallback, useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router';
import type { MailAssistantConfig } from '@shared/mail/types';
import { useStateExtend } from '@/hooks';
import { TencentSettings } from '@/pages/Settings/TencentSettings';
import { ConfigEditor } from '@/pages/Home/components/ConfigEditor';
import { AiConfigPanel } from '@/pages/MailAssistant/components/AiConfigPanel';
import * as api from '@/pages/MailAssistant/modules/api';
import { useMailEvents } from '@/pages/MailAssistant/modules/useMailEvents';
import { log_error } from '@/utils';

const ignore = () => undefined;

const MailSettings = ({ panel: Panel, }: { panel: typeof AiConfigPanel }) => {
    const [config, setConfig,] = useStateExtend<MailAssistantConfig | null | undefined>(undefined);
    const request = useRef(0);
    const refresh = useCallback(() => {
        const id = ++request.current;
        void api.get_config().catch(() => {
            log_error.save_error('读取邮件配置失败');
            return null;
        }).then(result => {
            if (id === request.current) void setConfig(result);
        });
    }, [setConfig,]);
    useMailEvents(refresh, ignore);
    useEffect(refresh, [refresh,]);
    if (config === undefined) return <Spin />;
    if (!config) return <Alert type="error" message="读取邮件配置失败" action={<Button onClick={refresh}>重试</Button>} />;
    return <Panel config={config} onSave={async next => {
        const saved = await api.run_logged('保存邮件配置', () => api.save_config(next));
        request.current++;
        void setConfig(saved);
    }} onNotify={(content, error) => void message.open({ type: error ? 'error' : 'success', content, })} />;
};

const Settings = () => {
    const [params, change,] = useSearchParams();
    const tab = params.get('tab');
    return <div className="un-bg-gray-50 un-min-h-screen p-16">
        <Card className="un-max-w-1160px un-mx-auto" title="配置">
            <Tabs activeKey={tab === 'ai' || tab === 'tencent' ? tab : 'shop'}
                onChange={tab => change({ tab, }, { replace: true, })}
                items={[
                    { key: 'shop', label: '店铺与商品同步', children: <ConfigEditor />, },
                    { key: 'ai', label: 'AI 与高级配置', children: <MailSettings panel={AiConfigPanel} />, },
                    { key: 'tencent', label: '腾讯文档', children: <MailSettings panel={TencentSettings} />, },
                ]} />
        </Card>
    </div>;
};
export default Settings;
