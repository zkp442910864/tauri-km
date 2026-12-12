import { create } from 'zustand';

export const useShop = create(() => ({ revision: 0, refresh: 0, }));
export const refreshOrders = () => useShop.setState(state => ({ refresh: state.refresh + 1, }));
