import { NavLink, Outlet } from 'react-router';

/**
 * 应用布局根组件。
 *
 * 作为路由树的中间层，提供统一的布局容器。
 * 当前仅渲染 `<Outlet />`（子路由出口），预留了导航栏等扩展位置。
 * 通过 UnoCSS 原子类名控制布局样式。
 */
export const LayoutRoot = () => {

    return (
        <>
            <div className="flex un-gap-16px p-x-20 p-y-10 un-border-b un-border-gray-200 un-bg-white">
                <NavLink to="/Home" className={({ isActive, }) => isActive ? 'un-color-blue-600 un-font-bold' : 'un-color-gray-600'}>
                    商品同步
                </NavLink>
                <NavLink to="/MailAssistant" className={({ isActive, }) => isActive ? 'un-color-blue-600 un-font-bold' : 'un-color-gray-600'}>
                    邮件 AI 助手
                </NavLink>
            </div>
            <Outlet />
        </>
    );
};
