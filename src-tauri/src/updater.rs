use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

pub const REPO_OWNER: &str = "mohen-ink";
pub const REPO_NAME: &str = "antigravity-stats-webui";
pub const MANIFEST_URL: &str =
    "https://github.com/mohen-ink/antigravity-stats-webui/releases/latest/download/latest.json";
pub const RELEASES_PAGE_URL: &str =
    "https://github.com/mohen-ink/antigravity-stats-webui/releases/latest";

#[derive(Debug, Clone, Deserialize)]
struct ReleaseAssetEntry {
    name: String,
    url: String,
    sha256: String,
    #[serde(default)]
    size: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
struct ReleaseManifest {
    version: String,
    #[serde(default)]
    tag: Option<String>,
    #[serde(default)]
    pub_date: Option<String>,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    assets: HashMap<String, ReleaseAssetEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub tag: String,
    pub has_update: bool,
    pub pub_date: Option<String>,
    pub notes: String,
    pub release_url: String,
    pub install_mode: String,
    pub asset_name: Option<String>,
    pub download_url: Option<String>,
    pub raw_download_url: Option<String>,
    pub sha256: Option<String>,
    pub size: Option<u64>,
    pub mirror_used: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
    pub phase: String, // "downloading" | "verifying" | "installing"
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: Option<f64>,
}

pub fn current_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

pub fn detect_install_mode() -> &'static str {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if dir.join("uninstall.exe").exists() {
                return "nsis";
            }
            if dir.join("Uninstall Antigravity Stats.lnk").exists() {
                return "msi";
            }
            if let Ok(entries) = fs::read_dir(dir) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                    if name.starts_with("uninstall") && name.ends_with(".lnk") {
                        return "msi";
                    }
                }
            }
            #[cfg(windows)]
            {
                let dir_lower = dir.to_string_lossy().to_ascii_lowercase();
                if dir_lower.contains("\\program files\\")
                    || dir_lower.contains("\\program files (x86)\\")
                {
                    return "msi";
                }
            }
        }
    }
    "portable"
}

pub fn normalize_mirror_input(mirror: &str) -> String {
    let trimmed = mirror.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.contains("{url}") {
        return trimmed.to_string();
    }
    let with_scheme = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("https://{}", trimmed)
    };
    if with_scheme.ends_with('/') {
        with_scheme
    } else {
        format!("{}/", with_scheme)
    }
}

pub fn apply_mirror_url(raw_url: &str, mirror: &str) -> String {
    let norm = normalize_mirror_input(mirror);
    if norm.is_empty() {
        return raw_url.to_string();
    }
    if norm.contains("{url}") {
        return norm.replace("{url}", raw_url);
    }
    format!("{}{}", norm, raw_url)
}

fn parse_semver_tuple(v: &str) -> Option<(u64, u64, u64)> {
    let clean = v.trim().trim_start_matches(['v', 'V']);
    let core = clean.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver_tuple(current), parse_semver_tuple(latest)) {
        (Some(c), Some(l)) => l > c,
        _ => false,
    }
}

fn build_http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent(format!("antigravity-stats/{}", current_app_version()))
        .build()
        .map_err(|e| format!("初始化网络客户端失败: {}", e))
}

pub async fn check_for_updates(mirror_url: Option<String>) -> Result<UpdateCheckResult, String> {
    let mirror = normalize_mirror_input(mirror_url.as_deref().unwrap_or(""));
    let manifest_url = apply_mirror_url(MANIFEST_URL, &mirror);

    let client = build_http_client(20)?;
    let resp = client
        .get(&manifest_url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("无法连接更新源 ({}): {}", manifest_url, e))?;

    let status = resp.status();
    if status.as_u16() == 404 {
        return Err("仓库尚未发布任何带 latest.json 的 Release 版本（HTTP 404）".to_string());
    }
    if !status.is_success() {
        return Err(format!("更新源返回异常状态码 HTTP {}", status.as_u16()));
    }

    let body = resp
        .text()
        .await
        .map_err(|e| format!("读取更新清单失败: {}", e))?;

    let manifest: ReleaseManifest = serde_json::from_str(&body).map_err(|_| {
        "更新清单格式无效（加速源可能返回了错误页或限流页，请尝试切换加速源或使用直连）"
            .to_string()
    })?;

    let current = current_app_version();
    let latest_bare = manifest.version.trim().trim_start_matches(['v', 'V']).to_string();
    let tag = manifest
        .tag
        .unwrap_or_else(|| format!("v{}", latest_bare));
    let has_update = is_newer_version(&current, &latest_bare);

    let mode = detect_install_mode();
    let (selected_mode, asset) = match mode {
        "msi" => {
            if let Some(a) = manifest.assets.get("windows-x86_64-msi") {
                ("msi", Some(a))
            } else if let Some(a) = manifest.assets.get("windows-x86_64-nsis") {
                ("nsis", Some(a))
            } else if let Some(a) = manifest.assets.get("windows-x86_64-portable") {
                ("portable", Some(a))
            } else {
                ("msi", None)
            }
        }
        "nsis" => {
            if let Some(a) = manifest.assets.get("windows-x86_64-nsis") {
                ("nsis", Some(a))
            } else if let Some(a) = manifest.assets.get("windows-x86_64-msi") {
                ("msi", Some(a))
            } else if let Some(a) = manifest.assets.get("windows-x86_64-portable") {
                ("portable", Some(a))
            } else {
                ("nsis", None)
            }
        }
        _ => {
            if let Some(a) = manifest.assets.get("windows-x86_64-portable") {
                ("portable", Some(a))
            } else if let Some(a) = manifest.assets.get("windows-x86_64-nsis") {
                ("nsis", Some(a))
            } else if let Some(a) = manifest.assets.get("windows-x86_64-msi") {
                ("msi", Some(a))
            } else {
                ("portable", None)
            }
        }
    };

    let (asset_name, download_url, raw_download_url, sha256, size) = match asset {
        Some(a) => (
            Some(a.name.clone()),
            Some(apply_mirror_url(&a.url, &mirror)),
            Some(a.url.clone()),
            Some(a.sha256.clone()),
            a.size,
        ),
        None => (None, None, None, None, None),
    };

    let release_url = format!(
        "https://github.com/{}/{}/releases/tag/{}",
        REPO_OWNER, REPO_NAME, tag
    );

    Ok(UpdateCheckResult {
        current_version: current,
        latest_version: latest_bare,
        tag,
        has_update,
        pub_date: manifest.pub_date,
        notes: manifest.notes,
        release_url,
        install_mode: selected_mode.to_string(),
        asset_name,
        download_url,
        raw_download_url,
        sha256,
        size,
        mirror_used: mirror,
    })
}

fn sanitize_filename(name: &str) -> String {
    let base = Path::new(name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("antigravity-stats-update.exe");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "antigravity-stats-update.exe".to_string()
    } else {
        cleaned
    }
}

fn emit_progress(app: &AppHandle, evt: UpdateProgressEvent) {
    let _ = app.emit("update-download-progress", evt);
}

#[cfg(windows)]
fn spawn_detached_nsis(installer_path: &Path) -> Result<(), String> {
    Command::new(installer_path)
        .args(["/P", "/UPDATE", "/R"])
        .spawn()
        .map_err(|e| format!("启动安装程序失败: {}", e))?;
    Ok(())
}

#[cfg(windows)]
fn spawn_detached_msi(msi_path: &Path, update_dir: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    let current_exe =
        std::env::current_exe().map_err(|e| format!("无法获取当前程序路径: {}", e))?;
    let pid = std::process::id();
    let script_path = update_dir.join("apply-msi-update.cmd");

    let cur_str = current_exe.to_string_lossy().replace('%', "%%");
    let msi_str = msi_path.to_string_lossy().replace('%', "%%");

    // Wait for current process to exit cleanly, run passive MSI upgrade, then relaunch app.
    let script = format!(
        "@echo off\r\n\
        chcp 65001 >nul\r\n\
        set \"TARGET={cur}\"\r\n\
        set \"MSI_FILE={msi}\"\r\n\
        set /a RETRIES=0\r\n\
        :wait_loop\r\n\
        tasklist /FI \"PID eq {pid}\" 2>nul | find /I \"{pid}\" >nul\r\n\
        if %errorlevel%==0 (\r\n\
          set /a RETRIES+=1\r\n\
          if %RETRIES% GEQ 45 goto run_msi\r\n\
          ping -n 2 127.0.0.1 >nul\r\n\
          goto wait_loop\r\n\
        )\r\n\
        :run_msi\r\n\
        msiexec /i \"%MSI_FILE%\" /passive /norestart\r\n\
        if %errorlevel%==0 goto relaunch\r\n\
        if %errorlevel%==3010 goto relaunch\r\n\
        goto cleanup\r\n\
        :relaunch\r\n\
        if exist \"%TARGET%\" start \"\" \"%TARGET%\"\r\n\
        :cleanup\r\n\
        del /F /Q \"%MSI_FILE%\" >nul 2>&1\r\n\
        del /F /Q \"%~f0\" >nul 2>&1\r\n",
        cur = cur_str,
        msi = msi_str,
        pid = pid,
    );

    fs::write(&script_path, script.as_bytes())
        .map_err(|e| format!("写入 MSI 更新脚本失败: {}", e))?;

    Command::new("cmd")
        .args(["/C", &script_path.to_string_lossy()])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("启动 MSI 安装程序失败: {}", e))?;
    Ok(())
}

#[cfg(windows)]
fn spawn_portable_self_replace(
    downloaded_exe: &Path,
    update_dir: &Path,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    let current_exe =
        std::env::current_exe().map_err(|e| format!("无法获取当前程序路径: {}", e))?;
    let pid = std::process::id();
    let script_path = update_dir.join("apply-update.cmd");

    let cur_str = current_exe.to_string_lossy().replace('%', "%%");
    let new_str = downloaded_exe.to_string_lossy().replace('%', "%%");

    // Wait for current PID to exit, swap binary, relaunch, then remove helper script.
    let script = format!(
        "@echo off\r\n\
        chcp 65001 >nul\r\n\
        set \"TARGET={cur}\"\r\n\
        set \"SOURCE={new}\"\r\n\
        set /a RETRIES=0\r\n\
        :wait_loop\r\n\
        tasklist /FI \"PID eq {pid}\" 2>nul | find /I \"{pid}\" >nul\r\n\
        if %errorlevel%==0 (\r\n\
          set /a RETRIES+=1\r\n\
          if %RETRIES% GEQ 60 goto do_replace\r\n\
          ping -n 2 127.0.0.1 >nul\r\n\
          goto wait_loop\r\n\
        )\r\n\
        :do_replace\r\n\
        ping -n 2 127.0.0.1 >nul\r\n\
        move /Y \"%SOURCE%\" \"%TARGET%\" >nul 2>&1\r\n\
        if errorlevel 1 (\r\n\
          copy /Y \"%SOURCE%\" \"%TARGET%\" >nul 2>&1\r\n\
          del /F /Q \"%SOURCE%\" >nul 2>&1\r\n\
        )\r\n\
        start \"\" \"%TARGET%\"\r\n\
        del /F /Q \"%~f0\" >nul 2>&1\r\n",
        cur = cur_str,
        new = new_str,
        pid = pid,
    );

    fs::write(&script_path, script.as_bytes())
        .map_err(|e| format!("写入更新脚本失败: {}", e))?;

    Command::new("cmd")
        .args(["/C", &script_path.to_string_lossy()])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("启动更新脚本失败: {}", e))?;
    Ok(())
}

pub async fn download_and_install_update(
    app: &AppHandle,
    download_url: String,
    asset_name: String,
    expected_sha256: String,
    install_mode: String,
) -> Result<PathBuf, String> {
    let expected_hex = expected_sha256.trim().to_ascii_lowercase();
    if expected_hex.len() != 64 || !expected_hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("更新清单缺少有效的 SHA-256 校验值，已拒绝安装".to_string());
    }

    let update_dir = std::env::temp_dir().join("antigravity-stats-update");
    fs::create_dir_all(&update_dir).map_err(|e| format!("创建临时更新目录失败: {}", e))?;

    let target_file = update_dir.join(sanitize_filename(&asset_name));
    let _ = fs::remove_file(&target_file);

    let client = build_http_client(300)?;
    let resp = client
        .get(&download_url)
        .send()
        .await
        .map_err(|e| format!("下载更新包失败: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!(
            "下载更新包失败，服务器返回 HTTP {}",
            resp.status().as_u16()
        ));
    }

    let total = resp.content_length();
    let mut file = File::create(&target_file).map_err(|e| format!("创建临时文件失败: {}", e))?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut header_bytes = Vec::with_capacity(8);
    let mut last_emit = Instant::now();

    emit_progress(
        app,
        UpdateProgressEvent {
            phase: "downloading".to_string(),
            downloaded: 0,
            total,
            percent: Some(0.0),
        },
    );

    let mut stream = resp.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|e| {
            let _ = fs::remove_file(&target_file);
            format!("下载中断: {}", e)
        })?;
        if header_bytes.len() < 8 {
            let need = 8 - header_bytes.len();
            header_bytes.extend_from_slice(&chunk[..chunk.len().min(need)]);
        }
        file.write_all(&chunk).map_err(|e| {
            let _ = fs::remove_file(&target_file);
            format!("写入更新包失败: {}", e)
        })?;
        hasher.update(&chunk);
        downloaded += chunk.len() as u64;

        if last_emit.elapsed() >= Duration::from_millis(90) {
            let pct = total.map(|t| {
                if t > 0 {
                    ((downloaded as f64 / t as f64) * 100.0).min(100.0)
                } else {
                    0.0
                }
            });
            emit_progress(
                app,
                UpdateProgressEvent {
                    phase: "downloading".to_string(),
                    downloaded,
                    total,
                    percent: pct,
                },
            );
            last_emit = Instant::now();
        }
    }

    file.flush()
        .map_err(|e| format!("刷新更新包缓存失败: {}", e))?;
    drop(file);

    emit_progress(
        app,
        UpdateProgressEvent {
            phase: "verifying".to_string(),
            downloaded,
            total: total.or(Some(downloaded)),
            percent: Some(100.0),
        },
    );

    // Reject HTML error pages or invalid binaries immediately
    const MSI_MAGIC: [u8; 8] = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
    let valid_magic = if install_mode == "msi" {
        header_bytes.as_slice() == MSI_MAGIC
    } else {
        header_bytes.len() >= 2 && &header_bytes[..2] == b"MZ"
    };
    if !valid_magic {
        let _ = fs::remove_file(&target_file);
        return Err(
            "下载到的文件格式无效（加速源可能异常，请更换加速源或切换直连）".to_string(),
        );
    }

    let digest = hasher.finalize();
    let actual_hex: String = digest.iter().map(|b| format!("{:02x}", b)).collect();
    if actual_hex != expected_hex {
        let _ = fs::remove_file(&target_file);
        return Err(
            "安装包 SHA-256 校验失败，已中止安装（请更换加速源或使用直连重试）".to_string(),
        );
    }

    emit_progress(
        app,
        UpdateProgressEvent {
            phase: "installing".to_string(),
            downloaded,
            total: total.or(Some(downloaded)),
            percent: Some(100.0),
        },
    );

    #[cfg(windows)]
    {
        match install_mode.as_str() {
            "msi" => spawn_detached_msi(&target_file, &update_dir)?,
            "nsis" => spawn_detached_nsis(&target_file)?,
            _ => spawn_portable_self_replace(&target_file, &update_dir)?,
        }
    }

    #[cfg(not(windows))]
    {
        let _ = (&install_mode, &update_dir);
        return Err("当前自动安装仅支持 Windows 桌面端，请前往 Release 页面手动下载".to_string());
    }

    Ok(target_file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_mirror_url_rewriting() {
        let raw = "https://github.com/mohen-ink/antigravity-stats-webui/releases/latest/download/latest.json";
        assert_eq!(apply_mirror_url(raw, ""), raw);
        assert_eq!(apply_mirror_url(raw, "   "), raw);
        assert_eq!(
            apply_mirror_url(raw, "https://gh-proxy.com"),
            format!("https://gh-proxy.com/{}", raw)
        );
        assert_eq!(
            apply_mirror_url(raw, "https://ghfast.top/"),
            format!("https://ghfast.top/{}", raw)
        );
        assert_eq!(
            apply_mirror_url(raw, "ghproxy.net"),
            format!("https://ghproxy.net/{}", raw)
        );
        assert_eq!(
            apply_mirror_url(raw, "https://worker.example.com/proxy?url={url}"),
            format!("https://worker.example.com/proxy?url={}", raw)
        );
    }

    #[test]
    fn test_semver_comparison() {
        assert!(is_newer_version("1.0.0", "1.0.1"));
        assert!(is_newer_version("1.0.0", "v1.1.0"));
        assert!(is_newer_version("1.2.9", "1.10.0"));
        assert!(is_newer_version("1.9.9", "2.0.0"));
        assert!(!is_newer_version("1.0.0", "1.0.0"));
        assert!(!is_newer_version("1.0.0", "v1.0.0"));
        assert!(!is_newer_version("1.2.0", "1.1.9"));
    }
}
