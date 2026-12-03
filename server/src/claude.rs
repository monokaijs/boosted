//! Claude Code transport adapted to the subset of the Codex app-server protocol
//! used by Boosted. Keeping the normalization here lets the rest of the app use
//! one chat/event pipeline for both providers.
use crate::{
    error::{AppError, AppResult},
    process::background_command,
};
use chrono::Utc;
use serde_json::{Value, json};
use std::{collections::HashMap, path::PathBuf, process::Stdio, sync::Arc};
use tokio::{
    fs,
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    sync::{Mutex, broadcast},
    time::{Duration, sleep, timeout},
};
use uuid::Uuid;
mod agent;

#[derive(Clone)]
pub(crate) struct ClaudeClient {
    agent: Option<Arc<agent::AgentSession>>,
    home: PathBuf,
    program: PathBuf,
    api_key: Option<String>,
    notifications: broadcast::Sender<Value>,
    active: Arc<Mutex<HashMap<String, Arc<Mutex<Child>>>>>,
}

impl ClaudeClient {
    pub(crate) async fn new(home: PathBuf, api_key: Option<String>) -> AppResult<Self> {
        let program = resolve_claude_command().ok_or_else(|| {
            AppError::Internal(
                "Claude Code CLI was not found. Install it before connecting a Claude account."
                    .into(),
            )
        })?;
        Self::with_program(home, api_key, program).await
    }

    async fn with_program(
        home: PathBuf,
        api_key: Option<String>,
        program: PathBuf,
    ) -> AppResult<Self> {
        fs::create_dir_all(&home).await?;
        let (notifications, _) = broadcast::channel(2048);
        Ok(Self {
            agent: None,
            home,
            program,
            api_key,
            notifications,
            active: Default::default(),
        })
    }

    fn command(&self) -> Command {
        let mut command = background_command(&self.program);
        command
            .env("CLAUDE_CONFIG_DIR", &self.home)
            .env_remove("ANTHROPIC_API_KEY")
            .env_remove("ANTHROPIC_AUTH_TOKEN")
            .env_remove("CLAUDE_CODE_OAUTH_TOKEN");
        if let Some(key) = &self.api_key {
            command.env("ANTHROPIC_API_KEY", key);
        }
        command
    }

    pub(crate) fn enable_agent_tools(&mut self) {
        self.agent = Some(Arc::new(agent::AgentSession::default()));
    }

    fn thread_dir(&self) -> PathBuf {
        self.home.join("boosted-threads")
    }

    fn thread_path(&self, id: &str) -> PathBuf {
        self.thread_dir().join(format!("{id}.json"))
    }

    async fn read_thread(&self, id: &str) -> AppResult<Value> {
        let data = fs::read_to_string(self.thread_path(id))
            .await
            .map_err(|error| match error.kind() {
                std::io::ErrorKind::NotFound => {
                    AppError::NotFound("Claude conversation not found".into())
                }
                _ => AppError::from(error),
            })?;
        Ok(serde_json::from_str(&data)?)
    }

    async fn write_thread(&self, thread: &Value) -> AppResult<()> {
        fs::create_dir_all(self.thread_dir()).await?;
        let id = thread["id"]
            .as_str()
            .ok_or_else(|| AppError::Internal("Claude thread has no id".into()))?;
        fs::write(self.thread_path(id), serde_json::to_vec(thread)?).await?;
        Ok(())
    }

    pub(crate) async fn request(&self, method: &str, params: Value) -> AppResult<Value> {
        if let Some(agent) = &self.agent {
            match method {
                "thread/start" => return agent.thread_start(params).await,
                "turn/start" => return agent.turn_start(self, params).await,
                "turn/interrupt" => {
                    agent.stop().await;
                    return Ok(json!({}));
                }
                _ => {}
            }
        }
        match method {
            "account/read" => self.account_read().await,
            "account/rateLimits/read" if self.api_key.is_some() => Ok(json!({"rateLimits":null})),
            "account/rateLimits/read" => claude_rate_limits(&self.usage().await?),
            "account/usage/read" => self.usage().await,
            "model/list" => claude_models(
                &self
                    .control_request(json!({"subtype":"initialize"}))
                    .await?,
            ),
            "thread/start" => self.thread_start(params).await,
            "thread/read" => {
                let mut thread = self.read_thread(required(&params, "threadId")?).await?;
                if params["includeTurns"] != true {
                    thread["turns"] = json!([]);
                }
                Ok(json!({"thread":thread,"model":thread["model"]}))
            }
            "thread/items/list" => {
                let thread = self.read_thread(required(&params, "threadId")?).await?;
                claude_item_page(&thread, &params)
            }
            "thread/resume" => {
                let id = required(&params, "threadId")?;
                let mut thread = if let Some(path) = params["path"].as_str() {
                    serde_json::from_slice::<Value>(&fs::read(path).await?)?
                } else {
                    self.read_thread(id).await?
                };
                thread["path"] = json!(self.thread_path(id));
                self.write_thread(&thread).await?;
                Ok(json!({"thread":thread,"model":thread["model"]}))
            }
            "thread/list" | "thread/loaded/list" => self.thread_list(&params).await,
            "thread/name/set" => self.thread_name(params).await,
            "thread/archive" => self.thread_archive(params).await,
            "thread/delete" => self.thread_delete(params).await,
            "thread/fork" => self.thread_fork(params).await,
            "turn/start" => self.turn_start(params).await,
            "turn/interrupt" => self.turn_interrupt(&params).await,
            "thread/backgroundTerminals/clean"
            | "config/mcpServer/reload"
            | "config/value/write" => Ok(json!({})),
            "thread/goal/get" => Ok(json!({"goal":null})),
            "turn/steer" => Err(AppError::Conflict(
                "Claude does not support steering a turn that is already running".into(),
            )),
            _ => Err(AppError::BadRequest(format!(
                "Claude provider does not support {method}"
            ))),
        }
    }

    async fn usage(&self) -> AppResult<Value> {
        self.control_request(json!({"subtype":"get_usage","skip_behaviors":true}))
            .await
    }

    async fn control_request(&self, request: Value) -> AppResult<Value> {
        let subtype = request["subtype"].as_str().unwrap_or("metadata");
        let mut child = self
            .command()
            .current_dir(&self.home)
            .args([
                "-p",
                "--verbose",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--no-session-persistence",
                "--strict-mcp-config",
                "--settings",
                r#"{"disableAllHooks":true}"#,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let response = async {
            let message =
                json!({"type":"control_request","request_id":"metadata","request":request});
            let mut input = child.stdin.take().unwrap();
            input.write_all(format!("{message}\n").as_bytes()).await?;
            drop(input);
            let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
            while let Some(line) = lines.next_line().await? {
                let event: Value = serde_json::from_str(&line)?;
                let reply = &event["response"];
                if event["type"] != "control_response" || reply["request_id"] != "metadata" {
                    continue;
                }
                if reply["subtype"] == "success" {
                    return Ok(reply["response"].clone());
                }
                let reason = reply["error"].as_str().unwrap_or("request failed");
                return Err(AppError::Internal(format!(
                    "Claude Code {subtype}: {reason}"
                )));
            }
            Err(AppError::Internal(format!(
                "Claude Code exited without answering {subtype}"
            )))
        };
        timeout(Duration::from_secs(15), response)
            .await
            .map_err(|_| AppError::Internal(format!("Claude Code {subtype} timed out")))?
    }

    async fn account_read(&self) -> AppResult<Value> {
        if self.api_key.is_some() {
            return Ok(json!({"account":{"type":"apiKey","provider":"anthropic"}}));
        }
        let mut command = self.command();
        command.args(["auth", "status", "--json"]);
        let output = timeout(Duration::from_secs(10), command.output())
            .await
            .map_err(|_| AppError::Internal("Claude authentication check timed out".into()))??;
        if !output.status.success() {
            return Ok(json!({"account":null}));
        }
        let status: Value = serde_json::from_slice(&output.stdout).unwrap_or(Value::Null);
        let connected = status.is_null()
            || status["loggedIn"].as_bool().unwrap_or(false)
            || status["authenticated"].as_bool().unwrap_or(false)
            || status["status"].as_str() == Some("logged_in");
        Ok(if connected {
            json!({"account":{"type":"oauth","email":status["email"],"planType":status["subscriptionType"]}})
        } else {
            json!({"account":null})
        })
    }

    async fn thread_start(&self, params: Value) -> AppResult<Value> {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().timestamp_millis();
        let path = self.thread_path(&id);
        let thread = json!({
            "id":id,
            "path":path,
            "cwd":params["cwd"].as_str().unwrap_or_default(),
            "model":params["model"],
            "preview":"",
            "name":"",
            "source":"appServer",
            "createdAt":now,
            "updatedAt":now,
            "recencyAt":now,
            "status":{"type":"idle"},
            "turns":[]
        });
        self.write_thread(&thread).await?;
        Ok(json!({"thread":thread,"model":thread["model"]}))
    }

    async fn thread_list(&self, params: &Value) -> AppResult<Value> {
        let mut threads = Vec::new();
        if let Ok(mut entries) = fs::read_dir(self.thread_dir()).await {
            while let Some(entry) = entries.next_entry().await? {
                if entry.path().extension().and_then(|value| value.to_str()) != Some("json") {
                    continue;
                }
                let Ok(data) = fs::read_to_string(entry.path()).await else {
                    continue;
                };
                let Ok(thread) = serde_json::from_str::<Value>(&data) else {
                    continue;
                };
                if thread["archived"].as_bool().unwrap_or(false) {
                    continue;
                }
                if params["cwd"].as_str().is_some_and(|cwd| !cwd.is_empty())
                    && thread["cwd"].as_str() != params["cwd"].as_str()
                {
                    continue;
                }
                threads.push(thread);
            }
        }
        threads.sort_by_key(|thread| std::cmp::Reverse(thread["recencyAt"].as_i64().unwrap_or(0)));
        Ok(json!({"data":threads,"nextCursor":null}))
    }

    async fn thread_name(&self, params: Value) -> AppResult<Value> {
        let mut thread = self.read_thread(required(&params, "threadId")?).await?;
        thread["name"] = params["name"].clone();
        self.write_thread(&thread).await?;
        Ok(json!({"thread":thread}))
    }

    async fn thread_archive(&self, params: Value) -> AppResult<Value> {
        let mut thread = self.read_thread(required(&params, "threadId")?).await?;
        thread["archived"] = json!(true);
        self.write_thread(&thread).await?;
        Ok(json!({}))
    }

    async fn thread_delete(&self, params: Value) -> AppResult<Value> {
        let path = self.thread_path(required(&params, "threadId")?);
        if fs::remove_file(path).await.is_err() {
            return Err(AppError::NotFound("Claude conversation not found".into()));
        }
        Ok(json!({}))
    }

    async fn thread_fork(&self, params: Value) -> AppResult<Value> {
        let mut thread = self.read_thread(required(&params, "threadId")?).await?;
        let id = Uuid::new_v4().to_string();
        thread["id"] = json!(id);
        thread["path"] = json!(self.thread_path(&id));
        if params["excludeTurns"].as_bool().unwrap_or(false) {
            thread["turns"] = json!([]);
        }
        self.write_thread(&thread).await?;
        Ok(json!({"thread":thread}))
    }

    async fn turn_start(&self, params: Value) -> AppResult<Value> {
        let thread_id = required(&params, "threadId")?.to_string();
        if self.active.lock().await.contains_key(&thread_id) {
            return Err(AppError::Conflict(
                "This Claude conversation already has a running turn".into(),
            ));
        }
        let turn_id = Uuid::new_v4().to_string();
        let prompt = claude_prompt(&params);
        let mut thread = self.read_thread(&thread_id).await?;
        let now = Utc::now().timestamp_millis();
        let user_item = json!({
            "id":params["clientUserMessageId"].as_str().unwrap_or(&turn_id),
            "type":"userMessage",
            "content":params["input"],
        });
        if thread["preview"].as_str().is_none_or(str::is_empty) {
            thread["preview"] = json!(prompt.chars().take(220).collect::<String>());
        }
        thread["model"] = params["model"].clone();
        thread["status"] = json!({"type":"active"});
        thread["updatedAt"] = json!(now);
        thread["recencyAt"] = json!(now);
        thread["turns"].as_array_mut().unwrap().push(json!({
            "id":turn_id,"status":"inProgress","startedAt":now,"items":[user_item]
        }));
        self.write_thread(&thread).await?;

        let mut command = self.command();
        command
            .current_dir(thread["cwd"].as_str().unwrap_or("."))
            .args(["-p", &prompt, "--output-format", "stream-json", "--verbose"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(model) = params["model"].as_str().filter(|value| !value.is_empty()) {
            command.args(["--model", model]);
        }
        if let Some(effort) = params["effort"].as_str().filter(|value| !value.is_empty()) {
            let effort = match effort {
                "none" | "minimal" => "low",
                "extraHigh" | "extra-high" | "extra_high" => "xhigh",
                effort => effort,
            };
            command.env("CLAUDE_CODE_EFFORT_LEVEL", effort);
        }
        if let Some(session) = thread["providerSessionId"].as_str() {
            command.args(["--resume", session]);
        }
        let access = params
            .pointer("/sandboxPolicy/type")
            .and_then(Value::as_str);
        let plan = params
            .pointer("/collaborationMode/mode")
            .and_then(Value::as_str)
            == Some("plan");
        match (plan, access) {
            (true, _) | (_, Some("readOnly")) => {
                command.args(["--permission-mode", "plan"]);
            }
            (_, Some("dangerFullAccess")) => {
                command.arg("--dangerously-skip-permissions");
            }
            _ => {
                command.args(["--permission-mode", "acceptEdits"]);
            }
        }
        let mut child = command
            .spawn()
            .map_err(|error| AppError::Internal(format!("unable to start Claude Code: {error}")))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| AppError::Internal("Claude stdout unavailable".into()))?;
        let stderr = child.stderr.take();
        let child = Arc::new(Mutex::new(child));
        self.active
            .lock()
            .await
            .insert(thread_id.clone(), child.clone());

        let client = self.clone();
        let response_turn_id = turn_id.clone();
        tokio::spawn(async move {
            client
                .forward_turn(thread_id, turn_id, stdout, stderr, child)
                .await;
        });
        Ok(json!({"turn":{"id":response_turn_id,"status":"inProgress"}}))
    }

    async fn forward_turn(
        &self,
        thread_id: String,
        turn_id: String,
        stdout: tokio::process::ChildStdout,
        stderr: Option<tokio::process::ChildStderr>,
        child: Arc<Mutex<Child>>,
    ) {
        let errors = Arc::new(Mutex::new(String::new()));
        if let Some(stderr) = stderr {
            let errors = errors.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let mut output = errors.lock().await;
                    if output.len() < 16_000 {
                        output.push_str(&line);
                        output.push('\n');
                    }
                }
            });
        }
        let mut lines = BufReader::new(stdout).lines();
        let mut failed = false;
        let mut provider_error = String::new();
        let mut last_reply = String::new();
        let mut recorded_session = String::new();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if let Some(session) = message["session_id"]
                .as_str()
                .filter(|id| *id != recorded_session)
            {
                if self.update_session(&thread_id, session).await.is_ok() {
                    recorded_session = session.to_owned();
                }
            }
            if message["type"] == "result"
                && (message["is_error"].as_bool().unwrap_or(false)
                    || message["subtype"]
                        .as_str()
                        .is_some_and(|kind| kind != "success"))
            {
                failed = true;
                provider_error = message["errors"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join("\n");
                if provider_error.is_empty() {
                    provider_error = message["result"].as_str().unwrap_or_default().to_owned();
                }
            }
            let items = claude_message_items(&message, &last_reply);
            if let Some(text) = items.iter().rev().find_map(|item| {
                item["text"]
                    .as_str()
                    .filter(|_| item["type"] == "agentMessage")
            }) {
                last_reply = text.to_owned();
            }
            if let Err(error) = self.record_items(&thread_id, &turn_id, items).await {
                failed = true;
                provider_error = format!("Unable to save Claude history: {error}");
            }
        }
        let status = loop {
            let status = child.lock().await.try_wait();
            match status {
                Ok(Some(status)) => break status,
                Ok(None) => sleep(Duration::from_millis(50)).await,
                Err(_) => {
                    failed = true;
                    break failure_status();
                }
            }
        };
        failed |= !status.success();
        let error = if provider_error.is_empty() {
            errors.lock().await.trim().to_string()
        } else {
            provider_error
        };
        if failed {
            let notice = json!({"type":"claudeNotice","id":format!("{turn_id}-error"),
                "text":if error.is_empty() { "Claude Code turn failed" } else { &error }});
            let _ = self.record_items(&thread_id, &turn_id, vec![notice]).await;
        }
        let _ = self
            .complete_turn(&thread_id, &turn_id, failed, &error)
            .await;
        self.active.lock().await.remove(&thread_id);
        if failed {
            let _ = self.notifications.send(json!({"method":"error","params":{
                "threadId":thread_id,"turnId":turn_id,
                "message":if error.is_empty() { "Claude Code turn failed" } else { &error }
            }}));
        }
        let _ = self.notifications.send(json!({"method":"turn/completed","params":{
            "threadId":thread_id,"turn":{"id":turn_id,"status":if failed {"failed"} else {"completed"},
            "error":if failed { json!(if error.is_empty() {"Claude Code turn failed"} else {&error}) } else { Value::Null }}
        }}));
    }

    async fn update_session(&self, thread_id: &str, session: &str) -> AppResult<()> {
        let mut thread = self.read_thread(thread_id).await?;
        thread["providerSessionId"] = json!(session);
        self.write_thread(&thread).await
    }

    async fn record_items(
        &self,
        thread_id: &str,
        turn_id: &str,
        items: Vec<Value>,
    ) -> AppResult<()> {
        if items.is_empty() {
            return Ok(());
        }
        let mut thread = self.read_thread(thread_id).await?;
        let stored = thread["turns"]
            .as_array_mut()
            .and_then(|turns| turns.iter_mut().find(|turn| turn["id"] == turn_id))
            .and_then(|turn| turn["items"].as_array_mut())
            .ok_or_else(|| AppError::NotFound("Claude turn not found".into()))?;
        for item in &items {
            if let Some(prior) = stored.iter_mut().find(|prior| prior["id"] == item["id"]) {
                *prior = item.clone();
            } else {
                stored.push(item.clone());
            }
        }
        self.write_thread(&thread).await?;
        for item in items {
            if item["type"] == "agentMessage" && item["text"].is_string() {
                let started = json!({"id":item["id"], "type":"agentMessage", "phase":item["phase"], "text":""});
                let _ = self.notifications.send(json!({"method":"item/started","params":{"threadId":thread_id,"turnId":turn_id,"item":started}}));
                let _ = self.notifications.send(json!({"method":"item/agentMessage/delta","params":{"threadId":thread_id,"turnId":turn_id,"itemId":item["id"],"delta":item["text"],"phase":"final_answer"}}));
            } else {
                let _ = self.notifications.send(json!({"method":"item/started","params":{"threadId":thread_id,"turnId":turn_id,"item":item}}));
            }
            let _ = self.notifications.send(json!({"method":"item/completed","params":{"threadId":thread_id,"turnId":turn_id,"item":item}}));
        }
        Ok(())
    }

    async fn complete_turn(
        &self,
        thread_id: &str,
        turn_id: &str,
        failed: bool,
        error: &str,
    ) -> AppResult<()> {
        let mut thread = self.read_thread(thread_id).await?;
        if let Some(turn) = thread["turns"]
            .as_array_mut()
            .and_then(|turns| turns.iter_mut().find(|turn| turn["id"] == turn_id))
        {
            turn["status"] = json!(if failed { "failed" } else { "completed" });
            turn["completedAt"] = json!(Utc::now().timestamp_millis());
            if failed && !error.is_empty() {
                turn["error"] = json!({"message":error});
            }
        }
        thread["status"] = json!({"type":"idle"});
        thread["updatedAt"] = json!(Utc::now().timestamp_millis());
        thread["recencyAt"] = thread["updatedAt"].clone();
        self.write_thread(&thread).await
    }

    async fn turn_interrupt(&self, params: &Value) -> AppResult<Value> {
        let id = required(params, "threadId")?;
        let child = self.active.lock().await.get(id).cloned().ok_or_else(|| {
            AppError::Conflict("This Claude conversation has no running turn".into())
        })?;
        child.lock().await.start_kill()?;
        Ok(json!({}))
    }

    pub(crate) async fn notify(&self, _method: &str, _params: Value) -> AppResult<()> {
        Ok(())
    }

    pub(crate) async fn respond(&self, id: Value, result: Value) -> AppResult<()> {
        if let Some(agent) = &self.agent {
            return agent.respond(id, result).await;
        }
        Err(AppError::BadRequest(
            "Claude permission responses are not available through this transport".into(),
        ))
    }

    pub(crate) fn subscribe(&self) -> broadcast::Receiver<Value> {
        self.notifications.subscribe()
    }

    pub(crate) async fn shutdown(&self) {
        if let Some(agent) = &self.agent {
            agent.stop().await;
        }
        let children = self
            .active
            .lock()
            .await
            .values()
            .cloned()
            .collect::<Vec<_>>();
        for child in children {
            let _ = child.lock().await.start_kill();
        }
    }
}

// Only conversation envelopes enter the transcript. Runtime initialization,
// usage counters and request logs can contain private configuration.
fn claude_message_items(event: &Value, last_reply: &str) -> Vec<Value> {
    let event_id = event["uuid"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let role = event["type"].as_str().unwrap_or_default();
    if role == "result" {
        if event["subtype"] != "success" || event["is_error"] == true {
            return vec![];
        }
        if let Some(output) = event
            .get("structured_output")
            .filter(|value| !value.is_null())
        {
            return vec![
                json!({"type":"functionCallOutput","id":event_id,"name":"Structured output","output":output}),
            ];
        }
        return event["result"].as_str().filter(|text| !text.is_empty() && *text != last_reply)
            .map(|text| json!({"type":"agentMessage","id":event_id,"text":text,"phase":"final_answer"})).into_iter().collect();
    }
    if role == "system" && event["subtype"] == "compact_boundary" {
        return vec![
            json!({"type":"claudeNotice","id":event_id,"text":"Claude compacted the conversation context."}),
        ];
    }
    if role == "system" && event["subtype"] == "stop_hook_summary" {
        let count = event["hookCount"].as_u64().unwrap_or_default();
        let errors = event["hookErrors"]
            .as_array()
            .map(Vec::len)
            .unwrap_or_default();
        return vec![
            json!({"type":"claudeNotice","id":event_id,"text":format!("Stop hooks completed · {count} run, {errors} errors.")}),
        ];
    }
    if (role == "system" && event["subtype"] != "init") || role == "tool_use_summary" {
        return ["message", "summary", "description", "status"]
            .iter()
            .find_map(|key| event[key].as_str())
            .map(|text| json!({"type":"claudeNotice","id":event_id,"text":text}))
            .into_iter()
            .collect();
    }
    if !matches!(role, "assistant" | "user") || event["isReplay"] == true {
        return vec![];
    }
    let content = &event["message"]["content"];
    let blocks = match content {
        Value::Array(blocks) => blocks.as_slice(),
        Value::Null => return vec![],
        block => std::slice::from_ref(block),
    };
    let mut items: Vec<Value> = Vec::new();
    for (index, block) in blocks.iter().enumerate() {
        let mut item = claude_block_item(role, block, &format!("{event_id}-{index}"));
        // Images and text from the same human message share a chat bubble.
        // A tool result in a user envelope remains its own activity row.
        if item["type"] == "userMessage"
            && let Some(previous) = items.last_mut().filter(|p| p["type"] == "userMessage")
        {
            previous["content"]
                .as_array_mut()
                .unwrap()
                .append(item["content"].as_array_mut().unwrap());
        } else {
            items.push(item);
        }
    }
    items
}

fn claude_block_item(role: &str, block: &Value, id: &str) -> Value {
    let kind = block["type"].as_str().unwrap_or_default();
    match kind {
        "tool_use" | "server_tool_use" | "mcp_tool_use" => json!({
            "type": "dynamicToolCall", "id": block["id"].as_str().unwrap_or(id),
            "tool": block["name"], "arguments": block["input"], "status": "completed"
        }),
        kind if kind == "tool_result" || kind.ends_with("_tool_result") => {
            let failed = block["is_error"] == true
                || block["content"]["type"]
                    .as_str()
                    .is_some_and(|kind| kind.ends_with("_error"));
            json!({
                "type": "functionCallOutput", "id": id, "name": block["tool_use_id"],
                "status": if failed { "failed" } else { "completed" }, "output": block["content"]
            })
        }
        "thinking" | "redacted_thinking" => {
            let summary = block["thinking"]
                .as_str()
                .filter(|text| !text.is_empty() && kind == "thinking")
                .unwrap_or("Claude did not provide visible thinking text.");
            json!({"type":"reasoning", "id":id, "summary":[summary]})
        }
        _ if role == "user" => {
            let content = match block.as_str() {
                Some(text) => json!({"type":"text","text":text}),
                None => block.clone(),
            };
            json!({"type":"userMessage", "id":id, "clientId":id, "content":[content]})
        }
        _ => match block
            .as_str()
            .or_else(|| block["text"].as_str().filter(|_| kind == "text"))
        {
            Some(text) => json!({
                "type":"agentMessage", "id":id, "phase":"final_answer",
                "text":text, "citations":block["citations"]
            }),
            None => {
                json!({"type":"agentMessage", "id":id, "phase":"final_answer", "content":[block]})
            }
        },
    }
}

fn required<'a>(params: &'a Value, key: &str) -> AppResult<&'a str> {
    params[key]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| AppError::BadRequest(format!("{key} is required")))
}

fn claude_prompt(params: &Value) -> String {
    params["input"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| match item["type"].as_str() {
            Some("text") => item["text"].as_str().map(str::to_string),
            Some("localImage") => item["path"]
                .as_str()
                .map(|path| format!("Please inspect this image: {path}")),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn claude_models(reply: &Value) -> AppResult<Value> {
    let entries = reply["models"]
        .as_array()
        .ok_or_else(|| AppError::Internal("Claude Code did not return a model catalog".into()))?;
    let recommended = entries
        .iter()
        .find(|entry| entry["value"] == "default")
        .and_then(|entry| entry["resolvedModel"].as_str());
    let mut models = Vec::new();
    for entry in entries {
        let Some(id) = entry["value"].as_str().filter(|id| !id.is_empty()) else {
            continue;
        };
        if entry["disabled"] == true {
            continue;
        }
        // Automatic already represents the CLI default when it resolves to a named option.
        if id == "default"
            && recommended.is_some()
            && entries.iter().any(|other| {
                other["value"] != "default"
                    && other["disabled"] != true
                    && other["resolvedModel"].as_str() == recommended
            })
        {
            continue;
        }
        let efforts: Vec<_> = entry["supportedEffortLevels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(|level| json!({"reasoningEffort":level}))
            .collect();
        models.push(json!({
            "id":id, "model":id, "displayName":entry["displayName"].as_str().unwrap_or(id),
            "description":entry["description"], "inputModalities":["text","image"],
            "isDefault":id == "default" || (recommended.is_some() && entry["resolvedModel"].as_str() == recommended),
            "supportedReasoningEfforts":efforts
        }));
    }
    if models.is_empty() {
        return Err(AppError::Internal(
            "Claude Code returned no selectable models".into(),
        ));
    }
    Ok(json!({"data":models}))
}

fn claude_rate_limits(usage: &Value) -> AppResult<Value> {
    if usage["rate_limits_available"] == false {
        return Ok(json!({"rateLimits":null}));
    }
    let limits = &usage["rate_limits"];
    let window = |key: &str, minutes: u32| -> Option<Value> {
        let entry = &limits[key];
        let used = entry["utilization_precise"]
            .as_f64()
            .or_else(|| entry["utilization"].as_f64())?;
        let reset = entry["resets_at"]
            .as_str()
            .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
            .map(|time| time.timestamp());
        Some(json!({"usedPercent":used,"windowDurationMins":minutes,"resetsAt":reset}))
    };
    let primary = window("five_hour", 300);
    let secondary = window("seven_day", 10080);
    if primary.is_none() && secondary.is_none() {
        return Err(AppError::Internal(
            "Claude Code did not return subscription usage windows".into(),
        ));
    }
    Ok(
        json!({"rateLimits":{"primary":primary,"secondary":secondary,"planType":usage["subscription_type"]}}),
    )
}

fn resolve_claude_command() -> Option<PathBuf> {
    find_claude_command(std::env::var_os("PATH").as_deref(), dirs_next::home_dir())
}

fn find_claude_command(path: Option<&std::ffi::OsStr>, home: Option<PathBuf>) -> Option<PathBuf> {
    path.into_iter()
        .flat_map(std::env::split_paths)
        .chain(home.map(|home| home.join(".local/bin")))
        .chain(
            ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]
                .into_iter()
                .map(PathBuf::from),
        )
        .map(|directory| {
            directory.join(if cfg!(windows) {
                "claude.exe"
            } else {
                "claude"
            })
        })
        .find(|path| path.is_file())
}

pub(crate) async fn start_web_login(home: &std::path::Path) -> AppResult<()> {
    fs::create_dir_all(home).await?;
    let program = resolve_claude_command().ok_or_else(|| {
        AppError::Internal(
            "Claude Code CLI was not found. Install it before connecting a Claude account.".into(),
        )
    })?;
    let mut command = background_command(program);
    command
        .env("CLAUDE_CONFIG_DIR", home)
        .env_remove("ANTHROPIC_API_KEY")
        .env_remove("ANTHROPIC_AUTH_TOKEN")
        .env_remove("CLAUDE_CODE_OAUTH_TOKEN")
        .args(["auth", "login"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = command.spawn().map_err(|error| {
        AppError::Internal(format!("unable to start Claude web sign-in: {error}"))
    })?;
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    Ok(())
}

#[cfg(unix)]
fn failure_status() -> std::process::ExitStatus {
    use std::os::unix::process::ExitStatusExt;
    std::process::ExitStatus::from_raw(1 << 8)
}

#[cfg(windows)]
fn failure_status() -> std::process::ExitStatus {
    use std::os::windows::process::ExitStatusExt;
    std::process::ExitStatus::from_raw(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_native_claude_install_when_missing_from_path() {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let cli = bin.join(format!("claude{}", std::env::consts::EXE_SUFFIX));
        std::fs::write(&cli, b"").unwrap();
        let search_path = root.path().join("other-bin");
        assert_eq!(
            find_claude_command(Some(search_path.as_os_str()), Some(root.path().to_owned())),
            Some(cli)
        );
    }

    #[tokio::test]
    async fn mixed_claude_blocks_survive_live_delivery_and_paging() {
        use crate::codex_transcript::codex_item_message;
        let root = tempfile::tempdir().unwrap();
        let client = ClaudeClient::with_program(root.path().to_owned(), None, "unused".into())
            .await
            .unwrap();
        client
            .write_thread(&json!({"id":"thread","turns":[{"id":"turn","items":[]}]}))
            .await
            .unwrap();
        let mut events = client.subscribe();
        let mut live = Vec::new();
        for event in [
            json!({"type":"assistant","uuid":"a","message":{"content":[
                {"type":"thinking","thinking":"Checking the chart","signature":"PRIVATE"},
                {"type":"text","text":"Chart follows"},
                {"type":"tool_use","id":"call","name":"chart","input":{"days":3}}
            ]}}),
            json!({"type":"user","uuid":"b","message":{"content":[
                {"type":"tool_result","tool_use_id":"call","is_error":true,"content":[
                    {"type":"text","text":"Partial chart"},
                    {"type":"tool_reference","tool_name":"chart"},
                    {"type":"image","source":{"type":"base64","media_type":"image/png","data":"YQ=="}}
                ]},
                {"type":"text","text":"Try again"},
                {"type":"image","source":{"type":"url","url":"https://example.org/input.png"}}
            ]}}),
            json!({"type":"assistant","uuid":"c","message":{"content":[
                {"type":"redacted_thinking","data":"PRIVATE"},
                {"type":"future_chart","legend":"Forecast"},
                {"type":"document","title":"Report","source":{"type":"url","url":"https://example.org/report.pdf"}}
            ]}}),
        ] {
            client
                .record_items("thread", "turn", claude_message_items(&event, ""))
                .await
                .unwrap();
        }
        while let Ok(event) = events.try_recv() {
            if event["method"] == "item/completed" {
                live.push(event["params"]["item"].clone());
            }
        }
        let page = client
            .request("thread/items/list", json!({"threadId":"thread"}))
            .await
            .unwrap();
        let saved: Vec<_> = page["data"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .map(|entry| entry["item"].clone())
            .collect();
        assert_eq!(saved, live);
        let rows: Vec<_> = saved
            .iter()
            .map(|item| codex_item_message(item, None, "missing").unwrap())
            .collect();
        assert_eq!(rows.len(), 8);
        assert_eq!(rows[2].id, "call");
        assert_eq!(rows[3].role, "assistant");
        assert_eq!(rows[3].kind, "tool");
        assert!(
            rows[3].content.contains("Tool error")
                && rows[3].content.contains("Partial chart")
                && rows[3].content.contains("Tool reference · chart")
        );
        assert_eq!(
            rows[3].attachments[0].url.as_deref(),
            Some("data:image/png;base64,YQ==")
        );
        assert_eq!(rows[4].role, "user");
        assert_eq!(rows[4].content, "Try again");
        assert_eq!(rows[4].attachments.len(), 1);
        assert!(rows[6].content.contains("Forecast"));
        assert_eq!(rows[7].attachments[0].name, "Report");
        assert!(
            !saved
                .iter()
                .any(|item| item.to_string().contains("PRIVATE"))
        );
        assert!(!rows.iter().any(|row| row.content.contains("YQ==")));
    }

    #[test]
    fn claude_results_and_notices_do_not_repeat_the_transcript() {
        let result = json!({"type":"result","subtype":"success","result":"Finished"});
        assert!(claude_message_items(&result, "Finished").is_empty());
        assert_eq!(claude_message_items(&result, "")[0]["text"], "Finished");
        assert!(
            claude_message_items(
                &json!({"type":"system","subtype":"init","apiKeySource":"private"}),
                ""
            )
            .is_empty()
        );
        assert_eq!(
            claude_message_items(&json!({"type":"system","subtype":"compact_boundary"}), "")[0]["type"],
            "claudeNotice"
        );
    }

    #[test]
    fn prompt_keeps_text_and_local_images() {
        let prompt = claude_prompt(&json!({"input":[
            {"type":"text","text":"Fix it"},
            {"type":"localImage","path":"/tmp/bug.png"}
        ]}));
        assert_eq!(prompt, "Fix it\n\nPlease inspect this image: /tmp/bug.png");
    }

    #[test]
    fn model_catalog_uses_cli_names_versions_and_effort_levels() {
        let reply = json!({"models":[
            {"value":"default","resolvedModel":"claude-opus-example"},
            {"value":"opus","resolvedModel":"claude-opus-example","displayName":"Opus Example","supportedEffortLevels":["high","max"]},
            {"value":"claude-opus-older","displayName":"Older Opus","overflow":true}
        ]});
        let catalog = claude_models(&reply).unwrap();
        let models = catalog["data"].as_array().unwrap();
        assert_eq!(models.len(), 2);
        assert_eq!(models[0]["model"], "opus");
        assert_eq!(models[0]["isDefault"], true);
        assert_eq!(models[0]["displayName"], "Opus Example");
        assert_eq!(
            models[0]["supportedReasoningEfforts"][1]["reasoningEffort"],
            "max"
        );
        assert_eq!(models[1]["model"], "claude-opus-older");
        assert!(claude_models(&json!({})).is_err());
    }

    #[test]
    fn maps_subscription_windows_and_keeps_missing_usage_unknown() {
        let usage = json!({"subscription_type":"max","rate_limits_available":true,"rate_limits":{
            "five_hour":{"utilization":18,"utilization_precise":17.8,"resets_at":"2026-01-01T00:00:00Z"},
            "seven_day":{"utilization":0}
        }});
        let snapshot = &claude_rate_limits(&usage).unwrap()["rateLimits"];
        assert_eq!(snapshot["primary"]["usedPercent"], 17.8);
        assert_eq!(snapshot["primary"]["resetsAt"], 1767225600);
        assert_eq!(snapshot["secondary"]["windowDurationMins"], 10080);
        assert_eq!(snapshot["secondary"]["usedPercent"], 0.0);
        assert!(
            claude_rate_limits(&json!({"rate_limits_available":false})).unwrap()["rateLimits"]
                .is_null()
        );
        assert!(claude_rate_limits(&json!({"rate_limits_available":true})).is_err());
    }

    #[tokio::test]
    #[ignore = "requires CLAUDE_CONFIG_DIR for a signed-in Claude subscription"]
    async fn reads_live_claude_models_and_subscription_limits() {
        let home = std::env::var_os("CLAUDE_CONFIG_DIR").expect("set CLAUDE_CONFIG_DIR");
        let client = ClaudeClient::new(home.into(), None).await.unwrap();
        let models = client.request("model/list", json!({})).await.unwrap();
        let names: Vec<_> = models["data"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|model| model["displayName"].as_str())
            .collect();
        assert!(!names.is_empty());
        println!("Available models: {}", names.join(", "));
        let result = client
            .request("account/rateLimits/read", json!({}))
            .await
            .unwrap();
        let limits = &result["rateLimits"];
        assert!(
            limits["primary"]["usedPercent"].is_number()
                || limits["secondary"]["usedPercent"].is_number()
        );
        println!("Subscription windows: {limits}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn streams_a_cli_turn_and_persists_normalized_history() {
        use std::os::unix::fs::PermissionsExt;

        let root = tempfile::tempdir().unwrap();
        let program = root.path().join("fake-claude");
        std::fs::write(
            &program,
            r##"#!/bin/sh
printf '%s' "$ANTHROPIC_API_KEY" > "$CLAUDE_CONFIG_DIR/key-seen"
printf '%s\n' '{"type":"system","subtype":"init","session_id":"claude-session"}'
printf '%s\n' '{"type":"assistant","session_id":"claude-session","message":{"content":[{"type":"text","text":"Claude reply"}]}}'
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"session_id":"claude-session"}'
"##,
        )
        .unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        let home = root.path().join("home");
        let client = ClaudeClient::with_program(home.clone(), Some("sk-ant-test".into()), program)
            .await
            .unwrap();
        let started = client
            .request("thread/start", json!({"cwd":root.path(),"model":"sonnet"}))
            .await
            .unwrap();
        let thread_id = started["thread"]["id"].as_str().unwrap();
        let mut events = client.subscribe();
        client
            .request(
                "turn/start",
                json!({"threadId":thread_id,"clientUserMessageId":"message","model":"sonnet","input":[{"type":"text","text":"Hello"}],"sandboxPolicy":{"type":"readOnly"}}),
            )
            .await
            .unwrap();
        loop {
            let event = timeout(Duration::from_secs(3), events.recv())
                .await
                .unwrap()
                .unwrap();
            if event["method"] == "turn/completed" {
                break;
            }
        }
        let thread = client
            .request(
                "thread/read",
                json!({"threadId":thread_id,"includeTurns":true}),
            )
            .await
            .unwrap();
        assert_eq!(thread["thread"]["providerSessionId"], "claude-session");
        assert_eq!(
            thread["thread"]["turns"][0]["items"][1]["text"],
            "Claude reply"
        );
        assert_eq!(
            std::fs::read_to_string(home.join("key-seen")).unwrap(),
            "sk-ant-test"
        );
    }
}

// Claude stores one JSON document per thread. Read it on the server, then walk
// backwards without cloning/rendering the full history or sending it to clients.
fn claude_item_page(thread: &Value, params: &Value) -> AppResult<Value> {
    let before = params["cursor"].as_str();
    let limit = params["limit"].as_u64().unwrap_or(50).clamp(1, 50) as usize;
    let mut found = before.is_none();
    let mut entries = Vec::new();
    for turn in thread["turns"].as_array().into_iter().flatten().rev() {
        for item in turn["items"].as_array().into_iter().flatten().rev() {
            if !found {
                if item["id"].as_str() == before {
                    found = true;
                }
                continue;
            }
            entries.push(json!({"item":item,"turnId":turn["id"],"startedAtMs":turn["startedAt"].as_i64().map(|time| if time > 10_000_000_000 { time } else { time * 1000 })}));
            if entries.len() > limit {
                break;
            }
        }
        if entries.len() > limit {
            break;
        }
    }
    if !found {
        return Err(AppError::BadRequest("Unknown history cursor".into()));
    }
    let more = entries.len() > limit;
    entries.truncate(limit);
    let next = if more {
        entries.last().map(|e| e["item"]["id"].clone())
    } else {
        None
    };
    Ok(json!({"data":entries,"nextCursor":next}))
}

#[cfg(test)]
#[test]
fn ui_history_claude_cursors_remain_stable_when_new_items_arrive() {
    let mut thread = json!({"turns":[{"id":"turn","startedAt":1700000000,"items":(0..125).map(|i|json!({"id":format!("i{i}"),"type":"agentMessage","text":format!("Reply {i}")})).collect::<Vec<_>>()}]});
    let original = thread.clone();
    let tail = claude_item_page(&thread, &json!({"limit":50})).unwrap();
    assert_eq!(tail["data"].as_array().unwrap().len(), 50);
    assert_eq!(tail["data"][0]["item"]["id"], "i124");
    assert_eq!(tail["nextCursor"], "i75");
    assert_eq!(tail["data"][0]["startedAtMs"], 1700000000000_i64);
    thread["turns"][0]["startedAt"] = json!(1700000000000_i64);
    let millis = claude_item_page(&thread, &json!({"limit":50})).unwrap();
    assert_eq!(millis["data"][0]["startedAtMs"], 1700000000000_i64);
    thread["turns"][0]["startedAt"] = original["turns"][0]["startedAt"].clone();
    assert_eq!(thread, original);
    thread["turns"][0]["items"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"arrival"}));
    let older =
        claude_item_page(&thread, &json!({"cursor":tail["nextCursor"],"limit":50})).unwrap();
    assert_eq!(older["data"][0]["item"]["id"], "i74");
    assert_eq!(older["data"][49]["item"]["id"], "i25");
    assert!(claude_item_page(&thread, &json!({"cursor":"invalid"})).is_err());
}
