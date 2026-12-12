//! Shopify 认证、配置及 Admin API 代理。临时 Token 只缓存在当前进程。
use super::other_model::Response;
use reqwest::{header::HeaderValue, Client, StatusCode};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tauri::{command, AppHandle};
use tauri_plugin_store::StoreExt;
use tokio::{sync::Mutex, task::spawn_blocking};

const MASK: &str = "••••••••";
const STORE: &str = "web_cache_data";
static CONFIG_LOCK: Mutex<()> = Mutex::const_new(());
static CACHE: Mutex<Option<Cached>> = Mutex::const_new(None);

#[derive(PartialEq, Clone)]
struct Credentials {
    host: String,
    id: String,
    secret: String,
}

struct Cached {
    key: Credentials,
    token: String,
    renew_at: Instant,
}

#[derive(Deserialize)]
struct Grant {
    access_token: String,
    expires_in: u64,
}

fn field<'a>(config: &'a Value, key: &str) -> &'a str {
    config[key].as_str().unwrap_or_default().trim()
}

fn host(config: &Value) -> Result<String, String> {
    let domain = field(config, "store_domain")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    let host = domain.strip_prefix("https://").unwrap_or(&domain);
    let shop = host
        .strip_suffix(".myshopify.com")
        .ok_or("无效的 Shopify 域名")?;
    if shop.is_empty() || !shop.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err("无效的 Shopify 域名".into());
    }
    Ok(host.to_owned())
}

fn credentials(config: &Value) -> Result<Credentials, String> {
    let id = field(config, "client_id");
    let secret = field(config, "client_secret");
    if id.is_empty() != secret.is_empty() {
        return Err("请同时填写 Shopify Client ID 和 Client Secret".into());
    }
    let secret = if id.is_empty() {
        field(config, "access_token")
    } else {
        secret
    };
    if secret.is_empty() || secret == MASK {
        return Err("请先配置 Shopify 凭证".into());
    }
    Ok(Credentials {
        host: host(config)?,
        id: id.to_owned(),
        secret: secret.to_owned(),
    })
}

fn masked(mut config: Value) -> Value {
    for key in ["access_token", "client_secret"] {
        if !field(&config, key).is_empty() {
            config[key] = json!(MASK);
        }
    }
    config
}

// 不将已保存的凭证带到另一个域名或 Client ID。
fn resolve(mut draft: Value, previous: &Value) -> Result<Value, String> {
    let destination = host(&draft)?;
    for key in ["access_token", "client_secret"] {
        if field(&draft, key) == MASK {
            if host(previous).ok().as_ref() != Some(&destination) {
                return Err("店铺域名已变更，请重新填写凭证或清空不用的凭证".into());
            }
            if key == "client_secret" && field(previous, "client_id") != field(&draft, "client_id")
            {
                return Err("Client ID 已变更，请重新填写 Client Secret".into());
            }
            draft[key] = previous[key].clone();
        }
    }
    credentials(&draft)?;
    Ok(draft)
}

async fn config_for(
    app: AppHandle,
    name: String,
    draft: Option<Value>,
    save: bool,
) -> Result<Value, String> {
    spawn_blocking(move || {
        let _lock = CONFIG_LOCK.blocking_lock();
        let store = app.store(STORE).map_err(|_| "无法读取本地店铺配置")?;
        let mut configs = store.get("configs").unwrap_or_else(|| json!([]));
        let rows = configs.as_array_mut().ok_or("店铺配置格式无效")?;
        let index = rows.iter().position(|row| row["name"] == name);
        let previous = index.map(|i| &rows[i]["config"]).unwrap_or(&Value::Null);
        let Some(input) = draft else {
            return Ok(previous.clone());
        };
        let next = resolve(input, previous)?;
        if save {
            if let Some(i) = index {
                rows[i]["config"] = next.clone();
            } else {
                rows.push(json!({"name": name, "config": next}));
            }
            let backup = store.get("configs");
            store.set("configs", configs);
            if store.save().is_err() {
                if let Some(old) = backup {
                    store.set("configs", old);
                } else {
                    store.delete("configs");
                }
                return Err("保存店铺配置失败".to_owned());
            }
        }
        Ok(next)
    })
    .await
    .map_err(|_| "读取店铺配置失败")?
}

#[command]
pub async fn load_shopify_config(app: AppHandle, name: String) -> Result<Value, String> {
    config_for(app, name, None, false).await.map(masked)
}

#[command]
pub async fn save_shopify_config(
    app: AppHandle,
    name: String,
    config: Value,
) -> Result<Value, String> {
    let result = config_for(app, name, Some(config), true).await?;
    *CACHE.lock().await = None;
    Ok(masked(result))
}

async fn exchange(client: &Client, key: &Credentials) -> Result<Grant, String> {
    let res = client
        .post(format!("https://{}/admin/oauth/access_token", key.host))
        .form(&[
            ("grant_type", "client_credentials"),
            ("client_id", &key.id),
            ("client_secret", &key.secret),
        ])
        .send()
        .await
        .map_err(|_| "Shopify 授权连接失败或超时")?;
    if !res.status().is_success() {
        return Err(format!(
            "Shopify 授权失败（HTTP {}），请检查 Client ID、Client Secret 和应用安装状态",
            res.status().as_u16()
        ));
    }
    let grant: Grant = res.json().await.map_err(|_| "Shopify 授权响应格式错误")?;
    if grant.access_token.is_empty() || grant.expires_in == 0 {
        return Err("Shopify 授权响应无效".into());
    }
    Ok(grant)
}

async fn token(
    client: &Client,
    key: &Credentials,
    rejected: Option<&str>,
) -> Result<String, String> {
    if key.id.is_empty() {
        return Ok(key.secret.clone());
    }
    // 在锁内换取令牌，避免并发订单、库存请求同时刷新。
    let mut cache = CACHE.lock().await;
    let now = Instant::now();
    if let Some(hit) = cache.as_ref() {
        if hit.key == *key && hit.renew_at > now && Some(hit.token.as_str()) != rejected {
            return Ok(hit.token.clone());
        }
    }
    let grant = exchange(client, key).await?;
    let ttl = grant.expires_in - 300.min(grant.expires_in / 2);
    *cache = Some(Cached {
        key: key.clone(),
        token: grant.access_token.clone(),
        renew_at: now
            .checked_add(Duration::from_secs(ttl))
            .ok_or("令牌有效期异常")?,
    });
    Ok(grant.access_token)
}

async fn graphql(config: &Value, body: String) -> Result<Value, String> {
    let key = credentials(config)?;
    let version = field(config, "api_version");
    if version.len() != 7
        || !version.bytes().enumerate().all(|(i, b)| {
            if i == 4 {
                b == b'-'
            } else {
                b.is_ascii_digit()
            }
        })
    {
        return Err("Shopify API 版本格式错误".into());
    }
    let client = Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "初始化 Shopify 请求失败")?;
    let url = format!("https://{}/admin/api/{version}/graphql.json", key.host);
    let mut access = token(&client, &key, None).await?;
    let mut retried = false;
    loop {
        let mut header = HeaderValue::from_str(&access).map_err(|_| "令牌格式错误")?;
        header.set_sensitive(true);
        let res = client
            .post(&url)
            .header("Content-Type", "application/json")
            .header("X-Shopify-Access-Token", header)
            .body(body.clone())
            .send()
            .await
            .map_err(|_| "Shopify 连接失败或超时")?;
        // 只对明确的 401 重取一次。超时和其他失败不重放写操作。
        if res.status() == StatusCode::UNAUTHORIZED && !retried && !key.id.is_empty() {
            retried = true;
            access = token(&client, &key, Some(&access)).await?;
            continue;
        }
        if !res.status().is_success() {
            return Err(format!("Shopify HTTP {}", res.status().as_u16()));
        }
        return res.json().await.map_err(|_| "Shopify 返回格式错误".into());
    }
}

#[command]
pub async fn take_graphql_client(
    app: AppHandle,
    name: String,
    json: String,
) -> Result<String, String> {
    let config = config_for(app, name, None, false).await?;
    let data = graphql(&config, json).await?;
    Response::new_result(1, Some(data), None)
}

#[command]
pub async fn test_shopify_connection(
    app: AppHandle,
    name: String,
    config: Value,
) -> Result<String, String> {
    let draft = config_for(app, name, Some(config), false).await?;
    let result = graphql(
        &draft,
        json!({"query":"query CheckShop { shop { myshopifyDomain } }"}).to_string(),
    )
    .await?;
    result["data"]["shop"]["myshopifyDomain"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "Shopify 店铺查询失败，请检查授权范围".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn legacy() -> Value {
        json!({"store_domain":"https://demo.myshopify.com/", "api_version":"2026-07","access_token":"legacy"})
    }

    #[test]
    fn legacy_configs_still_work_and_stay_masked() {
        let saved = legacy();
        let public = masked(saved.clone());
        assert_eq!(public["access_token"], MASK);
        assert_eq!(resolve(public, &saved).unwrap(), saved);
        let key = credentials(&saved).unwrap();
        assert!(key.id.is_empty());
        assert_eq!(key.secret, "legacy");
    }

    #[test]
    fn prefer_client_id_and_preserve_legacy_token() {
        let previous = legacy();
        let mut draft = masked(previous.clone());
        draft["client_id"] = json!("app");
        draft["client_secret"] = json!("new-secret");
        let saved = resolve(draft, &previous).unwrap();
        let key = credentials(&saved).unwrap();
        assert_eq!(key.id, "app");
        assert_eq!(key.secret, "new-secret");
        assert_eq!(saved["access_token"], "legacy");
        let mut public = masked(saved.clone());
        assert_eq!(public["client_secret"], MASK);
        assert_eq!(resolve(public.clone(), &saved).unwrap(), saved);
        public["client_secret"] = json!("");
        public["client_id"] = json!("");
        assert_eq!(
            credentials(&resolve(public, &saved).unwrap())
                .unwrap()
                .secret,
            "legacy"
        );
    }

    #[test]
    fn partial_credentials_never_fall_back() {
        let mut draft = legacy();
        draft["client_id"] = json!("app");
        assert!(credentials(&draft).is_err());
        draft["client_id"] = json!("");
        draft["client_secret"] = json!("secret");
        assert!(credentials(&draft).is_err());
        draft["client_id"] = json!("app");
        draft["access_token"] = json!("");
        assert!(credentials(&draft).is_ok());
    }

    #[test]
    fn masks_are_bound_to_shop_and_application() {
        let mut saved = legacy();
        saved["client_id"] = json!("app");
        saved["client_secret"] = json!("secret");
        let mut draft = masked(saved.clone());
        draft["client_id"] = json!("other");
        assert!(resolve(draft, &saved).is_err());
        let mut draft = masked(saved.clone());
        draft["store_domain"] = json!("other.myshopify.com");
        assert!(resolve(draft, &saved).is_err());
        for invalid in [
            "http://demo.myshopify.com",
            "example.com/demo.myshopify.com",
            "user@demo.myshopify.com",
        ] {
            saved["store_domain"] = json!(invalid);
            assert!(host(&saved).is_err());
        }
    }
}
