import { useEffect } from 'react';
import { useStateExtend } from '@/hooks';
import { log_error } from '@/utils';
import { OrderError } from '@/pages/ShopifyAdmin/orders';

export function useRead<T>(load: (() => Promise<T>) | null, refresh = 0): { data?: T; error?: string; refreshing?: boolean } {
    type Result = { refresh?: number; load?: () => Promise<T>; data?: T; error?: string };
    const [result, setResult,] = useStateExtend<Result>({});
    useEffect(() => {
        if (!load) return;
        let active = true;
        void Promise.resolve().then(() => active ? load() : undefined).then(data => {
            if (active) void setResult({ refresh, load, data, });
        }).catch((e: unknown) => {
            if (!active) return;
            const error = e instanceof OrderError ? e.message : '订单数据异常，请重试';
            log_error.save_error(error);
            void setResult({ refresh, load, error, });
        });
        return () => {
            active = false;
        };
    }, [load, refresh, setResult,]);
    if (!load || result.load !== load) return {};
    return { ...result, refreshing: refresh !== result.refresh, };
}
