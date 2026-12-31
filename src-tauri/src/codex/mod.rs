mod contract;
pub mod runtime;
pub mod sketch;
mod transport;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::{AppHandle, Emitter, State};
use tempfile::{Builder, TempDir};
use tokio::{sync::oneshot, time::timeout};
use transport::Session;

const MAX_PNG_BYTES: usize = 4 * 1024 * 1024;
const TURN_TIMEOUT: Duration = Duration::from_secs(240);

#[derive(Default)]
pub struct CodexSessions {
    active: Mutex<Option<ActiveTurn>>,
    conversation: tokio::sync::Mutex<Option<Conversation>>,
}

struct ActiveTurn {
    id: String,
    stop: Option<oneshot::Sender<()>>,
}

struct TurnPermit<'a>(&'a Mutex<Option<ActiveTurn>>);

impl Drop for TurnPermit<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.0.lock() {
            *active = None;
        }
    }
}

impl CodexSessions {
    fn begin_turn(&self, id: String) -> Result<(TurnPermit<'_>, oneshot::Receiver<()>), String> {
        let mut active = self.active.lock().map_err(|_| "Codex 会话状态无效。")?;
        if active.is_some() {
            return Err("上一条 Codex 请求还在处理中。".into());
        }
        let (stop, stopped) = oneshot::channel();
        *active = Some(ActiveTurn {
            id,
            stop: Some(stop),
        });
        Ok((TurnPermit(&self.active), stopped))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRequest {
    request_id: String,
    conversation_id: String,
    model: String,
    effort: Option<String>,
    message: String,
    context: Value,
    history: Value,
    canvas: String,
    selection: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    model: String,
    display_name: String,
    is_default: bool,
    #[serde(default)]
    default_reasoning_effort: Option<String>,
    #[serde(default)]
    supported_reasoning_efforts: Vec<ModelEffort>,
    #[serde(default, skip_serializing)]
    hidden: bool,
    #[serde(default, skip_serializing)]
    input_modalities: Option<Vec<String>>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelEffort {
    reasoning_effort: String,
}

#[derive(Deserialize, Serialize)]
pub struct Reply {
    reply: String,
    proposal: Option<Value>,
}

struct Conversation {
    session: Session,
    directory: TempDir,
    thread: String,
    id: String,
    model: String,
    executable: Option<PathBuf>,
}

impl Conversation {
    async fn start(request: &ChatRequest, executable: Option<PathBuf>) -> Result<Self, String> {
        let directory = Builder::new()
            .prefix("paint-codex-")
            .tempdir()
            .map_err(|err| err.to_string())?;
        let mut session = Session::connect(directory.path(), executable.as_deref()).await?;
        let response = session.call("thread/start", json!({
            "cwd": directory.path(), "model": request.model, "modelProvider": "openai",
            "ephemeral": true, "sandbox": "read-only", "approvalPolicy": "never",
            "baseInstructions": contract::INSTRUCTIONS, "developerInstructions": contract::DEVELOPER,
            "dynamicTools": [], "isolatedDynamicTools": true, "environments": []
        })).await?;
        if response["isolatedDynamicTools"].as_bool() != Some(true) {
            return Err("本机 Codex 未确认画布会话所需的工具隔离。请更新 Codex 后重试。".into());
        }
        let thread = response
            .pointer("/thread/id")
            .and_then(Value::as_str)
            .ok_or("Codex 未返回会话标识。")?
            .to_owned();
        Ok(Self {
            session,
            directory,
            thread,
            id: request.conversation_id.clone(),
            model: request.model.clone(),
            executable,
        })
    }

    fn can_continue(&mut self, request: &ChatRequest, executable: Option<&Path>) -> bool {
        self.id == request.conversation_id
            && self.model == request.model
            && self.executable.as_deref() == executable
            && self.session.is_running()
    }

    async fn turn(&mut self, request: &ChatRequest, restored: bool) -> Result<Reply, String> {
        let images = Builder::new()
            .prefix("turn-")
            .tempdir_in(self.directory.path())
            .map_err(|err| err.to_string())?;
        let canvas = images.path().join("canvas.png");
        save_snapshot(&canvas, &request.canvas)?;
        let prompt = json!({
            "canvasContext":request.context, "userRequest":request.message,
            "earlierConversation":if restored { &request.history } else { &Value::Null }
        })
        .to_string();
        let mut input = vec![
            json!({"type":"text","text":prompt,"text_elements":[]}),
            json!({"type":"localImage","path":canvas}),
        ];
        if let Some(encoded) = &request.selection {
            let selection = images.path().join("selection.png");
            save_snapshot(&selection, encoded)?;
            input.push(json!({"type":"localImage","path":selection}));
        }
        let id = self
            .session
            .request(
                "turn/start",
                json!({
                    "threadId":self.thread, "input":input, "effort":request.effort, "outputSchema":contract::output_schema()
                }),
            )
            .await?;
        let mut turn = None;
        let mut answer = None;
        loop {
            let event = self.session.next().await?;
            self.session.reject_server_request(&event).await?;
            if event["id"].as_u64() == Some(u64::from(id)) {
                if let Some(error) = event["error"]["message"].as_str() {
                    return Err(error.chars().take(500).collect());
                }
                turn = Some(turn_id(&event["result"]["turn"])?);
                continue;
            }
            let data = &event["params"];
            if data["threadId"].as_str() != Some(self.thread.as_str()) {
                continue;
            }
            match event["method"].as_str() {
                Some("turn/started") if turn.is_none() => turn = Some(turn_id(&data["turn"])?),
                Some("item/started" | "item/completed")
                    if data["turnId"].as_str() == turn.as_deref() =>
                {
                    let item = &data["item"];
                    match item["type"].as_str() {
                        Some("agentMessage") => {
                            if event["method"] == "item/completed"
                                && item["phase"]
                                    .as_str()
                                    .is_none_or(|phase| phase == "final_answer")
                            {
                                answer = item["text"].as_str().map(str::to_owned);
                            }
                        }
                        Some("userMessage" | "reasoning" | "contextCompaction" | "plan") => (),
                        _ => return Err("Codex 请求了画布会话范围以外的操作。".into()),
                    }
                }
                Some("turn/completed") if data["turn"]["id"].as_str() == turn.as_deref() => {
                    if data["turn"]["status"].as_str() != Some("completed") {
                        return Err(data["turn"]["error"]["message"]
                            .as_str()
                            .unwrap_or("Codex 会话没有完成。")
                            .chars()
                            .take(500)
                            .collect());
                    }
                    break;
                }
                _ => (),
            }
        }
        let answer = answer.ok_or("Codex 未返回回复。")?;
        let reply: Reply =
            serde_json::from_str(&answer).map_err(|_| "Codex 回复的提案格式无效，请重试。")?;
        if reply.reply.trim().is_empty() {
            return Err("Codex 回复为空。".into());
        }
        Ok(reply)
    }
}

fn turn_id(turn: &Value) -> Result<String, String> {
    turn["id"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "Codex 未返回请求标识。".into())
}

fn valid_snapshot(value: &str) -> bool {
    value.len() <= MAX_PNG_BYTES.div_ceil(3) * 4 + 32 && value.starts_with("data:image/png;base64,")
}

fn save_snapshot(path: &Path, value: &str) -> Result<(), String> {
    let payload = value
        .strip_prefix("data:image/png;base64,")
        .ok_or("画布快照格式无效。")?;
    let bytes = STANDARD.decode(payload).map_err(|_| "画布快照数据无效。")?;
    if bytes.len() > MAX_PNG_BYTES || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("画布快照数据无效。".into());
    }
    fs::write(path, bytes).map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn codex_models(app: AppHandle) -> Result<Vec<Model>, String> {
    timeout(Duration::from_secs(30), async {
        let directory = Builder::new()
            .prefix("paint-codex-models-")
            .tempdir()
            .map_err(|err| err.to_string())?;
        let executable = runtime::executable_override(&app)?;
        let mut server = Session::connect(directory.path(), executable.as_deref()).await?;
        let response = server
            .call("model/list", json!({"limit":100,"includeHidden":false}))
            .await?;
        let models: Vec<Model> = serde_json::from_value(response["data"].clone())
            .map_err(|_| "无法读取本机 Codex 的模型列表。")?;
        let models: Vec<_> = models
            .into_iter()
            .filter(|model| {
                !model.hidden
                    && !model.model.is_empty()
                    && model
                        .input_modalities
                        .as_ref()
                        .is_none_or(|inputs| inputs.iter().any(|input| input == "image"))
            })
            .collect();
        if models.is_empty() {
            return Err("当前 Codex 账号没有可读取图片的模型。".into());
        }
        Ok(models)
    })
    .await
    .map_err(|_| "连接本机 Codex 超时。")?
}

#[tauri::command]
pub async fn codex_chat(
    request: ChatRequest,
    app: AppHandle,
    jobs: State<'_, CodexSessions>,
) -> Result<Reply, String> {
    if request.request_id.is_empty()
        || request.request_id.len() > 100
        || request.conversation_id.is_empty()
        || request.conversation_id.len() > 100
        || request.model.trim().is_empty()
        || request.model.len() > 200
        || request.effort.as_deref().is_some_and(|value| {
            value.is_empty()
                || value.len() > 32
                || !value.bytes().all(|c| c.is_ascii_lowercase() || c == b'-')
        })
        || request.message.trim().is_empty()
        || request.message.len() > 32_000
        || request.context.to_string().len() > 32_000
        || request.history.to_string().len() > 48_000
        || !valid_snapshot(&request.canvas)
        || request
            .selection
            .as_deref()
            .is_some_and(|image| !valid_snapshot(image))
    {
        return Err("画布会话请求无效。".into());
    }
    let executable = runtime::executable_override(&app)?;
    let (_permit, stopped) = jobs.begin_turn(request.request_id.clone())?;
    let mut live = jobs.conversation.lock().await;
    let mut previous = live.take();
    let progress = |phase: &str| {
        let _ = app.emit_to(
            "main",
            "paint-codex-progress",
            json!({"requestId":request.request_id,"phase":phase}),
        );
    };
    tokio::select! {
        biased;
        _ = stopped => Err("已停止 Codex 回复。".into()),
        result = timeout(TURN_TIMEOUT, async {
            let continued = previous.as_mut().is_some_and(|session| session.can_continue(&request, executable.as_deref()));
            let mut conversation = if continued {
                previous.take().ok_or("无法续接 Codex 会话。")?
            } else {
                progress("connecting");
                drop(previous.take());
                Conversation::start(&request, executable).await?
            };
            progress("thinking");
            let reply = conversation.turn(&request, !continued).await?;
            *live = Some(conversation);
            Ok(reply)
        }) => result.unwrap_or_else(|_| Err("Codex 回复超时。".into()))
    }
}

#[tauri::command]
pub fn codex_cancel(request_id: String, jobs: State<'_, CodexSessions>) {
    if let Ok(mut active) = jobs.active.lock() {
        if let Some(job) = active.as_mut().filter(|job| job.id == request_id) {
            if let Some(stop) = job.stop.take() {
                let _ = stop.send(());
            }
        }
    }
}

#[tauri::command]
pub async fn codex_forget(
    conversation_id: String,
    jobs: State<'_, CodexSessions>,
) -> Result<(), String> {
    let mut live = jobs.conversation.lock().await;
    if live
        .as_ref()
        .is_some_and(|session| session.id == conversation_id)
    {
        live.take();
    }
    Ok(())
}
