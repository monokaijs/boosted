//! Ephemeral manager sessions host Boosted tools over Claude Code's SDK MCP channel.
use super::*;
use tokio::{
    process::ChildStdin,
    sync::{mpsc, oneshot},
    task::JoinHandle,
};

#[derive(Default)]
pub(super) struct AgentSession {
    thread: Mutex<Option<Value>>,
    active: Mutex<Option<ActiveTurn>>,
}

struct ActiveTurn {
    replies: mpsc::Sender<(Value, Value)>,
    stop: oneshot::Sender<()>,
    task: JoinHandle<()>,
}

impl AgentSession {
    pub(super) async fn thread_start(&self, mut params: Value) -> AppResult<Value> {
        let id = Uuid::new_v4().to_string();
        params["id"] = json!(id);
        let response = json!({"thread":{"id":id},"model":params["model"]});
        *self.thread.lock().await = Some(params);
        Ok(response)
    }

    pub(super) async fn turn_start(
        &self,
        client: &ClaudeClient,
        params: Value,
    ) -> AppResult<Value> {
        let thread = self
            .thread
            .lock()
            .await
            .clone()
            .filter(|thread| thread["id"] == params["threadId"])
            .ok_or_else(|| AppError::NotFound("Claude agent thread not found".into()))?;
        let mut active = self.active.lock().await;
        if active.as_ref().is_some_and(|turn| !turn.task.is_finished()) {
            return Err(AppError::Conflict(
                "Claude agent turn already running".into(),
            ));
        }
        let mut command = client.command();
        command
            .current_dir(required(&thread, "cwd")?)
            .args([
                "-p",
                "--verbose",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--no-session-persistence",
                "--strict-mcp-config",
                "--tools",
                "Read,Grep,Glob",
                "--allowedTools",
                "Read,Grep,Glob,mcp__boosted__*",
                "--permission-mode",
                "dontAsk",
                "--setting-sources",
                "",
                "--disable-slash-commands",
                "--settings",
                r#"{"disableAllHooks":true}"#,
                "--model",
                required(&params, "model")?,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if let Some(effort) = params["effort"].as_str().filter(|value| !value.is_empty()) {
            command.arg("--effort").arg(effort);
        }
        let child = command.spawn()?;
        let turn_id = Uuid::new_v4().to_string();
        let response = json!({"turn":{"id":turn_id,"status":"inProgress"}});
        let (replies, receive) = mpsc::channel(1);
        let (stop, cancelled) = oneshot::channel();
        let events = client.notifications.clone();
        let task = tokio::spawn(async move {
            let (status, error) = tokio::select! {
                result = run(child, &thread, &params, &turn_id, &events, receive) => match result {
                    Ok(()) => ("completed", None),
                    Err(error) => ("failed", Some(json!({"message":error.to_string()}))),
                },
                _ = cancelled => ("interrupted", None),
            };
            let _ = events.send(
                json!({"method":"turn/completed","params":{"threadId":thread["id"],
                "turn":{"id":turn_id,"status":status,"error":error}}}),
            );
        });
        *active = Some(ActiveTurn {
            replies,
            stop,
            task,
        });
        Ok(response)
    }

    pub(super) async fn respond(&self, id: Value, result: Value) -> AppResult<()> {
        let replies = self
            .active
            .lock()
            .await
            .as_ref()
            .map(|turn| turn.replies.clone())
            .ok_or_else(|| AppError::Conflict("Claude agent turn ended".into()))?;
        replies.send((id, result)).await.map_err(AppError::internal)
    }

    pub(super) async fn stop(&self) {
        if let Some(turn) = self.active.lock().await.take() {
            let _ = turn.stop.send(());
            let _ = turn.task.await;
        }
    }
}

async fn write(input: &mut ChildStdin, message: Value) -> AppResult<()> {
    input.write_all(format!("{message}\n").as_bytes()).await?;
    Ok(())
}

fn image_source(url: &str) -> Option<Value> {
    let (media_type, data) = url.strip_prefix("data:")?.split_once(";base64,")?;
    Some(json!({"type":"base64","media_type":media_type,"data":data}))
}

fn mcp_tool_result(reply: &Value) -> Value {
    let content: Vec<_> = reply["contentItems"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| match item["type"].as_str()? {
            "inputText" => Some(json!({"type":"text","text":item["text"]})),
            "inputImage" => {
                let source = image_source(item["imageUrl"].as_str()?)?;
                Some(json!({"type":"image","mimeType":source["media_type"],"data":source["data"]}))
            }
            _ => None,
        })
        .collect();
    json!({"isError":reply["success"] != true,"content":content})
}

async fn run(
    mut child: Child,
    thread: &Value,
    params: &Value,
    turn_id: &str,
    events: &broadcast::Sender<Value>,
    mut replies: mpsc::Receiver<(Value, Value)>,
) -> AppResult<()> {
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let tools: Vec<_> = thread["dynamicTools"].as_array().into_iter().flatten()
        .map(|tool| json!({"name":tool["name"],"description":tool["description"],"inputSchema":tool["inputSchema"]})).collect();
    let server = json!({"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"boosted","version":env!("CARGO_PKG_VERSION")}});
    let list = json!({"tools":tools});
    write(&mut stdin,json!({"type":"control_request","request_id":"init","request":{
        "subtype":"initialize","sdkMcpServers":["boosted"],
        "sdkMcpServerManifests":{"boosted":{"initializeResult":server,"toolsListResult":list}},
        "systemPrompt":[thread["baseInstructions"],thread["developerInstructions"],
            "Boosted application tools use the mcp__boosted__ prefix. Use the supplied message tool to deliver your reply."]
    }})).await?;
    while let Some(line) = lines.next_line().await? {
        let event: Value = serde_json::from_str(&line)?;
        match event["type"].as_str() {
            Some("control_response") if event["response"]["request_id"] == "init" => {
                if event["response"]["subtype"] != "success" {
                    return Err(AppError::Internal(format!(
                        "Claude agent initialization failed: {}",
                        event["response"]["error"]
                    )));
                }
                let content: Vec<_> = params["input"].as_array().into_iter().flatten().filter_map(|item| {
                    if item["type"] == "image" {
                        return Some(json!({"type":"image","source":image_source(item["url"].as_str()?)?}));
                    }
                    item["text"].as_str().map(|text|json!({"type":"text","text":text}))
                }).collect();
                write(
                    &mut stdin,
                    json!({"type":"user","session_id":"","parent_tool_use_id":null,
                    "message":{"role":"user","content":content}}),
                )
                .await?;
            }
            Some("control_request") => {
                let request = &event["request"];
                if request["subtype"] != "mcp_message" || request["server_name"] != "boosted" {
                    write(&mut stdin,json!({"type":"control_response","response":{"subtype":"error",
                        "request_id":event["request_id"],"error":"Unsupported Claude agent control request"}})).await?;
                    continue;
                }
                let msg = &request["message"];
                let mut rpc =
                    json!({"jsonrpc":"2.0","id":msg.get("id").cloned().unwrap_or(json!(0))});
                match msg["method"].as_str() {
                    Some("initialize") => {
                        rpc["result"] = server.clone();
                        rpc["result"]["protocolVersion"] = msg["params"]["protocolVersion"].clone();
                    }
                    Some("tools/list") => rpc["result"] = list.clone(),
                    Some("tools/call")
                        if tools
                            .iter()
                            .any(|tool| tool["name"] == msg["params"]["name"]) =>
                    {
                        let call = &event["request_id"];
                        events.send(json!({"id":call,"method":"item/tool/call","params":{"threadId":thread["id"],
                            "turnId":turn_id,"callId":call,"tool":msg["params"]["name"],"arguments":msg["params"]["arguments"]}}))
                            .map_err(AppError::internal)?;
                        let (id, result) = replies
                            .recv()
                            .await
                            .ok_or_else(|| AppError::Conflict("Claude agent stopped".into()))?;
                        if id != *call {
                            return Err(AppError::Internal("Claude tool reply ID mismatch".into()));
                        }
                        rpc["result"] = mcp_tool_result(&result);
                    }
                    Some("ping" | "notifications/initialized") => rpc["result"] = json!({}),
                    _ => {
                        rpc["error"] =
                            json!({"code":-32601,"message":"Unknown Boosted tool or method"})
                    }
                }
                write(
                    &mut stdin,
                    json!({"type":"control_response","response":{"subtype":"success",
                    "request_id":event["request_id"],"response":{"mcp_response":rpc}}}),
                )
                .await?;
            }
            Some("result") if event["subtype"] == "success" && event["is_error"] != true => {
                let usage = &event["usage"];
                if let (Some(input), Some(output)) = (
                    usage["input_tokens"].as_u64(),
                    usage["output_tokens"].as_u64(),
                ) {
                    let cached = usage["cache_read_input_tokens"].as_u64().unwrap_or(0);
                    let input =
                        input + cached + usage["cache_creation_input_tokens"].as_u64().unwrap_or(0);
                    let _ = events.send(json!({"method":"thread/tokenUsage/updated","params":{"threadId":thread["id"],"turnId":turn_id,
                        "tokenUsage":{"total":{"totalTokens":input + output,"inputTokens":input,
                            "outputTokens":output,"cachedInputTokens":cached}}}}));
                }
                return Ok(());
            }
            Some("result") => {
                return Err(AppError::Internal(
                    event["result"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("Claude agent failed: {}", event["errors"])),
                ));
            }
            _ => {}
        }
    }
    Err(AppError::Internal(format!(
        "Claude agent exited without a result ({})",
        child.wait().await?
    )))
}
