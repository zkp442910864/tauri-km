//! Amazon 域 Tauri 命令模块 —— 通过 headless_chrome 抓取 Amazon 产品数据。
//!
//! 提供以下 Tauri 命令：
//! - `task_find_amazon_sku` —— 从品牌集合页面采集 SKU 列表
//! - `task_amazon_product_fetch_html` —— 抓取单个产品详情页 HTML
//! - `task_amazon_product_img_diff` —— 下载产品图片并进行模板匹配比对
//!
//! 核心流程：打开 Amazon 页面 → 滚动加载 → 提取 SKU → 抓取详情 → 解析 HTML

use futures::future::join_all;
use futures::{stream, StreamExt, TryFutureExt};
use reqwest::{Client, Error};
use tauri::{command, AppHandle};

use headless_chrome::{Browser, LaunchOptions, Tab};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;
use std::{borrow::Cow, fs, path::Path, thread::sleep};
use template_matching::{find_extremes, Extremes, MatchTemplateMethod, TemplateMatcher};
use tokio::{
    spawn,
    task::{self, spawn_blocking},
};

use crate::modules::common_mod::create_folder;

use super::common_mod::v8_to_img;
use super::{
    common_mod::{click_point, get_image_v2, page_screenshot, start_browser_amazon},
    log_mod::{push_web_log, WebLog},
    other_model::Response,
};

/// Tauri 命令：从 Amazon 品牌集合页面采集 SKU 列表。
///
/// 流程：
/// 1. 打开品牌集合页面
/// 2. 循环点击 "Show more" 按钮加载更多产品
/// 3. 等待 loading 指示器消失
/// 4. 提取所有产品卡片中的 SKU（ASIN）
/// 5. 返回去重后的 SKU 数组
///
/// # 参数
/// - `url`: Amazon 品牌集合页面 URL
#[command]
pub async fn task_find_amazon_sku(url: String) -> Result<String, String> {
    // 加载更多,有就触发
    let trigger_more_btn = |tab: &Arc<Tab>| -> bool {
        let btn = tab.find_element("[class^=ShowMoreButton] button");
        if let Ok(el) = btn {
            let _ = el.click();
            true
        } else {
            false
        }

        // let buttons = tab.find_elements("button");

        // match buttons {
        //     Ok(btns) => {
        //         let btn = btns.into_iter().find(|item| {
        //             // let Ok(val) = item.get_inner_text().map_err(|e| format!("val {}", e));
        //             if let Ok(val) = item.get_inner_text() {
        //                 // println!("button text: {}", val);
        //                 val == "Show more"
        //             } else {
        //                 false
        //             }
        //         });
        //         if let Some(btn_instance) = btn {
        //             let _ = btn_instance.click();
        //             true
        //         } else {
        //             false
        //         }
        //     }
        //     Err(_) => false,
        // }
    };

    // 判断 loading 存在
    let has_loading =
        |tab: &Arc<Tab>| match tab.find_element(".Loading__loading__wrapper__ysimX>img") {
            Ok(_) => true,
            Err(_) => false,
        };

    // 循环触发数据加载
    let each_more_data = move |tab: &Arc<Tab>| {
        push_web_log(WebLog::new_default("循环加载更多数据"));

        // std::thread::sleep(Duration::from_secs(1));
        loop {
            if trigger_more_btn(tab) || has_loading(tab) {
                std::thread::sleep(Duration::from_secs(2));
            } else {
                return;
            }
        }
    };

    // 提取数据
    let extract_sku = |tab: &Arc<Tab>| {
        push_web_log(WebLog::new_default("提取页面sku数据"));

        let li_val = tab.find_elements("[data-csa-c-item-id]");
        match li_val {
            Ok(lis) => {
                let str = "";
                let arr = lis
                    .into_iter()
                    .map(|item| {
                        let val = item.get_attribute_value("data-csa-c-item-id");
                        if let Ok(Some(inline_val)) = val {
                            inline_val
                        } else {
                            str.to_string()
                        }
                    })
                    .filter(|val| val != "")
                    .collect();
                Ok(arr)
            }
            Err(e) => Err(e),
        }
    };

    let result = task::spawn_blocking(move || -> Result<Vec<String>, String> {
        push_web_log(WebLog::new_title("获取亚马逊产品列表:").with_msg_arr(vec![&url]));
        let (tab, _browser) = start_browser_amazon(&url)?;

        each_more_data(&tab);
        let arr = extract_sku(&tab);

        push_web_log(WebLog::new_default("完成").with_msg_arr(vec![&url]));

        let _ = tab.close(true);
        if let Ok(val) = arr {
            Ok(val)
        } else {
            Ok(Vec::new())
        }
    })
    .await;

    match result {
        Ok(Ok(data)) => Response::new_result(1, Some(data), None),
        Ok(Err(e)) => Response::<String>::new_result(0, None, Some(e)),
        Err(e) => {
            let msg = format!("异步任务失败: {}", e);
            Response::<String>::new_result(0, None, Some(msg))
        }
    }
}

/// Tauri 命令：抓取 Amazon 产品详情页 HTML。
///
/// 流程：
/// 1. 打开产品详情页
/// 2. 滚动页面加载所有内容（等待规格展开按钮出现）
/// 3. 检测是否遇到反爬验证页面
/// 4. 保存页面快照（HTML + 截图）
/// 5. 返回完整 HTML 字符串
///
/// # 参数
/// - `app`: Tauri 应用句柄（用于文件路径）
/// - `url`: Amazon 产品详情页 URL
#[command]
pub async fn task_amazon_product_fetch_html(app: AppHandle, url: String) -> Result<String, String> {
    let find_assign_dom = |tab: &Arc<Tab>| {
        let mut flag = true;
        let mut total_count = 5;
        let mut reset = false;
        while flag {
            let data = tab.find_element("body");
            let flag_content =
                tab.find_element("#productDetails_feature_div a i~span.a-expander-prompt");
            if let Ok(_) = flag_content {
                flag = false;
                // println!("start::::flag");
            } else if total_count <= 0 {
                flag = false;
                reset = true;
                // println!("task_fetch_html::::timeout count");
            } else if let Ok(el) = data {
                let _ = el.scroll_into_view();
                sleep(Duration::from_secs(2));
                total_count = total_count - 1;
                // println!("start::::scroll");
            } else {
                sleep(Duration::from_secs(3));
                total_count = total_count - 1;
                // println!("start::::fail");
            }
        }
        // println!("start::::333333");

        reset
    };

    let is_check_page = |tab: &Arc<Tab>| {
        let html = tab.get_content().unwrap_or_default();
        let flag = html.find("Sorry, we just need to make sure you're not a robot. For best results, please make sure your browser is accepting cookies.");
        // println!("Log::::{:?}", html);
        // println!("Log::::{:?}", flag);

        match flag {
            Some(_) => true,
            None => false,
        }
    };

    let toggle_reviews = |tab: &Arc<Tab>| {
        // [id="cm-cr-sort-dropdown"]
        let select = tab.find_element("#cm-cr-sort-dropdown");
        // let _ = select.click();
        // sleep(Duration::from_micros(500));
        // let _ = select.click();
        // sleep(Duration::from_secs(2));

        if let Ok(select_el) = select {
            let _ = select_el.scroll_into_view();
            sleep(Duration::from_secs(1));
            let _ = select_el.click();
            sleep(Duration::from_secs(1));
            let _ = tab.press_key("Tab");
            sleep(Duration::from_secs(1));
            let _ = tab.press_key("Enter");
            sleep(Duration::from_secs(1));

            let mut flag = true;
            let mut wait_count = 0;
            let max_wait_count = 30;
            while flag && wait_count < max_wait_count {
                wait_count = wait_count + 1;
                let loading = tab.find_element("#cm-cr-dp-reviews-loading-wrapper");
                if let Ok(loading_el) = loading {
                    let str = loading_el.get_content().unwrap_or_default();
                    // println!("html: {}", str);
                    if str.find("aok-hidden").is_some() {
                        flag = false;
                    }
                }
                sleep(Duration::from_secs(2));
            }
        }
    };

    let is_unfinished = |tab: &Arc<Tab>| {
        // let dom = tab.get_document().unwrap();
        // dom
        let mut count = 0;
        let max_count = 10;
        loop {
            let val = tab
                .evaluate("document.readyState", false)
                .ok()
                .and_then(|status| status.value);
            if matches!(val, Some(ref v) if *v == "complete") {
                return false;
            } else if count > max_count {
                return true;
            } else {
                count = count + 1;
                sleep(Duration::from_secs(1));
                println!("Log::::readyState::::{:?}", val);
            }
        }
        // if status.value.unwrap() == "complete" {}
    };

    let handle_check_page = |tab: &Arc<Tab>| {
        // document.querySelector('img').src
        let img = tab.find_element("form img").unwrap();
        let img_url = img.get_attribute_value("src").unwrap().unwrap();
        let code = "TEKXEU".split("");
        // 解析图片内容
        click_point(tab, "form input#captchacharacters");
        code.for_each(|val| {
            tab.press_key(val);
        });
        click_point(tab, "form button");
    };

    let result = spawn_blocking(move || -> Result<String, String> {
        let (tab, _browser) = start_browser_amazon(&url)?;

        let mut flag = true;
        let max_count = 3;
        let mut count = 0;
        while flag && count < max_count {
            // tab.load
            count = count + 1;

            flag = is_unfinished(&tab);
            if flag {
                println!("Log::::Load the unfinished page");
                let _ = tab.navigate_to(&url);
                continue;
            }
            flag = is_check_page(&tab);
            if flag {
                println!("Log::::check page");
                sleep(Duration::from_secs(30));
                break;
                // handle_check_page(&tab);
                // sleep(Duration::from_secs(10));
                // let _ = tab.navigate_to(&url);
                // continue;
            }
            // 好像亚马逊那边不显示这块了
            // flag = find_assign_dom(&tab);
            // if flag {
            //     println!("Log::::no find dom");
            //     // tab.delete_cookies(cs);
            //     let _ = tab.navigate_to(&url);
            //     continue;
            // }
        }

        let _ = toggle_reviews(&tab);
        let html = tab
            .get_content()
            .map_err(|e| format!("获取页面内容失败: {}", e))?;

        page_screenshot(app, &tab, url, &html);
        let _ = tab.close(true);

        Ok(html)
    })
    .await;

    match result {
        Ok(Ok(data)) => {
            if data != "" {
                Response::new_result(1, Some(data), None)
            } else {
                Response::<String>::new_result(0, None, Some(format!("需要验证页面")))
            }
        }
        Ok(Err(e)) => Response::<String>::new_result(0, None, Some(e)),
        Err(e) => {
            let msg = format!("异步任务失败: {}", e);
            Response::<String>::new_result(0, None, Some(msg))
        }
    }
}

/// Tauri 命令：比对两组图片是否存在差异（模板匹配算法）。
///
/// 将 Shopify 和 Amazon 的图片两两进行模板匹配，计算 SSD（平方差之和）值。
/// SSD 越小表示图片越相似。
///
/// # 参数
/// - `sku`: 产品 SKU
/// - `folder_type`: 图片分类
/// - `shopify_urls`: Shopify 图片 URL 列表
/// - `amazon_urls`: Amazon 图片 URL 列表
#[command]
pub async fn task_amazon_images_diff(
    app: AppHandle,
    sku: String,
    folder_type: String,
    shopify_urls: Vec<String>,
    amazon_urls: Vec<String>,
) -> Result<String, String> {
    let result = tokio::task::spawn_blocking(move || -> bool {
        let mut result_arr = Vec::<Extremes>::new();
        let mut result_img_arr = Vec::<Vec<u8>>::new();
        let mut status = false;

        for (index, url_str1) in shopify_urls.iter().enumerate() {
            let url_str2_result = amazon_urls.get(index);
            if url_str2_result == None {
                continue;
            }
            let url_str2: &String = url_str2_result.unwrap();

            let (img1, _) = get_image_v2(url_str1);
            let (img2, raw_bytes) = get_image_v2(url_str2);

            let mut matcher = TemplateMatcher::new();
            matcher.match_template(img1, img2, MatchTemplateMethod::SumOfSquaredDifferences);

            let result = matcher.wait_for_result().unwrap();
            result_arr.push(find_extremes(&result));
            result_img_arr.push(raw_bytes);
        }

        result_arr.iter().for_each(|item| {
            if item.min_value > 100.0 || item.max_value > 100.0 {
                status = true;
            }
        });

        if status {
            let folder_path = Path::new(&sku).join(&folder_type);
            let full_folder_path = create_folder(app, folder_path.to_string_lossy().to_string());

            println!("full_folder_path: {:?}", full_folder_path);
            result_img_arr.iter().enumerate().for_each(|(index, item)| {
                let file_name = format!("{}-{}.png", sku, index);
                let save_path = Path::new(&full_folder_path).join(file_name);
                println!("save_path: {:?}", save_path);
                let _ = fs::write(save_path, item).map_err(|e| format!("写入文件错误: {}", e));
            });
        }

        status
    })
    .await;

    match result {
        Ok(val) => Response::new_result(1, Some(val), None),
        Err(e) => Response::<bool>::new_result(
            0,
            Some(false),
            Some(format!("task_images_diff 失败: {}", e)),
        ),
    }
}

/// Tauri 命令：图片比对 V2 —— 并发下载 + 模板匹配。
///
/// 与 `task_amazon_images_diff` 功能相同，但使用 `reqwest` 并发下载图片，
/// 性能更优（适合多图场景）。
#[command]
pub async fn task_amazon_images_diff_v2(
    app: AppHandle,
    sku: String,
    folder_type: String,
    shopify_urls: Vec<String>,
    amazon_urls: Vec<String>,
) -> Result<String, String> {
    // 分割数组值
    let shopify_len = shopify_urls.len();
    // 并发获取图片数据
    let handle_image = async {
        let urls = [shopify_urls, amazon_urls].concat(); // 合并两个 URL 列表

        let requests: Vec<_> = urls
            .into_iter()
            .map(|url| {
                spawn(async move {
                    let result = reqwest::get(&url).await.map_err(|_| "请求失败")?;
                    let bytes = result.bytes().await.map_err(|_| "获取字节失败")?;
                    Ok::<ImgResponse<Vec<u8>>, String>(ImgResponse {
                        url,
                        result: bytes.to_vec(),
                    })
                })
            })
            .collect();

        // 执行并发请求
        let responses = join_all(requests).await;

        responses
    };

    // 比对逻辑
    let result = spawn(async move {
        let imgs_result = handle_image.await;

        // 将结果分组
        let shopify_images: Vec<_> = imgs_result.iter().take(shopify_len).collect();
        let amazon_images: Vec<_> = imgs_result.iter().skip(shopify_len).collect();

        // 存储比对结果
        let mut comparison_results = Vec::new();
        let mut is_update = false;

        // 进行图片比对
        for (index, shopify_image) in shopify_images.iter().enumerate() {
            if let Some(amazon_image) = amazon_images.get(index) {
                let shopify = shopify_image.as_ref().ok().unwrap().as_ref().ok().unwrap();
                let shopify_img_u8 = &shopify.result;
                let amazon = amazon_image.as_ref().ok().unwrap().as_ref().ok().unwrap();
                let amazon_img_u8 = &amazon.result;

                let shopify_img = v8_to_img(shopify_img_u8.to_vec());
                let amazon_img = v8_to_img(amazon_img_u8.to_vec());

                let mut is_equal = false;

                let mut matcher = TemplateMatcher::new();
                matcher.match_template(
                    shopify_img,
                    amazon_img,
                    MatchTemplateMethod::SumOfSquaredDifferences,
                );
                let result = matcher.wait_for_result().unwrap();
                let result_extremes = find_extremes(&result);

                if result_extremes.min_value > 100.0 || result_extremes.max_value > 100.0 {
                    is_equal = true;
                    is_update = true;
                }

                comparison_results.push(ComparisonResult {
                    index,
                    shopify_url: shopify.url.to_string(),
                    amazon_url: amazon.url.to_string(),
                    is_equal,
                    download: amazon_img_u8.clone(),
                });
            }
        }

        if is_update {
            let folder_path = Path::new(&sku).join(&folder_type);
            let full_folder_path = create_folder(app, folder_path.to_string_lossy().to_string());

            comparison_results
                .iter()
                .enumerate()
                .for_each(|(index, item)| {
                    let file_name = format!("{}-{}.png", sku, index);
                    let save_path = Path::new(&full_folder_path).join(file_name);
                    // println!("save_path: {:?}", save_path);
                    let _ = fs::write(save_path, &item.download)
                        .map_err(|e| format!("写入文件错误: {}", e));
                });
        }

        is_update
    })
    .await;

    // 等待结果
    // let output = result.await.unwrap_or_else(|_| "任务执行失败".to_string());

    // Ok(output)
    match result {
        Ok(val) => Response::new_result(1, Some(val), None),
        Err(e) => Response::<bool>::new_result(
            0,
            Some(false),
            Some(format!("task_amazon_images_diff_v2 失败: {}", e)),
        ),
    }
}

/// 图片下载响应包装 —— 包含 URL 和下载的字节数据。
#[derive(Debug, serde::Serialize)]
struct ImgResponse<T> {
    url: String,
    result: T,
}

/// 图片比对结果 —— 记录单对图片的比对状态和下载数据。
struct ComparisonResult {
    index: usize,
    shopify_url: String,
    amazon_url: String,
    is_equal: bool,
    download: Vec<u8>,
}
