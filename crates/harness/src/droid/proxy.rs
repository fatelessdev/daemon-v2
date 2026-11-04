//! The local model proxy Droid's custom models point at (CLIProxyAPI): kept
//! running, and signed in to on demand.
//!
//! - `CLIPROXY_EXECUTABLE` names `cli-proxy-api`, `CLIPROXY_CONFIG` its
//!   config.yaml (default: config.yaml beside the executable). With neither
//!   set and no `cli-proxy-api` on PATH there is no proxy and nothing here
//!   runs.
//! - [`prewarm`] starts it when Zeron starts, and every Droid launch checks
//!   again ([`ensure_running`]). It is started detached and outlives Zeron, so
//!   the `droid` CLI keeps working; the next start finds it already listening.
//! - A run whose model goes through the proxy but is missing from the
//!   proxy's `/v1/models` needs a sign-in the proxy has lost (or never had).
//!   [`sign_in_needed`] names the provider; [`SignIn::run`] runs the proxy's
//!   own `-<provider>-login`, which opens the browser, and waits for the
//!   model to appear.
use std::{
    net::{SocketAddr, TcpStream, ToSocketAddrs},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use serde_json::Value;
use tokio::io::AsyncBufReadExt;

use crate::HarnessError;

const START_TIMEOUT: Duration = Duration::from_secs(15);
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// How long a finished sign-in may take to show up in the model list (the
/// proxy picks new credential files up by watching its auth directory).
const RELOAD_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the chat notice waits for the login to print its URL.
const URL_WAIT: Duration = Duration::from_secs(5);

/// Where the proxy is and what it listens on.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Proxy {
    exe: PathBuf,
    config: PathBuf,
    host: String,
    port: u16,
}

impl Proxy {
    /// The configured proxy, if there is one.
    pub fn locate() -> Option<Self> {
        let exe = std::env::var_os("CLIPROXY_EXECUTABLE")
            .map(PathBuf::from)
            .filter(|p| p.is_file())
            .or_else(|| crate::executable::find_on_paths("cli-proxy-api", Vec::new()))?;
        let config = std::env::var_os("CLIPROXY_CONFIG")
            .map(PathBuf::from)
            .unwrap_or_else(|| exe.with_file_name("config.yaml"));
        let yaml = std::fs::read_to_string(&config).ok()?;
        let (host, port) = listen_address(&yaml);
        Some(Self {
            exe,
            config,
            host,
            port,
        })
    }

    fn address(&self) -> Option<SocketAddr> {
        (self.host.as_str(), self.port).to_socket_addrs().ok()?.next()
    }

    fn listening(&self) -> bool {
        self.address().is_some_and(|addr| {
            TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok()
        })
    }

    /// Whether `base_url` (a custom model's) is this proxy.
    fn serves(&self, base_url: &str) -> bool {
        let Some(rest) = base_url
            .strip_prefix("http://")
            .or_else(|| base_url.strip_prefix("https://"))
        else {
            return false;
        };
        let authority = rest.split('/').next().unwrap_or_default();
        let Some((host, port)) = authority.rsplit_once(':') else {
            return false;
        };
        port.parse() == Ok(self.port)
            && (host == self.host || (is_loopback(host) && is_loopback(&self.host)))
    }

    /// Start the proxy unless something already listens on its port, then
    /// wait for it to accept connections.
    fn ensure_running(&self) -> Result<(), HarnessError> {
        if self.listening() {
            return Ok(());
        }
        let dir = self.config.parent().unwrap_or(Path::new("."));
        let log = std::fs::File::create(dir.join("proxy.log"))?;
        let mut cmd = std::process::Command::new(&self.exe);
        cmd.arg("-config")
            .arg(&self.config)
            .current_dir(dir)
            .stdin(std::process::Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log);
        detach(&mut cmd);
        cmd.spawn().map_err(|e| {
            HarnessError::Protocol(format!(
                "could not start the model proxy {}: {e}",
                self.exe.display()
            ))
        })?;
        let deadline = Instant::now() + START_TIMEOUT;
        while Instant::now() < deadline {
            if self.listening() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        Err(HarnessError::Protocol(format!(
            "the model proxy did not start listening on {}:{} (see {})",
            self.host,
            self.port,
            dir.join("proxy.log").display()
        )))
    }
}

/// The proxy, when a custom model in this Droid home goes through it.
fn used_by(factory_home: &Path) -> Option<Proxy> {
    let proxy = Proxy::locate()?;
    rows(factory_home)
        .iter()
        .any(|row| proxy.serves(&row.base_url))
        .then_some(proxy)
}

/// Start the proxy in the background at Zeron startup, when Droid uses it.
pub fn prewarm() {
    let _ = std::thread::Builder::new()
        .name("zeron-model-proxy".into())
        .spawn(|| {
            if let Some(proxy) = used_by(&super::factory_home(&Default::default()))
                && let Err(error) = proxy.ensure_running()
            {
                tracing::warn!("model proxy: {error}");
            }
        });
}

/// Before a Droid launch: the proxy is up, if Droid uses one.
pub(super) async fn ensure_running(factory_home: PathBuf) -> Result<(), HarnessError> {
    tokio::task::spawn_blocking(move || match used_by(&factory_home) {
        Some(proxy) => proxy.ensure_running(),
        None => Ok(()),
    })
    .await
    .map_err(|e| HarnessError::Protocol(format!("model proxy check failed: {e}")))?
}

/// A sign-in a run's model is waiting for.
#[derive(Debug, PartialEq)]
pub(super) struct SignIn {
    proxy: Proxy,
    row: Row,
    provider: Provider,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Provider {
    name: &'static str,
    flag: &'static str,
}

/// The proxy's OAuth logins, by the model families they serve.
fn provider(model: &str) -> Option<Provider> {
    let model = model.to_ascii_lowercase();
    let (name, flag) = if model.starts_with("gemini") {
        ("Antigravity", "-antigravity-login")
    } else if model.starts_with("claude") {
        ("Claude", "-claude-login")
    } else if model.starts_with("gpt") || model.contains("codex") {
        ("Codex", "-codex-login")
    } else if model.starts_with("grok") {
        ("xAI", "-xai-login")
    } else if model.starts_with("kimi") {
        ("Kimi", "-kimi-login")
    } else {
        return None;
    };
    Some(Provider { name, flag })
}

/// A custom model row from Droid's settings.
#[derive(Clone, Debug, PartialEq)]
struct Row {
    model: String,
    display: String,
    base_url: String,
    api_key: String,
}

/// Custom model rows by id; settings.local.json's first, as Droid layers them.
fn custom_rows(settings: &Value) -> Vec<(String, Row)> {
    let rows = settings["customModels"].as_array().into_iter().flatten();
    rows.map(|row| {
        let text = |key: &str| row[key].as_str().unwrap_or_default().to_owned();
        let display = Some(text("displayName"))
            .filter(|d| !d.is_empty())
            .unwrap_or_else(|| text("model"));
        let parsed = Row {
            model: text("model"),
            display,
            base_url: text("baseUrl"),
            api_key: text("apiKey"),
        };
        (text("id"), parsed)
    })
    .collect()
}

fn rows_by_id(factory_home: &Path) -> Vec<(String, Row)> {
    ["settings.local.json", "settings.json"]
        .iter()
        .filter_map(|name| std::fs::read_to_string(factory_home.join(name)).ok())
        .filter_map(|text| serde_json::from_str::<Value>(&text).ok())
        .flat_map(|settings| custom_rows(&settings))
        .collect()
}

fn rows(factory_home: &Path) -> Vec<Row> {
    rows_by_id(factory_home).into_iter().map(|(_, row)| row).collect()
}

#[cfg(test)]
fn custom_row(settings: &Value, id: &str) -> Option<Row> {
    custom_rows(settings)
        .into_iter()
        .find_map(|(row_id, row)| (row_id == id).then_some(row))
}

/// The sign-in `model_id` needs first, if its model goes through the proxy
/// and the proxy does not offer it. Anything unknown (no proxy, an API-key
/// provider, a proxy that does not answer) is left for the run to report.
pub(super) async fn sign_in_needed(factory_home: &Path, model_id: Option<&str>) -> Option<SignIn> {
    let id = model_id?;
    let (_, row) = rows_by_id(factory_home)
        .into_iter()
        .find(|(row_id, _)| row_id == id)?;
    let proxy = Proxy::locate()?;
    if !proxy.serves(&row.base_url) {
        return None;
    }
    let provider = provider(&row.model)?;
    let offered = offered_models(&row).await.ok()?;
    (!offered.iter().any(|m| m == &row.model)).then_some(SignIn {
        proxy,
        row,
        provider,
    })
}

async fn offered_models(row: &Row) -> Result<Vec<String>, reqwest::Error> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()?;
    let body: Value = client
        .get(format!("{}/models", row.base_url.trim_end_matches('/')))
        .bearer_auth(&row.api_key)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    Ok(body["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| m["id"].as_str().map(str::to_owned))
        .collect())
}

impl SignIn {
    /// What the chat shows while the browser sign-in is open.
    pub fn notice(&self, url: Option<&str>) -> String {
        let mut notice = format!(
            "{} needs a {} sign-in. Finish it in the browser window that just opened; the \
             run continues once it's done.",
            self.row.display, self.provider.name
        );
        if let Some(url) = url {
            notice.push_str(&format!(" If no window opened, sign in here: {url}"));
        }
        notice
    }

    fn failed(&self, why: String) -> HarnessError {
        HarnessError::Protocol(format!("{} sign-in failed: {why}", self.provider.name))
    }

    /// Start the proxy's login, which opens the browser.
    pub fn start(&self) -> Result<Login<'_>, HarnessError> {
        let mut cmd = tokio::process::Command::new(&self.proxy.exe);
        cmd.arg("-config")
            .arg(&self.proxy.config)
            .arg(self.provider.flag)
            .current_dir(self.proxy.config.parent().unwrap_or(Path::new(".")))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
        let mut child = cmd.spawn().map_err(|e| self.failed(e.to_string()))?;
        let (tx, lines) = tokio::sync::mpsc::unbounded_channel();
        for pipe in [
            Box::new(child.stdout.take().expect("piped stdout")) as Box<dyn tokio::io::AsyncRead + Send + Unpin>,
            Box::new(child.stderr.take().expect("piped stderr")),
        ] {
            let tx = tx.clone();
            tokio::spawn(async move {
                let mut pipe = tokio::io::BufReader::new(pipe).lines();
                while let Ok(Some(line)) = pipe.next_line().await {
                    if tx.send(line).is_err() {
                        break;
                    }
                }
            });
        }
        Ok(Login {
            sign_in: self,
            child,
            lines,
            last: String::new(),
        })
    }
}

/// A running proxy login. Dropping it ends the login.
pub(super) struct Login<'a> {
    sign_in: &'a SignIn,
    child: tokio::process::Child,
    lines: tokio::sync::mpsc::UnboundedReceiver<String>,
    last: String,
}

impl Login<'_> {
    fn read(&mut self, line: String) -> Option<String> {
        let url = sign_in_url(&line);
        if !line.trim().is_empty() {
            self.last = line;
        }
        url
    }

    /// The sign-in page's URL, if the login prints one soon.
    pub async fn url(&mut self) -> Option<String> {
        tokio::time::timeout(URL_WAIT, async {
            while let Some(line) = self.lines.recv().await {
                if let Some(url) = self.read(line) {
                    return Some(url);
                }
            }
            None
        })
        .await
        .ok()
        .flatten()
    }

    /// Wait for the browser sign-in, then for the proxy to offer the model.
    pub async fn finish(mut self) -> Result<(), HarnessError> {
        let sign_in = self.sign_in;
        let status = tokio::time::timeout(SIGN_IN_TIMEOUT, async {
            while let Some(line) = self.lines.recv().await {
                self.read(line);
            }
            self.child.wait().await
        })
        .await
        .map_err(|_| sign_in.failed("timed out waiting for the browser sign-in".into()))?
        .map_err(|e| sign_in.failed(e.to_string()))?;
        if !status.success() {
            return Err(sign_in.failed(if self.last.is_empty() {
                format!("the login exited with {status}")
            } else {
                std::mem::take(&mut self.last)
            }));
        }
        let deadline = Instant::now() + RELOAD_TIMEOUT;
        loop {
            if offered_models(&sign_in.row)
                .await
                .is_ok_and(|models| models.contains(&sign_in.row.model))
            {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(sign_in.failed(format!(
                    "signed in, but the proxy still does not offer {}",
                    sign_in.row.model
                )));
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }
}

/// The first http(s) URL on a line the login printed.
fn sign_in_url(line: &str) -> Option<String> {
    let start = line.find("https://").or_else(|| line.find("http://"))?;
    let url = line[start..]
        .split(|c: char| c.is_whitespace() || c == '"' || c == '\'')
        .next()?;
    // The local callback listener is not the sign-in page.
    (!url.contains("://localhost") && !url.contains("://127.0.0.1")).then(|| url.to_owned())
}

/// `host`/`port` from the proxy's YAML: under `server:` or at the top level
/// (CLIProxyAPI accepts both); 127.0.0.1:8317 when absent.
fn listen_address(yaml: &str) -> (String, u16) {
    let mut host = None;
    let mut port = None;
    let mut section = "";
    for line in yaml.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((key, value)) = trimmed.split_once(':') else {
            continue;
        };
        let indented = line.starts_with([' ', '\t']);
        if !indented {
            section = key;
        }
        // The listener is a top-level key or one directly in `server:`.
        if indented && section != "server" {
            continue;
        }
        let value = value
            .split(" #")
            .next()
            .unwrap_or_default()
            .trim()
            .trim_matches(['"', '\'']);
        match key {
            "port" if port.is_none() => port = value.parse().ok(),
            "host" if host.is_none() && !value.is_empty() => host = Some(value.to_owned()),
            _ => {}
        }
    }
    let host = host.filter(|h| h != "0.0.0.0" && h != "::").unwrap_or_else(|| "127.0.0.1".into());
    (host, port.unwrap_or(8317))
}

fn is_loopback(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]")
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// A hidden console, and not in Zeron's process group: the process outlives
/// Zeron. The console is there but has no window, as the Factory desktop
/// app starts its daemon (`windowsHide`, which Node turns into
/// `CREATE_NO_WINDOW`): what the process starts shares that console, so a
/// console program it runs without asking to be hidden (Droid's ripgrep
/// for Glob and Grep, `grep-utils.ts`) opens no window. `DETACHED_PROCESS`
/// would leave it no console at all, and each such program a visible one.
pub(super) fn detach(cmd: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn proxy(host: &str, port: u16) -> Proxy {
        Proxy {
            exe: "cli-proxy-api".into(),
            config: "config.yaml".into(),
            host: host.into(),
            port,
        }
    }

    #[test]
    fn the_listener_comes_from_the_server_block_or_the_top_level() {
        let nested = "config-version: 8\nserver:\n  host: \"127.0.0.1\"\n  port: 8317\naccess:\n  api-keys:\n    - \"k\"\n";
        assert_eq!(listen_address(nested), ("127.0.0.1".into(), 8317));
        let flat = "# port: 1\nhost: \"\"\nport: 8400\n";
        assert_eq!(listen_address(flat), ("127.0.0.1".into(), 8400));
        assert_eq!(listen_address("host: 0.0.0.0\n"), ("127.0.0.1".into(), 8317));
    }

    #[test]
    fn only_rows_on_the_proxy_are_served() {
        let p = proxy("127.0.0.1", 8317);
        assert!(p.serves("http://127.0.0.1:8317/v1"));
        assert!(p.serves("http://localhost:8317/v1/"));
        assert!(!p.serves("http://127.0.0.1:8318/v1"));
        assert!(!p.serves("https://opencode.ai/inference/openai/v1"));
        assert!(!p.serves("127.0.0.1:8317"));
    }

    #[test]
    fn oauth_families_map_to_their_logins() {
        assert_eq!(provider("gemini-3.8-flash").map(|p| p.flag), Some("-antigravity-login"));
        assert_eq!(provider("gpt-6-luna").map(|p| p.name), Some("Codex"));
        assert_eq!(provider("claude-sonnet-5").map(|p| p.flag), Some("-claude-login"));
        // API-key providers have nothing to sign in to.
        assert_eq!(provider("deepseek-v4.1-flash-free"), None);
    }

    #[test]
    fn rows_are_found_by_id() {
        let settings = json!({"customModels": [
            {"id": "custom:A-0", "model": "a", "baseUrl": "http://127.0.0.1:8317/v1", "apiKey": "k"},
            {"id": "custom:Gemini-3.8-Flash-2", "model": "gemini-3.8-flash", "displayName": "Gemini 3.8 Flash",
             "baseUrl": "http://127.0.0.1:8317/v1", "apiKey": "k"},
        ]});
        let row = custom_row(&settings, "custom:Gemini-3.8-Flash-2").unwrap();
        assert_eq!(row.model, "gemini-3.8-flash");
        assert_eq!(row.display, "Gemini 3.8 Flash");
        assert_eq!(custom_row(&settings, "custom:A-0").unwrap().display, "a");
        assert!(custom_row(&settings, "custom:missing").is_none());
    }

    #[test]
    fn the_sign_in_url_skips_the_local_callback() {
        assert_eq!(
            sign_in_url("Visit the following URL to continue authentication: https://accounts.google.com/o/oauth2/auth?x=1&y=2").as_deref(),
            Some("https://accounts.google.com/o/oauth2/auth?x=1&y=2")
        );
        assert_eq!(sign_in_url("listening on http://localhost:51121/oauth-callback"), None);
        assert_eq!(sign_in_url("Authentication successful"), None);
    }
}
