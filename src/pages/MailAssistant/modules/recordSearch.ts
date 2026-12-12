import dayjs from 'dayjs';

export interface RecordSearch {
    email: string;
    order_no: string;
    phone: string;
    start_at: number | null;
    end_at: number | null;
}

export const defaultRecordSearch = (): RecordSearch => {
    const today = dayjs();
    return {
        email: '',
        order_no: '',
        phone: '',
        start_at: today.startOf('day').valueOf(),
        end_at: today.endOf('day').valueOf(),
    };
};
