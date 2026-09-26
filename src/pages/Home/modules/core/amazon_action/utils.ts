
import { get_real_dom, get_real_dom_text, handle_number } from '@/utils';
import { IHtmlParseData, IDetailContentRoot, IDetailContentData, IReviewData } from '../../types/index.type';

/**
 * Amazon 产品页面 HTML 解析工具集。
 *
 * 每个函数接收 `Document` 对象（由 DOMParser 解析 HTML 得到），
 * 返回 `IHtmlParseData<T>` 包装的解析结果。
 * 解析失败时返回包含 error 信息的 IHtmlParseData 实例（不会抛出异常）。
 */

/**
 * 从页面 HTML 中提取变体 SKU 映射数据。
 * 解析 `dimensionValuesDisplayData` JSON 对象，返回 `{ sku: [variant_values] }` 映射。
 */
export const get_model = (dom: Document) => {
    return JSON.parse(dom.documentElement.outerHTML.match(/"dimensionValuesDisplayData"\s+?:(.*),\n/)?.[1] ?? '{}') as Record<string, string[]>;
};

/** 解析产品标题 —— 从 `#productTitle` 元素提取 */
export const get_title = (dom: Document) => {
    try {
        return new IHtmlParseData('get_title', (dom.querySelector('#productTitle') as HTMLElement)?.innerText.trim());
    }
    catch (error) {
        return new IHtmlParseData('get_title', null, '解析失败', error);
    }
};

/** 判断是否为 Amazon Choice 产品 —— 检测 `#acBadge_feature_div` 中是否包含 'choice' */
export const get_choice = (dom: Document) => {
    const text = (dom.querySelector<HTMLDivElement>('#acBadge_feature_div')?.innerText || '').toLocaleLowerCase();
    return text.indexOf('choice') > -1;
};

/** 轮播图条目（仅保留取图所需字段，hiRes 可能为 null） */
interface IBannerImgItem {
    hiRes?: string | null;
    large: string;
    thumb?: string;
}

/**
 * 解码 JS 字符串字面量中的转义序列（如 \' \" \\ \n \uXXXX \xXX）。
 * 用于还原 `parseJSON('...')` 参数中被 JS 转义的 JSON 文本。
 */
const decode_js_string_literal = (raw: string) => {
    const escape_map: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0', };
    return raw.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_match, esc: string) => {
        if (esc[0] === 'u') return String.fromCharCode(parseInt(esc.slice(1), 16));
        if (esc[0] === 'x') return String.fromCharCode(parseInt(esc.slice(1), 16));
        return escape_map[esc] ?? esc;
    });
};

/**
 * 从 start（需指向引号）读取 JS 字符串字面量。
 * @returns `{ value, end }`（value 为解码后内容，end 为闭合引号之后的下标）；格式非法返回 null
 */
const read_js_string_literal = (src: string, start: number) => {
    const quote = src[start];
    if (quote !== '\'' && quote !== '"') return null;
    let raw = '';
    for (let i = start + 1; i < src.length; i++) {
        const ch = src[i];
        if (ch === '\\') {
            raw += ch + (src[i + 1] ?? '');
            i++;
            continue;
        }
        if (ch === quote) return { value: decode_js_string_literal(raw), end: i + 1, };
        raw += ch;
    }
    return null;
};

/**
 * 从 start（需指向 open 括号）提取配对括号的完整内容（含起止括号）。
 * 自动跳过字符串字面量，避免字符串内的括号干扰计数。
 */
const extract_balanced = (src: string, start: number, open: string, close: string) => {
    let depth = 0;
    let quote = '';
    for (let i = start; i < src.length; i++) {
        const ch = src[i];
        if (quote) {
            if (ch === '\\') i++;
            else if (ch === quote) quote = '';
            continue;
        }
        if (ch === '\'' || ch === '"' || ch === '`') {
            quote = ch;
            continue;
        }
        if (ch === open) depth++;
        else if (ch === close) {
            depth--;
            if (depth === 0) return src.substring(start, i + 1);
        }
    }
    return '';
};

/** 将解析出的 colorImages 数据规整为图片 URL 列表（优先级 hiRes > large > thumb） */
const to_banner_img_list = (parsed: unknown): string[] => {
    const pick_arr = (val: unknown): IBannerImgItem[] => Array.isArray(val) ? val as IBannerImgItem[] : [];
    // 数组直接使用；对象（按颜色变体分组的结构）取第一组
    const arr = Array.isArray(parsed)
        ? pick_arr(parsed)
        : pick_arr(parsed && typeof parsed === 'object' ? Object.values(parsed as Record<string, unknown>)[0] : null);
    return arr.map(ii => ii?.hiRes || ii?.large || ii?.thumb).filter((ii): ii is string => !!ii);
};

/**
 * 从 JS 文本中解析 colorImages 图片列表，兼容多种脚本结构：
 * 1. `'initial': A.$.parseJSON('[...]')` / `jQuery.parseJSON('...')`（新结构，JSON 为 JS 转义字符串）
 * 2. `'initial': '[...]'`（JSON 字符串）
 * 3. `'initial': [...]`（原始数组字面量）
 * 4. 按颜色变体分组 `{ 'color name': [...] }`（无 initial 键时取第一组）
 */
const parse_color_images = (js_str: string): string[] => {
    const color_match = /['"]colorImages['"]\s*:/.exec(js_str);
    if (!color_match) return [];

    // 定位 colorImages 的值对象，提取其完整文本
    const box_start = js_str.indexOf('{', color_match.index + color_match[0].length);
    const box = extract_balanced(js_str, box_start, '{', '}');
    if (!box) return [];

    const initial_match = /['"]initial['"]\s*:/.exec(box);
    let value_str = '';
    if (initial_match) {
        value_str = box.slice(initial_match.index + initial_match[0].length).trimStart();
    }
    else {
        // 分组结构：{ '颜色变体名': [ ... ] } —— 取第一组
        const group_match = /['"][^'"]*['"]\s*:\s*\[/.exec(box);
        if (!group_match) return [];
        value_str = box.slice(group_match.index + group_match[0].length - 1).trimStart();
    }

    // 值表达式可能是 `xxx.parseJSON('...')` 调用、JSON 字符串或数组字面量
    const call_match = /^(?:[A-Za-z_$][\w$]*\s*\.\s*)*[A-Za-z_$][\w$]*\s*\(\s*/.exec(value_str);
    const expr_str = call_match ? value_str.slice(call_match[0].length).trimStart() : value_str;

    let parsed: unknown = null;
    if (expr_str[0] === '\'' || expr_str[0] === '"') {
        // parseJSON('...') / 纯 JSON 字符串
        const literal = read_js_string_literal(expr_str, 0);
        if (!literal) return [];
        parsed = JSON.parse(literal.value);
    }
    else if (expr_str[0] === '[' || expr_str[0] === '{') {
        // 原始数组 / 对象字面量
        const raw = extract_balanced(expr_str, 0, expr_str[0], expr_str[0] === '[' ? ']' : '}');
        if (!raw) return [];
        try {
            parsed = JSON.parse(raw);
        }
        catch {
            parsed = eval(`(${raw})`) as unknown;
        }
    }
    else return [];

    return to_banner_img_list(parsed);
};

/**
 * 解析产品轮播图 —— 从 `#imageBlock+script`（ImageBlockATF）脚本中提取 colorImages 图片列表。
 * 优先从脚本文本直接解析 colorImages（兼容 `A.$.parseJSON('...')` 新结构），
 * 失败时兜底整体求值 `var data = {...}`（旧结构）。
 * 优先使用 hiRes 高清图，回退到 large 图。
 */
export const get_banner_imgs = (dom: Document) => {
    // 优先取 `#imageBlock+script`；选择器失效时兜底扫描所有 script 标签
    let js_str = dom.querySelector('#imageBlock+script')?.textContent ?? '';
    try {
        if (!js_str.includes('colorImages')) {
            js_str = [...dom.querySelectorAll('script'),]
                .map(ii => ii.textContent ?? '')
                .find(ii => ii.includes('colorImages')) ?? js_str;
        }

        // 新结构：直接从 JS 文本解析 colorImages
        let imgs = parse_color_images(js_str);

        // 旧结构兜底：整体求值 `var data = {...}` 后取 colorImages.initial
        if (!imgs.length) {
            const match = js_str.match(/var\s+data\s*=\s*\{/);
            if (!match || match.index === undefined) throw new Error('Could not find data object');

            const objectStart = match.index + match[0].length - 1; // '{' 的位置
            const dataStr = extract_balanced(js_str, objectStart, '{', '}');
            if (!dataStr) throw new Error('Could not find end of data object');

            const data = eval(`(${dataStr})`) as {colorImages: {initial: IBannerImgItem[]}};
            imgs = to_banner_img_list(data?.colorImages?.initial);
        }

        if (!imgs.length) throw new Error('Could not find colorImages');
        return new IHtmlParseData('get_banner_imgs', imgs);
    }
    catch (error) {
        return new IHtmlParseData('get_banner_imgs', js_str, 'get_banner_imgs 解析失败', error);
    }
};

/**
 * 解析产品价格 —— 从 `#apex_desktop .aok-offscreen` 提取当前价和原价。
 * 价格策略：自动 +$2 加价（`price = price + 2`）。
 * @returns `{ price, old_price }` 或 `null`（解析失败时）
 */
export const get_price = (dom: Document) => {
    let price = -1;
    let old_price = -1;
    dom.querySelectorAll<HTMLSpanElement>('#apex_desktop .aok-offscreen')?.forEach((item, index) => {
        if (index === 0) {
            price = handle_number(item.innerText.trim().match(/\$([\d.]+)\s?/)?.[1] ?? -1);
            price = +(price + 2).toFixed(2);
            /** 小于10的+2处理 */
            // if (price <= 10) {
            //     price = price + 2;
            // }
        }
        else if (index === 1) {
            old_price = handle_number(item.innerText.trim().match(/\$([\d.]+)\s?/)?.[1] ?? -1);
            old_price = +(old_price + 2).toFixed(2);
        }
    });

    // if (price === -1) {
    //     return new IHtmlParseData('get_price', null, '解析失败', new Error('解析失败'));
    // }

    return new IHtmlParseData('get_price', price === -1 ? null : { price, old_price, });
};

/**
 * 解析产品型号 —— 从 `dimensionValuesDisplayData` 提取当前 SKU 的型号信息。
 * 格式为 `{detail_model}&&&&{variant_values}`，用于 Shopify 端的型号字段。
 */
export const get_sku_model = (dom: Document, sku: string, detail_model: string) => {
    try {
        const data = JSON.parse(dom.documentElement.outerHTML.match(/"dimensionValuesDisplayData"\s+?:(.*),\n/)?.[1] ?? '{}') as Record<string, string[]>;
        return new IHtmlParseData('get_sku_model', `${detail_model}&&&&${data[sku].join().replaceAll(',', ' ')}`);
    }
    catch (_) {
        return new IHtmlParseData('get_sku_model', `${detail_model}&&&&no model`);
        // return new IHtmlParseData('get_sku_model', null, '解析失败', error);
    }
};

/**
 * 解析产品描述文案 —— 从 `#feature-bullets>ul` 提取 HTML 并渲染为纯文本。
 * 使用 `get_real_dom_text` 将 HTML 注入隐藏 DOM 获取真实渲染文本。
 */
export const get_desc_text = async (dom: Document) => {
    try {
        const el = dom.querySelector('#feature-bullets>ul');
        const html = el?.outerHTML || '';
        const text = await get_real_dom_text(html);
        return new IHtmlParseData('get_desc_text', { html, text: text, });
    }
    catch (error) {
        return new IHtmlParseData('get_desc_text', null, '解析失败', error);
    }
};

/**
 * 解析产品最新评论 —— 从 `#cm-cr-dp-review-list` 提取 5 星评论数据。
 * 包含评论者名称、评分、文案、日期、型号、头像等字段。
 * 仅保留 5 星评论，返回 JSON 字符串。
 */
export const get_review_data = async (dom: Document) => {
    try {
        const el = dom.querySelector('#cm-cr-dp-review-list');
        const html = el?.outerHTML || '';
        const { divDom, unDiv, } = await get_real_dom(html);
        const lis = divDom.querySelectorAll<HTMLLIElement>('li');
        const arr: IReviewData[] = [];
        [...lis,].forEach((item) => {
            const data = {
                name: (item.querySelector<HTMLSpanElement>('.a-profile-name')?.innerText || '').trim(),
                review: +(item.querySelector<HTMLSpanElement>('.review-rating')?.getAttribute('class')?.match(/a-star-(\d)/)?.[1] || 1),
                text: (item.querySelector<HTMLDivElement>('.review-text-content')?.innerText || '').trim(),
                date: (item.querySelector<HTMLSpanElement>('.review-date')?.innerText.split('on')[1] || '').trim(),
                model: (item.querySelector<HTMLSpanElement>('[data-hook="format-strip-linkless"]')?.innerText || '').trim(),
                avatar: (item.querySelector<HTMLImageElement>('.a-profile-avatar img')?.src || '').trim(),
            };
            if (data.review >= 5) {
                arr.push(data);
            }
        });

        unDiv();
        return new IHtmlParseData('get_review_data', JSON.stringify(arr));
    }
    catch (error) {
        return new IHtmlParseData('get_review_data', null, '解析失败', error);
    }
};

/**
 * 解析产品详情规格（v1 版本）—— 从 `#productOverview_feature_div tr` 提取。
 * 格式为 `标题:值` 的多行文本。
 * @deprecated 使用 `get_detail_v2` 替代，v2 版本支持更多数据源和去重。
 */
export const get_detail = (dom: Document) => {
    try {
        const node_list = dom.querySelectorAll('#productOverview_feature_div tr') ?? [];
        const str = [...node_list,].map((tr) => {
            const row = tr.children as unknown as HTMLTableCellElement[];
            const title = row[0].querySelector('span')!.innerText.trim();
            const text =
                (row[1].querySelector('span.a-truncate-full') as HTMLSpanElement)?.innerText.trim()
                || row[1].querySelector('span')!.innerText.trim();
            return `${title}:${text}`;
        }).join('\n');

        return new IHtmlParseData('get_detail', str);
    }
    catch (error) {
        return new IHtmlParseData('get_detail', null, '解析失败', error);
    }
};

/**
 * 解析产品详情规格（v2 版本）—— 综合多个数据源提取产品规格信息。
 *
 * 数据源优先级：
 * 1. `#productOverview_feature_div tr.a-spacing-small` —— 产品概览表格
 * 2. `#productOverview_feature_div #glance_icons_div tr` —— 图标概览行
 * 3. `#prodDetails table tr` —— 详细规格表格（排除 ASIN、Best Sellers Rank、Customer Reviews）
 *
 * 自动去重（按 title 小写去重），同时提取 `Item model number` 作为 `detail_model`。
 *
 * @returns `[detail_model, IHtmlParseData<string>]` 元组
 */
export const get_detail_v2 = (dom: Document) => {
    let detail_model = '';
    try {
        const data: Array<{title: string, value: string}> = [];
        const cacheSet = new Set<string>();
        const blacklist = [
            'ASIN'.toLocaleLowerCase(),
            'Best Sellers Rank'.toLocaleLowerCase(),
            'Customer Reviews'.toLocaleLowerCase(),
        ];

        const push_val = (title: string, text: string) => {
            if (!title || !text) return;
            if (!cacheSet.has(title.toLocaleLowerCase())) {
                data.push({ title, value: text, });
                cacheSet.add(title.toLocaleLowerCase());
                if (title.toLocaleLowerCase() === 'Item model number'.toLocaleLowerCase()) {
                    detail_model = text;
                }
            }
        };

        dom.querySelectorAll('#productOverview_feature_div tr.a-spacing-small')?.forEach((tr) => {
            if (tr.querySelector('span.a-truncate-full')) {
                const row = tr.children as unknown as HTMLTableCellElement[];
                const title = row[0].querySelector('span')!.innerText.trim();
                const text =
                    (row[1].querySelector('span.a-truncate-full') as HTMLSpanElement)?.innerText.trim()
                    || row[1].querySelector('span')!.innerText.trim();

                push_val(title, text);
            }
            else {
                const [title, text,] = (tr as HTMLTableCellElement).innerText.trim().split(/\s{4,}/);
                push_val(title, text);
            }
        });

        dom.querySelectorAll('#productOverview_feature_div #glance_icons_div tr:not([class])')?.forEach((tr) => {
            const [title, text,] = (tr as HTMLTableCellElement).innerText.trim().split(/\s{4,}/);
            push_val(title, text);
        });

        dom.querySelectorAll('#prodDetails table tr')?.forEach((tr) => {
            const [title, text,] = (tr as HTMLTableCellElement).innerText.trim().split(/\s{4,}/);
            if (blacklist.includes(title.toLocaleLowerCase())) return;
            push_val(title, text);
        });

        return [detail_model, new IHtmlParseData('get_detail', data.map(ii => `${ii.title}:${ii.value}`).join('\n')),] as [string, IHtmlParseData<string>];
    }
    catch (error) {
        return [detail_model, new IHtmlParseData('get_detail', null, '解析失败', error),] as [string, IHtmlParseData<null>];
    }
};

/**
 * 解析产品功能与规格 —— 从 `Features & Specs` 展开区域提取规格表格。
 *
 * 通过查找 `span.a-expander-prompt` 中文本为 "Features & Specs" 的元素，
 * 定位其父容器并提取所有 `tr` 行数据。
 */
export const get_features_specs = (dom: Document) => {
    // TODO:需要一个补偿措施 Features & Specs

    const target_title_el = [...dom.querySelectorAll<HTMLSpanElement>('span.a-expander-prompt'),].find(ii => ii.innerText.trim() === 'Features & Specs');
    // console.log(target_title_el);
    if (!target_title_el) {
        const msg = '获取功能与规格失败: target_title_el';
        return new IHtmlParseData('get_features_specs', null, msg, new Error(msg));
    }

    const target_box = target_title_el?.parentElement?.parentElement?.parentElement;
    if (!target_box) {
        const msg = '获取功能与规格失败: target_box';
        return new IHtmlParseData('get_features_specs', null, msg, new Error(msg));
    }

    const node_list = target_box.querySelectorAll('tr') || [];
    const str = [...node_list,].map((tr) => {
        const row = tr.children as unknown as HTMLTableCellElement[];
        return `${row[0].innerText.trim()}:${row[1].innerText.trim()}`;
    }).join('\n');

    return new IHtmlParseData('get_features_specs', str);
    // try {
    //     const node_list = target_box.querySelector('#productDetails_expanderTables_depthLeftSections div:first-child')?.querySelectorAll('tr') || [];
    //     const str = [...node_list,].map((tr) => {
    //         const row = tr.children as unknown as HTMLTableCellElement[];
    //         return `${row[0].innerText.trim()}:${row[1].innerText.trim()}`;
    //     }).join('\n');
    //     return new IHtmlParseData('get_desc_text', str);
    // }
    // catch (error) {
    //     const node_list = target_box.querySelectorAll('tr') || [];
    //     const str = [...node_list,].map((tr) => {
    //         const row = tr.children as unknown as HTMLTableCellElement[];
    //         return `${row[0].innerText.trim()}:${row[1].innerText.trim()}`;
    //     }).join('\n');
    //     return new IHtmlParseData('get_desc_text', str);
    // }
};

/**
 * 解析产品详情内容 JSON —— 从 `#aplus` 区域提取 A+ 内容并转换为结构化 JSON。
 *
 * 递归遍历 A+ 内容 DOM 树，识别以下元素类型：
 * - `img` —— 图片（提取 data-src 或 src）
 * - `title` —— 标题文本
 * - `text` —— 正文文本
 * - `row` —— 行内元素组合
 * - `columns` —— 多列布局
 *
 * @returns `IDetailContentRoot` 结构化数据对象
 */
export const get_content_json = async (dom: Document) => {
    const img_urls: string[] = [];
    const data: IDetailContentRoot = {
        layout: 'style2',
        config: [],
    };

    const pushImg = (node: HTMLImageElement, arr = data.config) => {
        img_urls.push(node.dataset.src ?? node.src);
        arr.push({
            type: 'img',
            alt: node.alt,
        });
    };

    const pushTitle = async (node: HTMLDivElement, arr = data.config) => {
        arr.push({
            type: 'title',
            value: await get_real_dom_text(node.outerHTML),
        });
    };

    const pushText = async (node: HTMLDivElement, arr = data.config, style?: string) => {
        if (!node.innerText.trim()) return;
        arr.push({
            type: 'text',
            value: await get_real_dom_text(node.outerHTML),
            style,
        });
    };

    const pushRow = (inline_data: IDetailContentData[], arr = data.config, style?: string) => {
        arr.push({
            type: 'row',
            value: inline_data,
            style,
        });
    };

    const pushColumns = (inline_data: IDetailContentData[], arr = data.config) => {
        arr.push({
            type: 'columns',
            value: inline_data,
        });
    };

    const each = async (nodeArr: NodeListOf<Element> | Element[], arr = data.config) => {
        for (const item of nodeArr) {
            if (!item) return;
            try {

                if (
                    item.nodeName === '#text'
                    || item.nodeName === '#comment'
                    || item.nodeName === 'NOSCRIPT'
                    || item.classList.contains('apm-tablemodule-table')
                ) {
                    // 不执行
                }
                // 识别行
                else if (
                    item.classList.contains('apm-hovermodule-slides')
                ) {
                    const row: IDetailContentData[] = [];
                    await each([...item.children,], row);
                    row.length && pushRow(row, arr);
                }
                else if (item.classList.contains('premium-aplus-two-column')) {
                    const row: IDetailContentData[] = [];
                    await each([...item.children,], row);

                    row.length && pushRow(row, arr, 'average-width');
                }
                else if (item.classList.contains('apm-floatleft') && item.classList.contains('apm-wrap')) {
                    const row: IDetailContentData[] = [];
                    item.querySelector('.apm-leftimage')
                        && await each([item.querySelector('.apm-leftimage')!,], row);
                    item.querySelector('.apm-centerthirdcol')
                        && await each([item.querySelector('.apm-centerthirdcol')!,], row);
                    item.querySelector('.apm-rightthirdcol')
                        && await each([item.querySelector('.apm-rightthirdcol')!,], row);

                    row.length && pushRow(row, arr);
                }
                else if (item.classList.contains('apm-sidemodule') && item.classList.contains('apm-spacing')) {
                    const row: IDetailContentData[] = [];
                    item.querySelector('.apm-sidemodule-textleft')
                        && await each([item.querySelector('.apm-sidemodule-textleft')!,], row);
                    item.querySelector('.apm-sidemodule-imageright')
                        && await each([item.querySelector('.apm-sidemodule-imageright')!,], row);

                    item.querySelector('.apm-sidemodule-imageleft')
                        && await each([item.querySelector('.apm-sidemodule-imageleft')!,], row);
                    item.querySelector('.apm-sidemodule-textright')
                        && await each([item.querySelector('.apm-sidemodule-textright')!,], row);

                    row.length && pushRow(row, arr);
                }
                else if (item.classList.contains('apm-hovermodule')) {
                    const row: IDetailContentData[] = [];
                    await each([item.querySelector('div')!,], row);
                    row.length && pushRow(row, arr, 'hover-toggle-block');
                }
                else if (item.querySelector('.apm-fixed-width .apm-flex')) {
                    const row: IDetailContentData[] = [];
                    await each([item.querySelector('.apm-fixed-width .apm-flex')!,], row);
                    row.length && pushRow(row, arr, 'average-width');
                }
                // 识别列
                else if (
                    item.classList.contains('apm-sidemodule-textleft') ||
                    item.classList.contains('apm-centerthirdcol') ||
                    item.classList.contains('apm-sidemodule-textright') ||
                    item.classList.contains('apm-flex-item-third-width') ||
                    item.classList.contains('apm-flex-item-fourth-width') ||
                    item.classList.contains('apm-hovermodule-slides-inner') ||
                    item.classList.contains('premium-aplus-column') ||
                    item.classList.contains('apm-rightthirdcol')
                ) {
                    const columns: IDetailContentData[] = [];
                    await each(item.childNodes as NodeListOf<Element>, columns);
                    columns.length && pushColumns(columns, arr);
                }
                // 特殊处理
                else if (item.classList.contains('apm-eventhirdcol-table')) {
                    const row: IDetailContentData[] = [];
                    const [tr1, tr2,] = item.querySelectorAll('tr');
                    for (const index in tr1.querySelectorAll(':not(noscript)>img')) {
                        const item = tr1.querySelectorAll(':not(noscript)>img')[index];
                        const columns: IDetailContentData[] = [];
                        await each([item,], columns);
                        await each([tr2.querySelectorAll('.apm-top')[index],], columns);
                        columns.length && pushColumns(columns, row);
                    }
                    // tr1.querySelectorAll(':not(noscript)>img').forEach((item, index) => {
                    //     const columns: IDetailContentData[] = [];
                    //     await each([item,], columns);
                    //     await each([tr2.querySelectorAll('.apm-top')[index],], columns);
                    //     columns.length && pushColumns(columns, row);
                    // });
                    row.length && pushRow(row, arr, 'average-width');
                }
                else if (item.nodeName === 'LI') {
                    await pushText(item as HTMLDivElement, arr, 'marker');
                }
                else if (item.nodeName === 'P' && !item.querySelector('img')) {
                    const style = item.outerHTML.match(/bold/i) ? 'bold' : undefined;
                    await pushText(item as HTMLDivElement, arr, style);
                }
                else if (item.nodeName.startsWith('H')) {
                    await pushTitle(item as HTMLDivElement, arr);
                }
                else if (item.nodeName === 'IMG') {
                    pushImg(item as HTMLImageElement, arr);
                }
                else if (item.childNodes.length) {
                    await each(item.childNodes as NodeListOf<Element>, arr);
                }
            }
            catch (error) {
                console.error(item, error);
            }
        }
    };

    try {
        // each(dom.querySelectorAll('.aplus-module'));
        // each(dom.querySelectorAll('#aplus_feature_div #aplus .aplus-module'));
        if (dom.querySelector('#productDescription_feature_div #productDescription')) {
            await each([dom.querySelector('#productDescription_feature_div #productDescription')!,]);
        }
        else if (dom.querySelectorAll('#aplus_feature_div>#aplus .aplus-module.aplus-standard').length) {
            await each(dom.querySelectorAll('#aplus_feature_div>#aplus .aplus-module.aplus-standard'));
        }
        else {
            await each(dom.querySelectorAll('#aplus_feature_div>#aplus>.desktop>div'));
        }

        return [
            new IHtmlParseData('get_content_imgs', img_urls),
            new IHtmlParseData('get_content_json', JSON.stringify(data)),
        ];
    }
    catch (error) {
        return [
            new IHtmlParseData('get_content_imgs', null, '解析失败', error),
            new IHtmlParseData('get_content_json', null, '解析失败', error),
        ];
    }
};

