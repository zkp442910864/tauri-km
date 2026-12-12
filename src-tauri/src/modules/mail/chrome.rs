use super::config::{get_config, now_ms};
use super::types::{BindResult, MailAccount};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Default)]
pub struct BindState {
    pub codes: Mutex<HashMap<String, PendingCode>>,
    pub tokens: Mutex<HashMap<String, String>>,
    pub pids: Mutex<HashMap<String, i32>>,
}

pub struct PendingCode {
    pub account_id: String,
    pub expires_at: i64,
}

static BIND_STATE: OnceLock<BindState> = OnceLock::new();

fn bind_state() -> &'static BindState {
    BIND_STATE.get_or_init(BindState::default)
}

pub fn create_bind_code(account_id: &str) -> Result<String, String> {
    let code = format!("{}-{}", now_ms(), random_hex(16));
    let mut codes = bind_state().codes.lock().map_err(|err| err.to_string())?;
    codes.retain(|_, item| item.expires_at > now_ms());
    codes.insert(code.clone(), PendingCode {
        account_id: account_id.to_string(),
        expires_at: now_ms() + 60_000,
    });
    Ok(code)
}

pub fn consume_bind_code(code: &str) -> Result<BindResult, String> {
    let config = get_config()?;
    let state = bind_state();
    let account_id = {
        let mut codes = state.codes.lock().map_err(|err| err.to_string())?;
        let item = codes.remove(code).ok_or_else(|| "绑定码无效或已使用".to_string())?;
        if item.expires_at < now_ms() {
            return Err("绑定码已过期".into());
        }
        item.account_id
    };
    let account = config.accounts.iter().find(|item| item.id == account_id)
        .ok_or_else(|| "绑定账号不存在".to_string())?;
    let token = format!("mail-token-{}", random_hex(32));
    state.tokens.lock().map_err(|err| err.to_string())?.insert(token.clone(), account_id.clone());
    super::config::save_bind_token(&token, &account_id)?;
    Ok(BindResult {
        account_id,
        account_name: account.name.clone(),
        token,
        port: super::active_bridge_port(),
        mail_url: account.mail_url.clone(),
    })
}

pub fn account_by_token(token: &str) -> Result<String, String> {
    if let Some(account_id) = bind_state().tokens.lock().map_err(|err| err.to_string())?.get(token).cloned() {
        return Ok(account_id);
    }
    if let Ok(config) = get_config() {
        if let Some(account_id) = config.bind_tokens.get(token).cloned() {
            let _ = bind_state().tokens.lock().map(|mut map| {
                map.insert(token.to_string(), account_id.clone());
            });
            return Ok(account_id);
        }
    }
    Err("未绑定或 token 无效".to_string())
}

pub fn current_date() -> String {
    let days = now_ms() / 86_400_000;
    let (year, month, day) = civil_from_days(days);
    format!("{:04}-{:02}-{:02}", year, month, day)
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    (year + if month <= 2 { 1 } else { 0 }, month, day)
}

fn random_hex(bytes: usize) -> String {
    use std::io::Read;
    let mut buf = vec![0u8; bytes];
    let read_ok = std::fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut buf))
        .is_ok();
    if !read_ok {
        let seed = (now_ms() as u64) ^ ((std::process::id() as u64) << 32);
        for (index, slot) in buf.iter_mut().enumerate() {
            *slot = ((seed.wrapping_mul(6364136223846793005).wrapping_add(index as u64)) >> 24) as u8;
        }
    }
    buf.iter().map(|byte| format!("{:02x}", byte)).collect()
}

pub fn cft_version() -> String {
    include_str!("../../../../cft.version").trim().to_string()
}

pub fn bundled_cft_zip(resource_dir: &Path) -> Option<PathBuf> {
    let version = cft_version();
    let arch = if cfg!(target_arch = "aarch64") { "mac-arm64" } else { "mac-x64" };
    ["resources/cft", "resources", "", "cft"]
        .iter()
        .map(|prefix| resource_dir.join(prefix).join(format!("chrome-{}-{}.zip", arch, version)))
        .find(|path| path.exists())
}

pub async fn prepare_cft(app: &AppHandle) -> Result<PathBuf, String> {
    let version = cft_version();
    let dest_root = app.path().app_data_dir().map_err(|err| err.to_string())?
        .join("chrome-for-testing").join(&version);
    let binary = find_chrome_binary(&dest_root);
    if let Some(path) = binary {
        return Ok(path);
    }
    let _ = app.emit("mail://cft-progress", serde_json::json!({ "stage": "start", "version": version }));
    let zip = bundled_cft_zip(&app.path().resource_dir().map_err(|err| err.to_string())?)
        .ok_or_else(|| "未找到内置 Chrome for Testing 资源，请执行 pnpm cft:fetch".to_string())?;
    std::fs::create_dir_all(&dest_root).map_err(|err| err.to_string())?;
    let _ = app.emit("mail://cft-progress", serde_json::json!({ "stage": "extracting", "path": zip }));
    let extract_root = dest_root.clone();
    let output = tokio::task::spawn_blocking(move || {
        std::process::Command::new("ditto")
            .arg("-x").arg("-k").arg(zip).arg(&extract_root)
            .output()
    })
    .await
    .map_err(|err| format!("解压任务失败: {}", err))?
    .map_err(|err| format!("ditto 启动失败: {}", err))?;
    if !output.status.success() {
        return Err(format!("CfT 解压失败: {}", String::from_utf8_lossy(&output.stderr)));
    }
    let path = find_chrome_binary(&dest_root).ok_or_else(|| "CfT 解压后未找到可执行文件".to_string())?;
    let _ = app.emit("mail://cft-progress", serde_json::json!({ "stage": "done", "path": path }));
    Ok(path)
}

fn find_chrome_binary(root: &Path) -> Option<PathBuf> {
    let candidates = [
        root.join("chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
        root.join("chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
        root.join("chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
    ];
    candidates.into_iter().find(|path| path.exists())
}

fn is_branded_chrome(path: &Path) -> bool {
    let text = path.to_string_lossy().to_lowercase();
    text.contains("/google chrome.app/") && !text.contains("chrome for testing")
}

pub async fn launch_browser(app: &AppHandle, account: &MailAccount) -> Result<String, String> {
    let config = get_config()?;
    let chrome = resolve_chrome_path(app, account, &config.cft_path).await?;
    if is_branded_chrome(&chrome) {
        return Err("检测到官方品牌 Chrome，拒绝启动；请使用 Chrome for Testing".into());
    }
    let profile = account_profile_dir(app, account)?;
    std::fs::create_dir_all(&profile).map_err(|err| format!("浏览器用户目录创建失败: {}", err))?;
    if singleton_lock_alive(&profile) {
        return Err("该账号浏览器已在运行（SingletonLock 存活）".into());
    }
    let ext_dir = app.path().resource_dir().map_err(|err| err.to_string())?
        .join("resources/chrome-extension/dist");
    let code = create_bind_code(&account.id)?;
    let port = super::active_bridge_port();
    let mut args = vec![
        format!("--user-data-dir={}", profile.to_string_lossy()),
        format!("--load-extension={}", ext_dir.to_string_lossy()),
        "--no-first-run".to_string(),
        "--no-default-browser-check".to_string(),
        format!("http://127.0.0.1:{}/bind?code={}", port, code),
    ];
    if account.remote_debugging.enabled {
        args.push(format!("--remote-debugging-port={}", account.remote_debugging.port));
    }
    let mut child = tokio::task::spawn_blocking(move || {
        std::process::Command::new(chrome).args(args).spawn()
    })
    .await
    .map_err(|err| format!("浏览器启动任务失败: {}", err))?
    .map_err(|err| format!("浏览器启动失败: {}", err))?;
    let child_pid = child.id() as i32;
    if let Ok(mut pids) = bind_state().pids.lock() {
        pids.insert(account.id.clone(), child_pid);
    }
    let account_id_for_wait = account.id.clone();
    std::thread::spawn(move || {
        let _ = child.wait();
        if let Ok(mut pids) = bind_state().pids.lock() {
            if pids.get(&account_id_for_wait).copied() == Some(child_pid) {
                pids.remove(&account_id_for_wait);
            }
        }
    });
    Ok(format!("已启动 {} 的浏览器", account.name))
}

fn account_profile_dir(app: &AppHandle, account: &MailAccount) -> Result<PathBuf, String> {
    if account.profile_dir.trim().is_empty() {
        Ok(app
            .path()
            .app_data_dir()
            .map_err(|err| err.to_string())?
            .join("mail-profiles")
            .join(&account.id))
    } else {
        Ok(PathBuf::from(account.profile_dir.trim()))
    }
}

pub fn exit_browser(app: &AppHandle, account_id: &str) -> Result<bool, String> {
    let config = get_config()?;
    let account = config
        .accounts
        .iter()
        .find(|item| item.id == account_id)
        .ok_or_else(|| "账号不存在".to_string())?;
    let profile = account_profile_dir(app, account)?;
    let pid = singleton_lock_pid(&profile).or_else(|| {
        bind_state()
            .pids
            .lock()
            .ok()
            .and_then(|map| map.get(account_id).copied())
            .filter(|id| pid_alive(*id))
    });
    let Some(target_pid) = pid else {
        return Ok(false);
    };
    if let Ok(mut pids) = bind_state().pids.lock() {
        pids.remove(account_id);
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(tokio::time::Duration::from_millis(60)).await;
        let _ = std::process::Command::new("kill")
            .arg("-TERM")
            .arg(target_pid.to_string())
            .output();
    });
    Ok(true)
}

async fn resolve_chrome_path(app: &AppHandle, account: &MailAccount, global: &str) -> Result<PathBuf, String> {
    for candidate in [&account.chrome_path, global] {
        if !candidate.trim().is_empty() {
            let path = PathBuf::from(candidate.trim());
            if path.exists() {
                return Ok(path);
            }
            return Err(format!("指定的浏览器路径不存在: {}", candidate));
        }
    }
    prepare_cft(app).await
}

fn parse_singleton_lock_pid(raw: &str) -> Option<i32> {
    raw.rsplit('-')
        .next()
        .and_then(|item| item.trim().parse::<i32>().ok())
        .filter(|pid| *pid > 0)
}

fn pid_alive(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    let output = std::process::Command::new("kill").arg("-0").arg(pid.to_string()).output();
    output.map(|item| item.status.success()).unwrap_or(false)
}

fn singleton_lock_pid(profile: &Path) -> Option<i32> {
    let lock = profile.join("SingletonLock");
    let target = std::fs::read_link(&lock)
        .ok()
        .map(|path| path.to_string_lossy().to_string())
        .or_else(|| std::fs::read_to_string(&lock).ok());
    let content = target?;
    let pid = parse_singleton_lock_pid(&content)?;
    if pid_alive(pid) {
        Some(pid)
    } else {
        None
    }
}

fn singleton_lock_alive(profile: &Path) -> bool {
    singleton_lock_pid(profile).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn date_format_is_iso() {
        let date = current_date();
        assert_eq!(date.len(), 10);
        assert_eq!(date.chars().nth(4), Some('-'));
    }

    #[test]
    fn rejects_branded_chrome() {
        assert!(is_branded_chrome(Path::new("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")));
        assert!(!is_branded_chrome(Path::new("/cft/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing")));
    }

    #[test]
    fn parses_singleton_lock_pid_and_detects_symlink() {
        assert_eq!(parse_singleton_lock_pid("MacBook-Pro.local-12345"), Some(12345));
        assert_eq!(parse_singleton_lock_pid("invalid"), None);
        assert_eq!(parse_singleton_lock_pid("host-0"), None);

        let temp_dir = std::env::temp_dir().join(format!("mail-singleton-test-{}", random_hex(8)));
        std::fs::create_dir_all(&temp_dir).expect("create temp dir");
        let lock = temp_dir.join("SingletonLock");
        #[cfg(unix)]
        {
            let target = format!("localhost-{}", std::process::id());
            std::os::unix::fs::symlink(target, &lock).expect("create symlink");
            assert!(singleton_lock_alive(&temp_dir));
        }
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn random_hex_has_expected_length_and_entropy() {
        let first = random_hex(32);
        let second = random_hex(32);
        assert_eq!(first.len(), 64);
        assert_ne!(first, second);
    }
}
