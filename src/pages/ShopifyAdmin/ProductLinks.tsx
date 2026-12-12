import { Button, Typography } from 'antd';
import { type ProductLine } from '@/pages/ShopifyAdmin/orders';
import { openAdmin, openPage } from '@/pages/ShopifyAdmin/openPage';

export const ProductLinks = ({ line, }: { line: ProductLine }) => {
    const product = line.product;
    const url = product?.onlineStoreUrl;
    return <div className="un-py-2px">
        <div className="un-truncate" title={line.name}>{line.name}</div>
        {product ? <div className="un-flex un-gap-12px">
            {url ? <Button type="link" size="small" className="!un-p-0" onClick={() => void openPage(url)}>前台查看 ↗</Button> :
                <Typography.Text type="secondary">暂无前台链接</Typography.Text>}
            <Button type="link" size="small" className="!un-p-0" onClick={() => openAdmin(product.id, 'products')}>后台编辑 ↗</Button>
        </div> : product === null && <Typography.Text type="secondary">商品不可用</Typography.Text>}
    </div>;
};
