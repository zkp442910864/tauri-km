import { NavLink, Outlet } from 'react-router';
import { Badge } from 'antd';
import { useEffect } from 'react';
import { useStateExtend } from '@/hooks';
import { useShop } from '@/store/shop';
import { configured, pending } from '@/pages/ShopifyAdmin/orders';
import { log_error } from '@/utils';

const links = [
    ['/Home', '商品同步',], ['/MailAssistant', '邮件 AI 助手',],
    ['/ShopifyAdmin', 'Shopify 后台',], ['/Settings', '配置',],
];

const PendingBadge = () => {
    const { revision, refresh, } = useShop();
    const [count, setCount,] = useStateExtend('');
    useEffect(() => {
        let active = true;
        void setCount('');
        if (!configured()) return;
        const sync = async () => {
            try {
                const value = await pending();
                if (active) void setCount(value);
            }
            catch {
                if (active) {
                    log_error.save_error('待发货数量读取失败');
                    void setCount('!');
                }
            }
        };
        void Promise.resolve().then(() => active ? sync() : undefined);
        const timer = setInterval(() => void sync(), 300000);
        return () => {
            active = false;
            clearInterval(timer);
        };
    }, [revision, refresh, setCount,]);
    return count && count !== '0' ? <Badge className="un-ml-6px" size="small" count={count} title={count === '!' ? '待发货数量读取失败，请检查订单权限' : '待发货'} /> : null;
};

export const LayoutRoot = () =>
    <>
        <nav className="un-flex un-items-center un-gap-20px p-x-20 p-y-10 un-border-b un-border-gray-200 un-bg-white">
            {links.map(([path, label,]) => <NavLink key={path} to={path}
                className={({ isActive, }) => isActive ? 'un-color-blue-600 un-font-bold' : 'un-color-gray-600'}>
                {label}{path === '/ShopifyAdmin' && <PendingBadge />}
            </NavLink>)}
        </nav>
        <Outlet />
    </>
;
