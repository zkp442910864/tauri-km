import { listen } from '@tauri-apps/api/event';
import { useEffect } from 'react';

export const useMailEvents = (onConfig: () => void, onRecords: () => void, onQueue?: () => void) => {
    useEffect(() => {
        let disposed = false;
        let unlisten_config: (() => void) | undefined;
        let unlisten_records: (() => void) | undefined;
        let unlisten_queue: (() => void) | undefined;
        void listen('mail://config-changed', onConfig).then((fn) => {
            if (disposed) {
                fn();
            }
            else {
                unlisten_config = fn;
            }
        });
        void listen('mail://records-changed', onRecords).then((fn) => {
            if (disposed) {
                fn();
            }
            else {
                unlisten_records = fn;
            }
        });
        if (onQueue) {
            void listen('mail://queue-changed', onQueue).then((fn) => {
                if (disposed) {
                    fn();
                }
                else {
                    unlisten_queue = fn;
                }
            });
        }
        return () => {
            disposed = true;
            unlisten_config?.();
            unlisten_records?.();
            unlisten_queue?.();
        };
    }, [onConfig, onQueue, onRecords,]);
};
