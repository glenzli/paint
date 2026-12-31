use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
};

use super::runtime::is_executable;

const MAX_MESSAGE: u64 = 8 * 1024 * 1024;
const MAX_IMAGE_MESSAGE: u64 = 24 * 1024 * 1024;
const CONFIG: &[&str] = &[
    "model_provider=\"openai\"",
    "approval_policy=\"never\"",
    "sandbox_mode=\"read-only\"",
    "web_search=\"disabled\"",
    "mcp_servers={}",
    "notify=[]",
    "project_doc_max_bytes=0",
    "features.shell_tool=false",
    "features.code_mode=false",
    "features.multi_agent=false",
    "features.multi_agent_v2=false",
    "features.apps=false",
    "features.plugins=false",
    "features.hooks=false",
    "features.memories=false",
    "features.computer_use=false",
    "features.skip_host_skill_discovery=true",
];

pub(super) fn automatic_executables() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        candidates.extend(
            std::env::split_paths(&path)
                .filter(|dir| dir.is_absolute())
                .map(|dir| dir.join("codex")),
        );
    }
    if let Some(home) = std::env::var_os("HOME") {
        candidates.push(PathBuf::from(home).join(".local/bin/codex"));
    }
    for app in ["Codex.app", "ChatGPT.app"] {
        let resources = PathBuf::from("/Applications")
            .join(app)
            .join("Contents/Resources");
        candidates.push(resources.join("codex-cli/CodexCLI.app/Contents/MacOS/codex"));
        candidates.push(resources.join("codex-cli/bin/codex"));
    }
    candidates.extend(["/opt/homebrew/bin/codex", "/usr/local/bin/codex"].map(PathBuf::from));
    candidates
}

pub struct Session {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    next_id: u32,
    message_limit: u64,
}

impl Session {
    pub async fn connect(directory: &Path, executable: Option<&Path>) -> Result<Self, String> {
        Self::connect_mode(directory, executable, false).await
    }

    pub async fn connect_for_image(
        directory: &Path,
        executable: Option<&Path>,
    ) -> Result<Self, String> {
        Self::connect_mode(directory, executable, true).await
    }

    async fn connect_mode(
        directory: &Path,
        executable: Option<&Path>,
        image_generation: bool,
    ) -> Result<Self, String> {
        let mut session = Self::spawn(directory, executable, image_generation)?;
        session.call("initialize", json!({
            "clientInfo": {"name":"paint","title":"Paint","version":env!("CARGO_PKG_VERSION")},
            "capabilities": {"experimentalApi":true,"requestAttestation":false}
        })).await?;
        session
            .send(json!({"method":"initialized","params":{}}))
            .await?;
        let account = session
            .call("account/read", json!({"refreshToken":false}))
            .await?;
        if account["requiresOpenaiAuth"].as_bool() == Some(true) && account["account"].is_null() {
            return Err("请先在本机 Codex 中登录，再回到 Paint 连接。".into());
        }
        Ok(session)
    }

    fn spawn(
        directory: &Path,
        executable: Option<&Path>,
        image_generation: bool,
    ) -> Result<Self, String> {
        let candidates =
            executable.map_or_else(automatic_executables, |path| vec![path.to_path_buf()]);
        for binary in candidates.into_iter().filter(|path| is_executable(path)) {
            let mut command = Command::new(binary);
            command
                .args(["app-server", "--stdio", "--log-dir"])
                .arg(directory)
                .current_dir(directory)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            for setting in CONFIG {
                command.arg("-c").arg(setting);
            }
            if image_generation {
                command.args([
                    "-c",
                    "features.image_generation=true",
                    "-c",
                    "features.request_permissions_tool=false",
                ]);
            } else {
                command.args(["-c", "features.image_generation=false"]);
            }
            if let Ok(mut child) = command.spawn() {
                let input = child.stdin.take().ok_or("无法连接本机 Codex 输入。")?;
                let output =
                    BufReader::new(child.stdout.take().ok_or("无法连接本机 Codex 输出。")?);
                return Ok(Self {
                    child,
                    input,
                    output,
                    next_id: 0,
                    message_limit: if image_generation {
                        MAX_IMAGE_MESSAGE
                    } else {
                        MAX_MESSAGE
                    },
                });
            }
        }
        Err("未找到可运行的 Codex。请在应用设置中检查 CLI 路径。".into())
    }

    pub fn is_running(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    pub async fn send(&mut self, message: Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(&message).map_err(|error| error.to_string())?;
        bytes.push(b'\n');
        self.input
            .write_all(&bytes)
            .await
            .map_err(|_| "Codex 连接已关闭。")?;
        self.input
            .flush()
            .await
            .map_err(|_| "Codex 连接已关闭。".into())
    }

    pub async fn next(&mut self) -> Result<Value, String> {
        loop {
            let mut line = Vec::new();
            let count = (&mut self.output)
                .take(self.message_limit + 1)
                .read_until(b'\n', &mut line)
                .await
                .map_err(|_| "无法读取 Codex 消息。")?;
            if count == 0 {
                return Err("本机 Codex 连接已关闭。请重试。".into());
            }
            if count as u64 > self.message_limit {
                return Err("Codex 响应过大。".into());
            }
            if line.iter().any(|byte| !byte.is_ascii_whitespace()) {
                return serde_json::from_slice(&line).map_err(|_| "Codex 返回了无效消息。".into());
            }
        }
    }

    pub async fn reject_server_request(&mut self, message: &Value) -> Result<(), String> {
        if message.get("id").is_some() && message["method"].is_string() {
            self.send(json!({
                "id":message["id"],
                "error":{"code":-32601,"message":"Paint accepts only turn replies. External tools and approvals are disabled."}
            })).await?;
            return Err("Codex 请求了画布会话范围以外的操作。".into());
        }
        Ok(())
    }

    pub async fn request(&mut self, method: &str, params: Value) -> Result<u32, String> {
        self.next_id += 1;
        let id = self.next_id;
        self.send(json!({"id":id,"method":method,"params":params}))
            .await?;
        Ok(id)
    }

    pub async fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.request(method, params).await?;
        loop {
            let message = self.next().await?;
            self.reject_server_request(&message).await?;
            if message["id"].as_u64() == Some(u64::from(id)) {
                if let Some(error) = message["error"]["message"].as_str() {
                    return Err(error.chars().take(500).collect());
                }
                return message
                    .get("result")
                    .cloned()
                    .ok_or_else(|| "Codex 响应不完整。".into());
            }
        }
    }
}
