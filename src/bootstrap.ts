import { store_init } from '@/pages/Home/modules/store';
import { init_database } from '@/pages/Home/modules/database';

export const bootstrap_promise = (async () => {
    await store_init();
    await init_database();
})();

export const bootstrap = () => bootstrap_promise;
