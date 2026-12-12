const EMAIL_REG = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_REG = /^\+?[\d\s\-().]{7,20}$/;

export type CoreField = 'customer_email' | 'summary' | 'order_no' | 'phone' | 'address';

export interface MailValidationResult {
    valid: boolean;
    errors: Partial<Record<CoreField, string>>;
}

export interface MailRecordInput {
    customer_email?: string;
    summary?: string;
    order_no?: string | null;
    phone?: string | null;
    address?: string | null;
}

export const normalize_email = (value: string) => value.trim().toLowerCase();

export const normalize_optional = (value?: string | null) => {
    const text = (value ?? '').trim();
    return text || null;
};

export const validate_mail_record = (input: MailRecordInput): MailValidationResult => {
    const errors: MailValidationResult['errors'] = {};
    const email = normalize_email(input.customer_email ?? '');
    const summary = (input.summary ?? '').trim();
    const order_no = normalize_optional(input.order_no);
    const phone = normalize_optional(input.phone);

    if (!EMAIL_REG.test(email)) {
        errors.customer_email = '客户邮箱格式不正确';
    }
    if (!summary) {
        errors.summary = '客户摘要不能为空';
    }
    if (order_no && order_no.length < 5) {
        errors.order_no = '订单号长度至少 5 位';
    }
    if (phone) {
        const digits = (phone.match(/\d/g) ?? []).length;
        if (!PHONE_REG.test(phone) || digits < 7) {
            errors.phone = '联系电话格式不正确或数字不足 7 位';
        }
    }

    return { valid: Object.keys(errors).length === 0, errors, };
};
