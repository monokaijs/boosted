mod agent_integrations;
mod agent_usage;
mod agents;
mod auth;
mod claude;
pub mod cli;
mod codex;
mod codex_transcript;
mod computer;
mod db;
mod dev_web;
mod error;
mod files;
mod git;
mod gitlab_connections;
mod group_models;
mod groups;
mod history;
mod integrations;
mod markdown_checkboxes;
mod models;
mod process;
mod providers;
mod task_comments;
mod task_planning;
pub mod updater;

use axum::{
    Extension, Json, Router,
    body::Body,
    extract::{
        ConnectInfo, DefaultBodyLimit, Multipart, Path as AxumPath, Query, Request, State,
        WebSocketUpgrade,
        ws::{Message as WsMessage, WebSocket},
    },
    http::{HeaderMap, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post, put},
};
use chrono::{TimeZone, Utc};
use codex_transcript::{codex_item_message, codex_live_item_message};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::Row;
use std::{
    collections::{HashMap, HashSet},
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::sync::{RwLock, broadcast};
use tower_http::{
    cors::{Any, CorsLayer},
    services::{ServeDir, ServeFile},
    trace::TraceLayer,
};
use uuid::Uuid;

#[cfg(feature = "embedded-web")]
use axum::http::Uri;
#[cfg(feature = "embedded-web")]
use rust_embed::Embed;

use crate::{
    auth::{
        authenticate, create_session, hash_password, token_hash, validate_username, verify_password,
    },
    codex::{CodexClient, CodexManager},
    db::Database,
    error::{AppError, AppResult},
    models::*,
};

#[derive(Clone, Debug)]
pub struct Config {
    pub bind: Option<SocketAddr>,
    pub local_bind: Option<SocketAddr>,
    pub data_dir: PathBuf,
    pub web_dir: PathBuf,
    /// Forward frontend requests to Vite during development.
    pub web_dev_url: Option<String>,
    pub web_ui_enabled: Option<bool>,
    pub allowed_ips: Option<Vec<IpAddr>>,
}

impl Config {
    pub fn default_data_dir() -> PathBuf {
        dirs_next::data_local_dir()
            .unwrap_or_else(std::env::temp_dir)
            .join("boosted")
    }

    pub fn default_web_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../web/dist")
    }

    pub fn from_env() -> Self {
        let bind = std::env::var("BOOSTED_BIND").ok().map(|value| {
            value
                .parse()
                .expect("BOOSTED_BIND must be a socket address")
        });
        let data_dir = std::env::var_os("BOOSTED_DATA_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(Self::default_data_dir);
        let web_dir = std::env::var_os("BOOSTED_WEB_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(Self::default_web_dir);
        let web_ui_enabled = std::env::var("BOOSTED_DISABLE_WEB_UI")
            .ok()
            .map(|value| !matches!(value.as_str(), "1" | "true" | "TRUE" | "yes" | "YES"));
        let allowed_ips = std::env::var("BOOSTED_ALLOWED_IPS").ok().map(|value| {
            value
                .split(',')
                .filter(|entry| !entry.trim().is_empty())
                .map(|entry| {
                    entry
                        .trim()
                        .parse()
                        .expect("BOOSTED_ALLOWED_IPS must contain comma-separated IP addresses")
                })
                .collect()
        });
        Self {
            bind,
            local_bind: None,
            data_dir,
            web_dir,
            web_dev_url: std::env::var("BOOSTED_WEB_DEV_URL").ok(),
            web_ui_enabled,
            allowed_ips,
        }
    }
}

#[cfg(feature = "embedded-web")]
#[derive(Embed)]
#[folder = "../web/dist/"]
struct EmbeddedWeb;

#[derive(Clone)]
struct PendingInput {
    request_id: Value,
    request_token: String,
    question_ids: Vec<String>,
    questions: Vec<Value>,
    client: CodexClient,
    resume_status: String,
}

#[derive(Clone)]
struct AppState {
    db: Database,
    providers: providers::ProviderManager,
    agents: agents::AgentManager,
    agent_integrations: agent_integrations::AgentIntegrationManager,
    groups: groups::GroupManager,
    codex: CodexManager,
    live: broadcast::Sender<LiveEvent>,
    sequence: Arc<AtomicU64>,
    pending_inputs: Arc<RwLock<HashMap<String, PendingInput>>>,
    active_codex_turns: Arc<RwLock<HashMap<String, String>>>,
    // A fresh thread is already live; resuming it before its rollout is persisted races app-server.
    started_codex_threads: Arc<RwLock<HashMap<String, Value>>>,
    uploads_dir: PathBuf,
    worktrees_dir: PathBuf,
    updater: updater::ServerUpdater,
}

impl AppState {
    fn emit(&self, topic: impl Into<String>, data: Value) {
        let topic = topic.into();
        let data = if topic == "assistant.updated" {
            history::agent_view(&data, None).unwrap_or(Value::Null)
        } else {
            data
        };
        let _ = self.live.send(LiveEvent {
            sequence: self.sequence.fetch_add(1, Ordering::Relaxed),
            topic,
            data,
        });
    }

    async fn event(
        &self,
        task_id: &str,
        kind: &str,
        actor: Option<&str>,
        payload: Value,
    ) -> AppResult<()> {
        let id = self.db.add_event(task_id, kind, actor, &payload).await?;
        self.emit("task.event", json!({"taskId":task_id,"eventId":id}));
        Ok(())
    }

    async fn set_task_state(
        &self,
        task_id: &str,
        status: &str,
        error: Option<&str>,
    ) -> AppResult<()> {
        sqlx::query("UPDATE tasks SET status=?,error=?,updated_at=? WHERE id=?")
            .bind(status)
            .bind(error)
            .bind(Utc::now().to_rfc3339())
            .bind(task_id)
            .execute(&self.db.pool)
            .await?;
        self.event(
            task_id,
            if status == "failed" {
                "error"
            } else {
                "status_changed"
            },
            None,
            json!({"message": task_status_message(status,error)}),
        )
        .await?;
        self.emit("task.updated", json!({"taskId":task_id,"status":status}));
        Ok(())
    }
}

pub async fn run(config: Config) -> Result<(), Box<dyn std::error::Error>> {
    run_with_updater(
        config,
        updater::ServerUpdater::disabled(
            "Server updates for the desktop application are handled by the desktop updater.",
        ),
    )
    .await
}

pub async fn run_headless(config: Config) -> Result<(), Box<dyn std::error::Error>> {
    updater::wait_for_restart_delay().await;
    if let Some(status) = updater::launch_cached_release().await? {
        if status.success() {
            return Ok(());
        }
        return Err(format!("cached Boosted release exited with {status}").into());
    }
    run_with_updater(config, updater::ServerUpdater::from_env()).await
}

pub async fn run_with_updater(
    config: Config,
    updater: updater::ServerUpdater,
) -> Result<(), Box<dyn std::error::Error>> {
    tokio::fs::create_dir_all(&config.data_dir).await?;
    let db = Database::connect(&config.data_dir.join("boosted.sqlite3")).await?;
    let global_settings = db.global_settings().await?;
    let bind = config.bind.unwrap_or_else(|| {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), global_settings.web_port)
    });
    let web_ui_enabled = config
        .web_ui_enabled
        .unwrap_or(global_settings.web_ui_enabled);
    let allowed_ips = match config.allowed_ips {
        Some(allowed_ips) => allowed_ips,
        None => global_settings
            .allowed_ips
            .iter()
            .map(|value| value.parse::<IpAddr>())
            .collect::<Result<Vec<_>, _>>()?,
    };
    // Reserve the HTTP ports before the slower Codex discovery starts. Desktop
    // webviews can begin requesting /setup as soon as their shell loads; an
    // already-listening socket lets that request wait for initialization instead
    // of failing immediately with a connection-refused error.
    let listener = tokio::net::TcpListener::bind(bind).await?;
    let local_listener = match config
        .local_bind
        .filter(|local_bind| !bind_covers(bind, *local_bind))
    {
        Some(local_bind) => Some((local_bind, tokio::net::TcpListener::bind(local_bind).await?)),
        None => None,
    };
    let state =
        initialize_app_state(&config.data_dir, db, CodexManager::new().await, updater).await?;
    tokio::spawn(agents::scheduler(state.clone()));
    let scheduler_state = state.clone();
    tokio::spawn(async move {
        integration_scheduler(scheduler_state).await;
    });
    let app = router(
        state,
        &config.web_dir,
        config.web_dev_url.as_deref(),
        web_ui_enabled,
        allowed_ips,
    );
    if let Some((local_bind, local_listener)) = local_listener {
        let local_app = app.clone();
        tokio::spawn(async move {
            tracing::info!(address=%local_bind, "Boosted local API listening");
            if let Err(error) = axum::serve(
                local_listener,
                local_app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            {
                tracing::warn!(%error, address=%local_bind, "Boosted local API stopped");
            }
        });
    }
    tracing::info!(address=%bind, web_ui_enabled, "Boosted server listening");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

// Shared by production startup and restart regressions. No schedulers or HTTP
// handlers may use the new state until this initialization has completed.
async fn initialize_app_state(
    data_dir: &Path,
    db: Database,
    codex: CodexManager,
    updater: updater::ServerUpdater,
) -> AppResult<AppState> {
    // Freshness generations come from the process-local sequence below. Cached
    // UI details are disposable: a previous process's generation must never
    // suppress current provider data after the sequence restarts at 1.
    sqlx::query("DELETE FROM feature_documents WHERE namespace='chat-ui-items'")
        .execute(&db.pool)
        .await?;
    let uploads_dir = data_dir.join("uploads");
    tokio::fs::create_dir_all(&uploads_dir).await?;
    let (live, _) = broadcast::channel(4096);
    let agents = agents::AgentManager::load(&db).await?;
    let agent_integrations =
        agent_integrations::AgentIntegrationManager::new(data_dir.join("integration-secrets"))
            .await?;
    let state = AppState {
        agents,
        agent_integrations,
        groups: groups::GroupManager::default(),
        providers: providers::ProviderManager::new(data_dir.join("providers/codex/accounts")),
        db,
        codex,
        live,
        sequence: Arc::new(AtomicU64::new(1)),
        pending_inputs: Arc::new(RwLock::new(HashMap::new())),
        active_codex_turns: Arc::new(RwLock::new(HashMap::new())),
        started_codex_threads: Arc::new(RwLock::new(HashMap::new())),
        uploads_dir,
        worktrees_dir: data_dir.join("worktrees"),
        updater,
    };
    Ok(state)
}

fn bind_covers(bind: SocketAddr, local_bind: SocketAddr) -> bool {
    bind.port() == local_bind.port() && (bind.ip().is_unspecified() || bind.ip() == local_bind.ip())
}

fn router(
    state: AppState,
    web_dir: &Path,
    web_dev_url: Option<&str>,
    web_ui_enabled: bool,
    allowed_ips: Vec<IpAddr>,
) -> Router {
    let public = Router::new()
        .route("/health", get(health))
        .route("/setup", get(setup_state))
        .route("/setup/admin", post(create_admin))
        .route("/auth/login", post(login))
        .route("/ws", get(live_ws));
    let protected = Router::new()
        .route("/providers", get(providers::list_providers))
        .route(
            "/provider-model-presets",
            get(providers::read_model_presets).put(providers::update_model_presets),
        )
        .route(
            "/provider-accounts",
            get(providers::list_accounts).post(providers::create_account),
        )
        .route("/provider-accounts/limits", get(providers::account_limits))
        .route(
            "/provider-accounts/{id}",
            get(providers::read_account)
                .patch(providers::update_account)
                .delete(providers::delete_account),
        )
        .route(
            "/provider-accounts/{id}/authenticate",
            post(providers::authenticate_account),
        )
        .route(
            "/provider-accounts/{id}/models",
            get(providers::account_models),
        )
        .route(
            "/agents",
            get(agents::list_agents).post(agents::create_agent),
        )
        .route("/groups", get(groups::list).post(groups::create))
        .route(
            "/groups/{id}",
            get(groups::read)
                .patch(groups::update)
                .delete(groups::delete),
        )
        .route(
            "/groups/{id}/messages/{message}/attachments/{attachment}",
            get(groups::download_attachment),
        )
        .route("/groups/{id}/usage", get(agent_usage::read_group_usage))
        .route("/groups/{id}/checkboxes", patch(groups::checkbox))
        .route(
            "/groups/{id}/messages",
            get(groups::messages)
                .post(groups::send)
                .layer(DefaultBodyLimit::max(15 * 1024 * 1024)),
        )
        .route(
            "/groups/{id}/tasks",
            get(groups::tasks).post(groups::create_task),
        )
        .route("/groups/{id}/tasks/{task}", patch(groups::patch_task))
        .route("/groups/{id}/tasks/{task}/reviews", post(groups::review))
        .route(
            "/groups/{id}/tasks/{task}/cancel",
            post(groups::cancel_task),
        )
        .route("/groups/{id}/tasks/{task}/retry", post(groups::retry_task))
        .route("/groups/{id}/stop", post(groups::stop))
        .route("/groups/{id}/resume", post(groups::resume))
        .route("/agents/{id}", get(agents::read_agent))
        .route(
            "/agents/{id}/messages/{message}/attachments/{attachment}",
            get(agents::download_attachment),
        )
        .route(
            "/agents/{id}/integrations",
            get(agent_integrations::list).post(agent_integrations::create),
        )
        .route(
            "/agents/{agent_id}/integrations/{integration_id}",
            patch(agent_integrations::update).delete(agent_integrations::delete),
        )
        .route(
            "/agents/{agent_id}/integrations/{integration_id}/test",
            post(agent_integrations::test),
        )
        .route(
            "/agents/{agent_id}/integrations/{integration_id}/chats",
            get(agent_integrations::chats),
        )
        .route(
            "/agents/{agent_id}/integrations/{integration_id}/chats/{chat_id}/approve",
            post(agent_integrations::approve),
        )
        .route(
            "/agents/{agent_id}/integrations/{integration_id}/chats/{chat_id}/revoke",
            post(agent_integrations::revoke),
        )
        .route("/agents/{id}/checkboxes", patch(agents::checkbox))
        .route("/agents/usage", get(agent_usage::read_usage))
        .route(
            "/agents/{id}/messages",
            post(agents::send_message).layer(DefaultBodyLimit::max(15 * 1024 * 1024)),
        )
        .route("/agents/{id}/stop", post(agents::stop_agent))
        .route(
            "/agents/{id}/avatar",
            put(agents::update_avatar).layer(DefaultBodyLimit::max(3 * 1024 * 1024)),
        )
        .route(
            "/agents/{id}/follow-ups/{followup_id}",
            delete(agents::cancel_followup),
        )
        .route("/auth/me", get(me))
        .route("/auth/session", delete(logout))
        .route("/auth/password", put(change_password))
        .route(
            "/settings/global",
            get(read_global_settings).put(update_global_settings),
        )
        .route("/updates/status", get(read_update_status))
        .route("/updates/check", post(check_for_update))
        .route("/updates/install", post(install_update))
        .route("/users", get(list_users).post(create_user))
        .route("/users/{id}", patch(patch_user))
        .route("/codex/login", post(start_codex_login))
        .route("/codex/options", get(read_codex_options))
        .route(
            "/task-attachments",
            post(upload_task_attachment).layer(DefaultBodyLimit::max(22 * 1024 * 1024)),
        )
        .route(
            "/task-attachments/{id}",
            delete(delete_pending_task_attachment),
        )
        .route(
            "/codex/attachments",
            post(upload_codex_attachment).layer(DefaultBodyLimit::max(12 * 1024 * 1024)),
        )
        .route(
            "/codex/attachments/{id}",
            get(download_codex_attachment).delete(delete_codex_attachment),
        )
        .route(
            "/codex/chats",
            get(list_codex_chats).post(create_codex_chat),
        )
        .route("/codex/chats/{id}", get(read_codex_chat))
        .route("/codex/chats/{id}/file", get(download_codex_file))
        .route(
            "/codex/chats/{id}/messages",
            get(coding_history).post(send_codex_message),
        )
        .route("/codex/chats/{id}/items/{item}", get(coding_detail))
        .route(
            "/codex/chats/{id}/items/{item}/attachments/{attachment}",
            get(coding_attachment),
        )
        .route("/codex/chats/{id}/stop", post(stop_codex_turn))
        .route(
            "/codex/chats/{id}/approvals",
            get(providers::pending_approvals),
        )
        .route(
            "/codex/chats/{id}/approvals/{request_id}",
            post(providers::answer_approval),
        )
        .route("/folders", get(browse_folders))
        .route("/projects", get(list_projects).post(create_project))
        .route("/projects/{id}/icon", put(update_project_icon))
        .route("/projects/{id}/files", get(list_project_files))
        .route("/projects/{id}/file", get(read_project_file))
        .route("/projects/{id}/git/branches", get(list_project_branches))
        .route(
            "/projects/{id}/git/branch",
            get(read_project_branch).post(switch_project_branch),
        )
        .route("/projects/{id}/git/status", get(project_git_status))
        .route("/projects/{id}/git/history", get(project_git_history))
        .route("/projects/{id}/git/diff", get(project_git_diff))
        .route("/projects/{id}/git/stage", post(project_git_stage))
        .route("/projects/{id}/git/unstage", post(project_git_unstage))
        .route("/projects/{id}/git/discard", post(project_git_discard))
        .route("/projects/{id}/git/commit", post(project_git_commit))
        .route(
            "/projects/{id}/integrations",
            get(list_integrations).post(create_integration),
        )
        .route(
            "/projects/{id}/integrations/discover",
            post(discover_integration_targets),
        )
        .route(
            "/projects/{project_id}/integrations/{id}",
            put(update_integration).delete(delete_integration),
        )
        .route(
            "/projects/{project_id}/integrations/{id}/sync",
            post(sync_integration),
        )
        .route(
            "/projects/{id}/codex-settings",
            get(read_workspace_codex_settings).put(update_workspace_codex_settings),
        )
        .route(
            "/projects/{id}/codex-settings/mcps",
            post(upsert_workspace_mcp),
        )
        .route(
            "/gitlab-connections",
            get(gitlab_connections::list).post(gitlab_connections::create),
        )
        .route(
            "/gitlab-connections/{id}",
            put(gitlab_connections::update).delete(gitlab_connections::delete),
        )
        .route("/tasks", get(list_tasks).post(create_task))
        .route("/tasks/{id}", get(get_task))
        .route("/tasks/{id}/events", get(task_events))
        .route("/tasks/{id}/history", get(task_history))
        .route("/tasks/{id}/events/{event}", get(task_event_detail))
        .route("/tasks/{id}/source/activity", get(task_source_activity))
        .route("/tasks/{id}/source/asset", get(task_source_asset))
        .route(
            "/tasks/{id}/checkboxes",
            patch(markdown_checkboxes::task_checkbox),
        )
        .route(
            "/tasks/{task_id}/attachments/{id}",
            get(download_task_attachment),
        )
        .route("/tasks/{id}/messages", post(send_task_message))
        .route("/tasks/{id}/answers", post(answer_task_questions))
        .route("/tasks/{id}/plan", post(start_task_plan))
        .route("/tasks/{id}/plan/approve", post(approve_plan))
        .route("/tasks/{id}/stop", post(stop_task))
        .route("/tasks/{id}/status", put(update_task_status))
        .route("/tasks/{id}/files", get(list_files))
        .route("/tasks/{id}/file", get(read_file).put(write_file))
        .route("/tasks/{id}/artifact", get(download_task_artifact))
        .route("/tasks/{id}/git/status", get(git_status))
        .route("/tasks/{id}/git/diff", get(git_diff))
        .route("/tasks/{id}/git/stage", post(git_stage))
        .route("/tasks/{id}/git/unstage", post(git_unstage))
        .route("/tasks/{id}/git/discard", post(git_discard))
        .route("/tasks/{id}/git/commit", post(git_commit))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            auth_middleware,
        ));
    let api = public.merge(protected).with_state(state);
    let app = Router::new()
        .nest("/api/v1", api)
        .layer(
            CorsLayer::new()
                .allow_origin(Any)
                .allow_headers(Any)
                .expose_headers([header::CONTENT_DISPOSITION, header::CONTENT_TYPE])
                .allow_methods([
                    Method::GET,
                    Method::POST,
                    Method::PUT,
                    Method::PATCH,
                    Method::DELETE,
                ]),
        )
        .layer(TraceLayer::new_for_http());
    let app = if web_ui_enabled {
        match web_dev_url {
            Some(url) => dev_web::proxy(app, url),
            None => web_app_fallback(app, web_dir),
        }
    } else {
        tracing::info!("Web UI serving is disabled");
        app
    };
    let allowed_ips = Arc::new(
        allowed_ips
            .into_iter()
            .map(normalize_ip)
            .collect::<HashSet<_>>(),
    );
    app.layer(middleware::from_fn_with_state(
        allowed_ips,
        ip_allowlist_middleware,
    ))
}

fn web_app_fallback(app: Router, web_dir: &Path) -> Router {
    // Release desktops and the bundled backend must use the same compiled assets.
    // Headless installations can still explicitly override the web directory.
    #[cfg(all(feature = "embedded-web", not(debug_assertions)))]
    if web_dir == Config::default_web_dir() {
        return embedded_web_fallback(app, web_dir);
    }
    let index = web_dir.join("index.html");
    if index.is_file() {
        return app
            .fallback_service(ServeDir::new(web_dir).not_found_service(ServeFile::new(index)));
    }
    embedded_web_fallback(app, web_dir)
}

fn normalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(ip) => ip
            .to_ipv4_mapped()
            .map(IpAddr::V4)
            .unwrap_or(IpAddr::V6(ip)),
        ip => ip,
    }
}

async fn ip_allowlist_middleware(
    State(allowed_ips): State<Arc<HashSet<IpAddr>>>,
    request: Request<Body>,
    next: Next,
) -> Response {
    if allowed_ips.is_empty() {
        return next.run(request).await;
    }
    let peer_ip = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(address)| normalize_ip(address.ip()));
    if peer_ip_allowed(&allowed_ips, peer_ip) {
        next.run(request).await
    } else {
        StatusCode::FORBIDDEN.into_response()
    }
}

fn peer_ip_allowed(allowed_ips: &HashSet<IpAddr>, peer_ip: Option<IpAddr>) -> bool {
    allowed_ips.is_empty()
        || peer_ip
            .map(normalize_ip)
            .is_some_and(|ip| ip.is_loopback() || allowed_ips.contains(&ip))
}

#[cfg(feature = "embedded-web")]
fn embedded_web_fallback(app: Router, web_dir: &Path) -> Router {
    tracing::debug!(path=%web_dir.display(), "external web assets not found; using embedded frontend");
    app.fallback(embedded_web_asset)
}

#[cfg(feature = "embedded-web")]
async fn embedded_web_asset(uri: Uri) -> Response {
    let requested = uri.path().trim_start_matches('/');
    let path = if requested.is_empty() {
        "index.html"
    } else {
        requested
    };
    let asset = EmbeddedWeb::get(path)
        .map(|asset| (path, asset))
        .or_else(|| EmbeddedWeb::get("index.html").map(|asset| ("index.html", asset)));
    match asset {
        Some((asset_path, asset)) => {
            let content_type = mime_guess::from_path(asset_path).first_or_octet_stream();
            (
                [(header::CONTENT_TYPE, content_type.as_ref())],
                asset.data.into_owned(),
            )
                .into_response()
        }
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[cfg(not(feature = "embedded-web"))]
fn embedded_web_fallback(app: Router, web_dir: &Path) -> Router {
    tracing::warn!(path=%web_dir.display(), "web assets not found; build the frontend or set BOOSTED_WEB_DIR");
    let index = web_dir.join("index.html");
    app.fallback_service(ServeDir::new(web_dir).not_found_service(ServeFile::new(index)))
}

async fn auth_middleware(
    State(state): State<AppState>,
    headers: HeaderMap,
    mut request: Request<Body>,
    next: Next,
) -> Response {
    let token = bearer(&headers);
    let authenticated = match token {
        Some(token) => authenticate(&state.db, token).await.ok(),
        None => None,
    };
    match authenticated {
        Some(user) => {
            request.extensions_mut().insert(user);
            next.run(request).await
        }
        None => AppError::Unauthorized.into_response(),
    }
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("authorization")?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
}
fn ensure_admin(user: &AuthUser) -> AppResult<()> {
    if user.role == "admin" {
        Ok(())
    } else {
        Err(AppError::Forbidden)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthResponse {
    ok: bool,
    version: &'static str,
    codex_available: bool,
}
async fn health(State(state): State<AppState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        ok: true,
        version: env!("CARGO_PKG_VERSION"),
        codex_available: state.codex.info().await.available,
    })
}

async fn read_update_status(State(state): State<AppState>) -> Json<updater::UpdateStatus> {
    Json(state.updater.status())
}

async fn check_for_update(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
) -> AppResult<Json<updater::UpdateStatus>> {
    ensure_admin(&user)?;
    Ok(Json(state.updater.check().await?))
}

async fn install_update(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
) -> AppResult<Json<updater::UpdateStatus>> {
    ensure_admin(&user)?;
    Ok(Json(state.updater.install_and_restart().await?))
}

async fn setup_state(State(state): State<AppState>) -> AppResult<Json<Value>> {
    Ok(Json(
        json!({"needsSetup":state.db.user_count().await? == 0,"codex":state.codex.info().await}),
    ))
}

#[derive(Serialize)]
struct SessionResponse {
    token: String,
    user: User,
}

async fn create_admin(
    State(state): State<AppState>,
    Json(input): Json<Credentials>,
) -> AppResult<(StatusCode, Json<SessionResponse>)> {
    if state.db.user_count().await? != 0 {
        return Err(AppError::Conflict("administrator already exists".into()));
    }
    let username = validate_username(&input.username)?;
    let hash = hash_password(&input.password)?;
    let id = Uuid::new_v4().to_string();
    let now = Utc::now().to_rfc3339();
    sqlx::query("INSERT INTO users(id,username,password_hash,role,must_change_password,disabled,created_at) VALUES(?,?,?,'admin',0,0,?)").bind(&id).bind(username).bind(hash).bind(now).execute(&state.db.pool).await.map_err(|_| AppError::Conflict("administrator already exists".into()))?;
    let (token, user) = create_session(&state.db, state.db.user(&id).await?).await?;
    Ok((StatusCode::CREATED, Json(SessionResponse { token, user })))
}

async fn login(
    State(state): State<AppState>,
    Json(input): Json<Credentials>,
) -> AppResult<Json<SessionResponse>> {
    let (user, hash) = state
        .db
        .user_by_username_with_hash(&input.username)
        .await?
        .ok_or(AppError::Unauthorized)?;
    if user.disabled || !verify_password(&input.password, &hash) {
        return Err(AppError::Unauthorized);
    }
    let (token, user) = create_session(&state.db, user).await?;
    Ok(Json(SessionResponse { token, user }))
}

async fn me(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
) -> AppResult<Json<User>> {
    Ok(Json(state.db.user(&user.id).await?))
}

async fn logout(
    State(state): State<AppState>,
    Extension(_user): Extension<AuthUser>,
    headers: HeaderMap,
) -> AppResult<StatusCode> {
    let token = bearer(&headers).ok_or(AppError::Unauthorized)?;
    state.db.revoke_session(&token_hash(token)).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn change_password(
    State(state): State<AppState>,
    Extension(auth_user): Extension<AuthUser>,
    Json(input): Json<PasswordChange>,
) -> AppResult<Json<User>> {
    let (user, hash) = state
        .db
        .user_by_username_with_hash(&auth_user.username)
        .await?
        .ok_or(AppError::Unauthorized)?;
    if !verify_password(&input.current_password, &hash) {
        return Err(AppError::BadRequest("current password is incorrect".into()));
    }
    let next = hash_password(&input.next_password)?;
    sqlx::query("UPDATE users SET password_hash=?,must_change_password=0 WHERE id=?")
        .bind(next)
        .bind(&user.id)
        .execute(&state.db.pool)
        .await?;
    Ok(Json(state.db.user(&user.id).await?))
}

async fn read_global_settings(
    State(state): State<AppState>,
    Extension(_user): Extension<AuthUser>,
) -> AppResult<Json<GlobalSettings>> {
    Ok(Json(state.db.global_settings().await?))
}

async fn update_global_settings(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    Json(input): Json<GlobalSettingsUpdate>,
) -> AppResult<Json<GlobalSettings>> {
    ensure_admin(&user)?;
    if input.web_port == 0 {
        return Err(AppError::BadRequest(
            "web port must be between 1 and 65535".into(),
        ));
    }
    let mut allowed_ips = HashSet::new();
    for value in input.allowed_ips {
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        let ip = value.parse::<IpAddr>().map_err(|_| {
            AppError::BadRequest(format!("'{value}' is not a valid IPv4 or IPv6 address"))
        })?;
        allowed_ips.insert(normalize_ip(ip).to_string());
    }
    let mut allowed_ips = allowed_ips.into_iter().collect::<Vec<_>>();
    allowed_ips.sort();
    let settings = GlobalSettings {
        web_port: input.web_port,
        web_ui_enabled: input.web_ui_enabled,
        allowed_ips,
        updated_at: None,
    };
    Ok(Json(state.db.update_global_settings(&settings).await?))
}

async fn list_users(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
) -> AppResult<Json<Vec<User>>> {
    ensure_admin(&user)?;
    Ok(Json(state.db.users().await?))
}

async fn create_user(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    Json(input): Json<Credentials>,
) -> AppResult<(StatusCode, Json<User>)> {
    ensure_admin(&user)?;
    let username = validate_username(&input.username)?;
    let hash = hash_password(&input.password)?;
    let id = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO users(id,username,password_hash,role,must_change_password,disabled,created_at) VALUES(?,?,?,'member',1,0,?)").bind(&id).bind(username).bind(hash).bind(Utc::now().to_rfc3339()).execute(&state.db.pool).await.map_err(|_| AppError::Conflict("username is already in use".into()))?;
    Ok((StatusCode::CREATED, Json(state.db.user(&id).await?)))
}

async fn patch_user(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<UserPatch>,
) -> AppResult<Json<User>> {
    ensure_admin(&user)?;
    let target = state.db.user(&id).await?;
    if target.role == "admin" {
        return Err(AppError::BadRequest(
            "the administrator account cannot be disabled".into(),
        ));
    }
    sqlx::query("UPDATE users SET disabled=? WHERE id=?")
        .bind(input.disabled)
        .bind(&id)
        .execute(&state.db.pool)
        .await?;
    if input.disabled {
        sqlx::query("DELETE FROM sessions WHERE user_id=?")
            .bind(&id)
            .execute(&state.db.pool)
            .await?;
    }
    Ok(Json(state.db.user(&id).await?))
}

async fn start_codex_login(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
) -> AppResult<Json<Value>> {
    ensure_admin(&user)?;
    Ok(Json(state.codex.start_device_login().await?))
}

fn access_options() -> Vec<CodexAccessOption> {
    vec![
        CodexAccessOption {
            id: "fullAccess".into(),
            label: "Full access".into(),
            description: "Read and write anywhere; network access is available.".into(),
        },
        CodexAccessOption {
            id: "workspaceWrite".into(),
            label: "Workspace".into(),
            description: "Write only inside the task worktree; network access is available.".into(),
        },
        CodexAccessOption {
            id: "readOnly".into(),
            label: "Read only".into(),
            description: "Inspect files without writing or using the network.".into(),
        },
    ]
}

async fn load_codex_options(client: &CodexClient) -> AppResult<CodexOptions> {
    let response = client
        .request("model/list", json!({"limit":100,"includeHidden":false}))
        .await?;
    let models = response
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            if entry
                .get("hidden")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                return None;
            }
            let model = entry
                .get("model")
                .or_else(|| entry.get("id"))
                .and_then(Value::as_str)?
                .to_string();
            let id = entry
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or(&model)
                .to_string();
            let default_reasoning_effort = entry
                .get("defaultReasoningEffort")
                .and_then(Value::as_str)
                .unwrap_or("medium")
                .to_string();
            let supported_reasoning_efforts = entry
                .get("supportedReasoningEfforts")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|effort| {
                    Some(CodexReasoningEffortOption {
                        id: effort
                            .get("reasoningEffort")
                            .and_then(Value::as_str)?
                            .to_string(),
                        description: effort
                            .get("description")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                    })
                })
                .collect();
            Some(CodexModelOption {
                id,
                model,
                display_name: entry
                    .get("displayName")
                    .and_then(Value::as_str)
                    .unwrap_or("Codex")
                    .to_string(),
                description: entry
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                default_reasoning_effort,
                supported_reasoning_efforts,
                input_modalities: entry
                    .get("inputModalities")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_else(|| vec!["text".into(), "image".into()]),
                is_default: entry
                    .get("isDefault")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            })
        })
        .collect::<Vec<_>>();
    let default_model = models
        .iter()
        .find(|model| model.is_default)
        .or_else(|| models.first())
        .map(|model| model.model.clone())
        .ok_or_else(|| AppError::Internal("Codex returned no available models".into()))?;
    Ok(CodexOptions {
        models,
        access_modes: access_options(),
        default_model,
        default_access_mode: "fullAccess".into(),
        has_model_preset: false,
    })
}

async fn read_codex_options(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
) -> AppResult<Json<CodexOptions>> {
    let client = match query.get("threadId") {
        Some(id) => providers::client_for_thread(&state, id).await?,
        None => providers::new_work_client(&state, false).await?.1,
    };
    // Existing chats keep their runtime; presets initialize new shared chats/tasks.
    Ok(Json(
        if query.contains_key("threadId")
            || query.get("catalog").is_some_and(|value| value == "true")
        {
            load_codex_options(&client).await?
        } else {
            providers::model_options(&state, &client).await?
        },
    ))
}

fn codex_image_extension(mime_type: &str) -> Option<&'static str> {
    match mime_type {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/webp" => Some("webp"),
        "image/gif" => Some("gif"),
        _ => None,
    }
}

async fn upload_codex_attachment(
    State(state): State<AppState>,
    mut multipart: Multipart,
) -> AppResult<(StatusCode, Json<CodexAttachment>)> {
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|error| AppError::BadRequest(format!("invalid attachment: {error}")))?
    {
        if field.name() != Some("file") {
            continue;
        }
        let original_name = field
            .file_name()
            .and_then(|name| Path::new(name).file_name())
            .and_then(|name| name.to_str())
            .unwrap_or("image")
            .to_string();
        let mime_type = field.content_type().unwrap_or("").to_string();
        let extension = codex_image_extension(&mime_type).ok_or_else(|| {
            AppError::BadRequest("attachments must be PNG, JPEG, WebP, or GIF images".into())
        })?;
        let bytes = field
            .bytes()
            .await
            .map_err(|error| AppError::BadRequest(format!("unable to read attachment: {error}")))?;
        if bytes.is_empty() {
            return Err(AppError::BadRequest("attachment is empty".into()));
        }
        if bytes.len() > 10 * 1024 * 1024 {
            return Err(AppError::BadRequest(
                "attachment exceeds the 10 MB limit".into(),
            ));
        }
        let id = format!("{}.{}", Uuid::new_v4(), extension);
        tokio::fs::write(state.uploads_dir.join(&id), bytes).await?;
        return Ok((
            StatusCode::CREATED,
            Json(CodexAttachment {
                id,
                name: original_name,
                mime_type,
            }),
        ));
    }
    Err(AppError::BadRequest("image attachment is required".into()))
}

async fn download_codex_attachment(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> AppResult<Response> {
    let path = codex_attachment_path(&state.uploads_dir, &id)?;
    file_response(&path).await
}

async fn delete_codex_attachment(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> AppResult<StatusCode> {
    let path = codex_attachment_path(&state.uploads_dir, &id)?;
    tokio::fs::remove_file(path).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn upload_task_attachment(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    mut multipart: Multipart,
) -> AppResult<(StatusCode, Json<TaskAttachment>)> {
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|error| AppError::BadRequest(format!("invalid attachment: {error}")))?
    {
        if field.name() != Some("file") {
            continue;
        }
        let name = field
            .file_name()
            .and_then(|name| Path::new(name).file_name())
            .and_then(|name| name.to_str())
            .unwrap_or("attachment")
            .to_string();
        let mime_type = field
            .content_type()
            .unwrap_or("application/octet-stream")
            .to_string();
        let bytes = field
            .bytes()
            .await
            .map_err(|error| AppError::BadRequest(format!("unable to read attachment: {error}")))?;
        if bytes.is_empty() {
            return Err(AppError::BadRequest("attachment is empty".into()));
        }
        if bytes.len() > 20 * 1024 * 1024 {
            return Err(AppError::BadRequest(
                "attachment exceeds the 20 MB limit".into(),
            ));
        }
        let id = Uuid::new_v4().to_string();
        let path = state.uploads_dir.join(format!("task-{id}"));
        tokio::fs::write(&path, &bytes).await?;
        sqlx::query("INSERT INTO pending_task_attachments(id,name,mime_type,size,path,created_by,created_at) VALUES(?,?,?,?,?,?,?)")
            .bind(&id).bind(&name).bind(&mime_type).bind(bytes.len() as i64).bind(path.to_string_lossy().to_string())
            .bind(&user.id).bind(Utc::now().to_rfc3339()).execute(&state.db.pool).await?;
        return Ok((
            StatusCode::CREATED,
            Json(TaskAttachment {
                id,
                name,
                mime_type,
                size: bytes.len() as i64,
            }),
        ));
    }
    Err(AppError::BadRequest("attachment is required".into()))
}

async fn delete_pending_task_attachment(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    AxumPath(id): AxumPath<String>,
) -> AppResult<StatusCode> {
    let row = sqlx::query("SELECT path FROM pending_task_attachments WHERE id=? AND created_by=?")
        .bind(&id)
        .bind(&user.id)
        .fetch_optional(&state.db.pool)
        .await?
        .ok_or_else(|| AppError::NotFound("attachment not found".into()))?;
    let path: String = row.get("path");
    sqlx::query("DELETE FROM pending_task_attachments WHERE id=?")
        .bind(&id)
        .execute(&state.db.pool)
        .await?;
    let _ = tokio::fs::remove_file(path).await;
    Ok(StatusCode::NO_CONTENT)
}

async fn download_task_attachment(
    State(state): State<AppState>,
    AxumPath((task_id, id)): AxumPath<(String, String)>,
) -> AppResult<Response> {
    let row =
        sqlx::query("SELECT name,mime_type,path FROM task_attachments WHERE id=? AND task_id=?")
            .bind(&id)
            .bind(&task_id)
            .fetch_optional(&state.db.pool)
            .await?
            .ok_or_else(|| AppError::NotFound("attachment not found".into()))?;
    let bytes = tokio::fs::read(row.get::<String, _>("path")).await?;
    let name = row.get::<String, _>("name").replace(['\r', '\n', '"'], "_");
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", row.get::<String, _>("mime_type"))
        .header(
            "content-disposition",
            format!("attachment; filename=\"{name}\""),
        )
        .body(Body::from(bytes))
        .map_err(|error| AppError::Internal(error.to_string()))
}

fn codex_attachment_path(root: &Path, id: &str) -> AppResult<PathBuf> {
    let candidate = Path::new(id);
    if candidate.file_name().and_then(|name| name.to_str()) != Some(id) {
        return Err(AppError::BadRequest("invalid attachment id".into()));
    }
    let stem = candidate
        .file_stem()
        .and_then(|stem| stem.to_str())
        .ok_or_else(|| AppError::BadRequest("invalid attachment id".into()))?;
    Uuid::parse_str(stem).map_err(|_| AppError::BadRequest("invalid attachment id".into()))?;
    let extension = candidate
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("");
    if !matches!(extension, "png" | "jpg" | "webp" | "gif") {
        return Err(AppError::BadRequest("invalid attachment id".into()));
    }
    let path = root.join(id);
    if !path.is_file() {
        return Err(AppError::NotFound("attachment not found".into()));
    }
    Ok(path)
}

fn compact_chat_text(value: String, fallback: &str) -> String {
    let compact = value.split_whitespace().collect::<Vec<_>>().join(" ");
    let value = if compact.is_empty() {
        fallback
    } else {
        &compact
    };
    value.chars().take(220).collect()
}

fn codex_source(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(source)) => source.clone(),
        Some(Value::Object(source)) => source
            .keys()
            .next()
            .cloned()
            .unwrap_or_else(|| "unknown".into()),
        _ => "unknown".into(),
    }
}

fn codex_time(value: Option<i64>) -> String {
    let seconds = value.unwrap_or_default();
    let timestamp = if seconds > 10_000_000_000 {
        Utc.timestamp_millis_opt(seconds).single()
    } else {
        Utc.timestamp_opt(seconds, 0).single()
    };
    timestamp.unwrap_or_else(Utc::now).to_rfc3339()
}

fn codex_chat(thread: &Value) -> CodexChat {
    let preview = thread
        .get("preview")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let title = thread
        .get("name")
        .and_then(Value::as_str)
        .filter(|name| !name.trim().is_empty())
        .unwrap_or(preview);
    CodexChat {
        project_id: None,
        task_id: None,
        id: thread
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        title: compact_chat_text(title.to_string(), "Untitled chat"),
        preview: compact_chat_text(preview.to_string(), ""),
        cwd: thread
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        source: codex_source(thread.get("source")),
        model: thread
            .get("model")
            .or_else(|| thread.get("modelProvider"))
            .and_then(Value::as_str)
            .map(str::to_string),
        updated_at: codex_time(
            thread
                .get("recencyAt")
                .or_else(|| thread.get("updatedAt"))
                .and_then(Value::as_i64),
        ),
        is_pinned: thread
            .get("isPinned")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        status: thread
            .pointer("/status/type")
            .and_then(Value::as_str)
            .unwrap_or("notLoaded")
            .to_string(),
    }
}

#[derive(Deserialize, Default)]
struct CodexChatListQuery {
    cwd: Option<String>,
}

fn apply_codex_chat_activity(
    chat: &mut CodexChat,
    active_turn_id: Option<&str>,
    approvals: &[Value],
) {
    if let Some(turn_id) = active_turn_id {
        chat.status = if approvals.iter().any(|approval| {
            approval["threadId"].as_str() == Some(chat.id.as_str())
                && approval["turnId"].as_str() == Some(turn_id)
        }) {
            "needs_input"
        } else {
            "active"
        }
        .to_string();
    }
}

async fn refresh_codex_chat_activity(state: &AppState, chats: &mut [CodexChat]) -> AppResult<()> {
    let approvals = providers::documents(&state.db, "approvals").await?;
    let active = state.active_codex_turns.read().await;
    for chat in chats {
        let turn_id = active.get(&chat.id).map(String::as_str);
        apply_codex_chat_activity(chat, turn_id, &approvals);
    }
    Ok(())
}

async fn list_codex_chats(
    State(state): State<AppState>,
    Query(query): Query<CodexChatListQuery>,
) -> AppResult<Json<Vec<CodexChat>>> {
    let client = state.codex.client().await.ok();
    let mut chats = Vec::new();
    let mut cursor: Option<String> = None;
    while let Some(client) = &client {
        let result = match client
            .request(
                "thread/list",
                json!({
                    "cursor": cursor,
                    "limit": 100,
                    "sortKey": "recency_at",
                    "sortDirection": "desc",
                    "sourceKinds": ["cli", "vscode", "exec", "appServer", "unknown"],
                    "cwd": query.cwd.as_deref(),
                    "archived": false
                }),
            )
            .await
        {
            Ok(result) => result,
            Err(error) => {
                tracing::debug!(%error,"Shared Codex history unavailable");
                break;
            }
        };
        if let Some(threads) = result.get("data").and_then(Value::as_array) {
            chats.extend(threads.iter().map(codex_chat));
        }
        cursor = result
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(str::to_string);
        if cursor.is_none() || chats.len() >= 500 {
            break;
        }
    }
    let task_thread_ids = sqlx::query_scalar::<_, String>(
        "SELECT provider_thread_id FROM tasks WHERE provider_thread_id IS NOT NULL",
    )
    .fetch_all(&state.db.pool)
    .await?
    .into_iter()
    .collect::<HashSet<_>>();
    let deleted_thread_ids = providers::documents(&state.db, "deleted-chats")
        .await?
        .into_iter()
        .filter_map(|entry| entry["id"].as_str().map(str::to_owned))
        .collect::<HashSet<_>>();
    chats.retain(|chat| {
        !task_thread_ids.contains(&chat.id) && !deleted_thread_ids.contains(&chat.id)
    });
    for metadata in providers::documents(&state.db, "provider-chats").await? {
        if metadata["archived"] == true
            || (metadata["taskId"].is_string() && !metadata["taskCommentId"].is_string())
        {
            continue;
        }
        if query.cwd.as_deref().is_some_and(|cwd| {
            !cwd.is_empty()
                && metadata["workingDirectory"].as_str() != Some(cwd)
                && metadata["projectWorkingDirectory"].as_str() != Some(cwd)
        }) {
            continue;
        }
        let Some(id) = metadata["id"].as_str() else {
            continue;
        };
        if let Some(chat) = chats.iter_mut().find(|chat| chat.id == id) {
            chat.project_id = metadata["projectId"].as_str().map(str::to_owned);
            if metadata["taskCommentId"].is_string() {
                chat.task_id = metadata["taskId"].as_str().map(str::to_owned);
            }
            continue;
        }
        if let Ok(client) = providers::client_for_thread(&state, id).await {
            if let Ok(result) = client
                .request("thread/read", json!({"threadId":id,"includeTurns":false}))
                .await
            {
                let mut chat = codex_chat(&result["thread"]);
                chat.project_id = metadata["projectId"].as_str().map(str::to_owned);
                if metadata["taskCommentId"].is_string() {
                    chat.task_id = metadata["taskId"].as_str().map(str::to_owned);
                }
                chats.push(chat);
            }
        }
    }
    chats.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    chats.truncate(500);
    refresh_codex_chat_activity(&state, &mut chats).await?;
    Ok(Json(chats))
}

async fn create_codex_chat(
    State(state): State<AppState>,
    Json(input): Json<CodexChatCreate>,
) -> AppResult<(StatusCode, Json<CodexChat>)> {
    let cwd = input.cwd.trim();
    if cwd.is_empty() || !Path::new(cwd).is_dir() {
        return Err(AppError::BadRequest(
            "chat working directory does not exist".into(),
        ));
    }
    let (account_id, client) = providers::new_work_client(&state, true).await?;
    let options = if input.model.is_some() {
        load_codex_options(&client).await?
    } else {
        providers::model_options(&state, &client).await?
    };
    let requested_model = input.model.as_deref().unwrap_or(&options.default_model);
    let selected_model = options
        .models
        .iter()
        .find(|model| model.model == requested_model || model.id == requested_model)
        .ok_or_else(|| AppError::BadRequest("selected Codex model is unavailable".into()))?;
    let result = client
        .request(
            "thread/start",
            json!({
                "model": selected_model.model,
                "cwd": cwd,
                "approvalPolicy": "never",
                "sandbox": "read-only",
                "serviceName": "boosted"
            }),
        )
        .await?;
    let thread = result
        .get("thread")
        .ok_or_else(|| AppError::Internal("Codex returned no thread".into()))?;
    let chat = codex_chat(thread);
    if input.model.is_none() {
        let provider_id = match account_id.as_deref() {
            Some(id) => providers::document(&state.db, "accounts", id).await?["providerId"]
                .as_str()
                .unwrap_or("codex")
                .to_string(),
            None => "codex".to_string(),
        };
        let defaults = providers::provider_model_defaults(&state.db, &provider_id).await?;
        providers::save_document(&state.db, "chat-runtime", &json!({"id":chat.id,"model":selected_model.model,"reasoningEffort":defaults["reasoningEffort"].as_str().unwrap_or(&selected_model.default_reasoning_effort)})).await?;
    }
    if let Some(account_id) = account_id {
        providers::save_document(
            &state.db,
            "provider-chats",
            &json!({
                "id":chat.id,"title":chat.title,"workingDirectory":cwd,"accountId":account_id,
                "autoRotateAccount":true,"createdAt":Utc::now().to_rfc3339()
            }),
        )
        .await?;
        state.emit("provider-chats.updated", json!({"chatId":chat.id}));
    }
    state
        .started_codex_threads
        .write()
        .await
        .insert(chat.id.clone(), result);
    Ok((StatusCode::CREATED, Json(chat)))
}

fn codex_messages(thread: &Value) -> Vec<CodexChatMessage> {
    let mut messages = Vec::new();
    let Some(turns) = thread.get("turns").and_then(Value::as_array) else {
        return messages;
    };
    for turn in turns {
        let created_at = turn
            .get("startedAt")
            .and_then(Value::as_i64)
            .map(|time| codex_time(Some(time)));
        let turn_id = turn.get("id").and_then(Value::as_str).unwrap_or("turn");
        for (index, item) in turn
            .get("items")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .enumerate()
        {
            if let Some(message) =
                codex_item_message(item, created_at.clone(), &format!("{turn_id}-item-{index}"))
            {
                messages.push(message);
            }
        }
    }
    messages
}

fn is_codex_thread_writer_conflict(error: &AppError) -> bool {
    let message = match error {
        AppError::Internal(message) | AppError::Conflict(message) => message,
        _ => return false,
    };
    message.contains("already has an active writer")
        || message.contains("already has a live local writer")
}

async fn open_codex_thread_for_message<F, Fut>(
    started: Option<Value>,
    resume: F,
) -> AppResult<Value>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = AppResult<Value>>,
{
    match started {
        Some(started) => Ok(started),
        None => resume().await,
    }
}

async fn read_codex_chat(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> AppResult<Json<CodexChatThread>> {
    let client = providers::client_for_thread(&state, &id).await?;
    let result = client
        .request("thread/read", json!({"threadId":id,"includeTurns":false}))
        .await?;
    let thread = result
        .get("thread")
        .ok_or_else(|| AppError::Internal("Codex returned no thread".into()))?;
    let runtime_defaults = providers::runtime_defaults(&state, &id).await?;
    let mut chat = codex_chat(thread);
    if let Ok(metadata) = providers::document(&state.db, "provider-chats", &id).await {
        chat.project_id = metadata["projectId"].as_str().map(str::to_owned);
        if metadata["taskCommentId"].is_string() {
            chat.task_id = metadata["taskId"].as_str().map(str::to_owned);
        }
    }
    refresh_codex_chat_activity(&state, std::slice::from_mut(&mut chat)).await?;
    let (messages, older_cursor) = coding_page(&state, &id, None).await?;
    Ok(Json(CodexChatThread {
        runtime_defaults,
        chat,
        messages,
        older_cursor,
    }))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CodingPage {
    messages: Vec<CodexChatMessage>,
    older_cursor: Option<String>,
}
async fn coding_history(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<history::HistoryQuery>,
) -> AppResult<Json<CodingPage>> {
    let (messages, older_cursor) = coding_page(&state, &id, query.before).await?;
    Ok(Json(CodingPage {
        messages,
        older_cursor,
    }))
}
async fn coding_page(
    state: &AppState,
    id: &str,
    cursor: Option<String>,
) -> AppResult<(Vec<CodexChatMessage>, Option<String>)> {
    let client = providers::client_for_thread(state, id).await?;
    let freshness = state.sequence.load(Ordering::Relaxed);
    let page = history::coding_item_page(&client, id, cursor).await?;
    let entries = page["data"].as_array().ok_or_else(|| {
        AppError::Internal("Provider returned no history page; update your coding CLI".into())
    })?;
    let mut messages = Vec::new();
    for entry in entries.iter().rev() {
        let item = &entry["item"];
        let created_at = entry["startedAtMs"]
            .as_i64()
            .and_then(chrono::DateTime::from_timestamp_millis)
            .map(|t| t.to_rfc3339());
        if let Some(message) = coding_ui_message(state, id, item, created_at, "", freshness).await?
        {
            messages.push(message);
        }
    }
    Ok((messages, page["nextCursor"].as_str().map(str::to_owned)))
}
async fn coding_ui_message(
    state: &AppState,
    thread: &str,
    item: &Value,
    created_at: Option<String>,
    client_id: &str,
    freshness: u64,
) -> AppResult<Option<CodexChatMessage>> {
    let public_reasoning;
    let item = if item["type"] == "reasoning" {
        public_reasoning = history::pick(item, &["id", "type", "summary"]);
        &public_reasoning
    } else {
        item
    };
    let Some(mut message) = codex_live_item_message(item, client_id) else {
        return Ok(None);
    };
    message.created_at = created_at;
    // Detail is cached server-side, never included in a summary response. The
    // source provider transcript remains authoritative for execution/context.
    let cache_id = serde_json::to_string(&(thread, &message.id))?;
    let record = json!({"id":cache_id,"threadId":thread,"item":item,"freshness":freshness});
    let written = sqlx::query("INSERT INTO feature_documents(namespace,id,content_json) VALUES('chat-ui-items',?,?) ON CONFLICT(namespace,id) DO UPDATE SET content_json=excluded.content_json WHERE COALESCE(json_extract(feature_documents.content_json,'$.freshness'),0) <= json_extract(excluded.content_json,'$.freshness')")
        .bind(&cache_id).bind(record.to_string()).execute(&state.db.pool).await?.rows_affected();
    // A provider page captured before a live update must not overwrite its detail.
    let newer = if written == 0 {
        Some(providers::document(&state.db, "chat-ui-items", &cache_id).await?)
    } else {
        None
    };
    let item = newer.as_ref().map(|r| &r["item"]).unwrap_or(item);
    if newer.is_some() {
        if let Some(latest) = codex_live_item_message(item, client_id) {
            let created_at = message.created_at.take();
            message = latest;
            message.created_at = created_at;
        }
    }
    let mut message = history::coding_summary(message, item);
    for (index, attachment) in message.attachments.iter_mut().enumerate() {
        if attachment.path.is_none() && attachment.url.is_none() {
            attachment.url = Some(format!(
                "boosted-attachment:/codex/chats/{}/items/{}/attachments/{index}",
                history::encode(thread),
                history::encode(&message.id)
            ));
        }
    }
    Ok(Some(message))
}
async fn coding_detail(
    State(state): State<AppState>,
    AxumPath((thread, item)): AxumPath<(String, String)>,
) -> AppResult<Json<CodexChatMessage>> {
    let record = providers::document(
        &state.db,
        "chat-ui-items",
        &serde_json::to_string(&(&thread, &item))?,
    )
    .await?;
    let mut message = codex_item_message(&record["item"], None, &item).ok_or_else(|| {
        AppError::NotFound("Tool detail unavailable; refresh the conversation and retry".into())
    })?;
    // Binary attachments are always served separately.
    for (index, attachment) in message.attachments.iter_mut().enumerate() {
        if attachment
            .url
            .as_deref()
            .is_some_and(|url| url.starts_with("data:"))
        {
            attachment.url = Some(format!(
                "boosted-attachment:/codex/chats/{}/items/{}/attachments/{index}",
                history::encode(&thread),
                history::encode(&item)
            ));
        }
    }
    Ok(Json(message))
}
async fn coding_attachment(
    State(state): State<AppState>,
    AxumPath((thread, item, index)): AxumPath<(String, String, usize)>,
) -> AppResult<Json<Value>> {
    let record = providers::document(
        &state.db,
        "chat-ui-items",
        &serde_json::to_string(&(&thread, &item))?,
    )
    .await?;
    let message = codex_item_message(&record["item"], None, &item)
        .ok_or_else(|| AppError::NotFound("Attachment unavailable".into()))?;
    let attachment = message
        .attachments
        .get(index)
        .ok_or_else(|| AppError::NotFound("Attachment unavailable".into()))?;
    Ok(Json(json!({"dataUrl":attachment.url})))
}

async fn download_codex_file(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FileQuery>,
) -> AppResult<Response> {
    let client = providers::client_for_thread(&state, &id).await?;
    let result = client
        .request(
            "thread/read",
            json!({ "threadId": id, "includeTurns": false }),
        )
        .await?;
    let cwd = result
        .pointer("/thread/cwd")
        .and_then(Value::as_str)
        .filter(|cwd| !cwd.is_empty())
        .ok_or_else(|| AppError::NotFound("chat working directory not found".into()))?;
    if let Ok(path) = workspace_file_path(Path::new(cwd), &query.path) {
        return file_response(&path).await;
    }
    // Uploaded image IDs already have their own authenticated download route.
    // Avoid fetching the entire transcript again for each uploaded thumbnail.
    let requested = Path::new(&query.path);
    if requested.parent() == Some(state.uploads_dir.as_path()) {
        if let Some(id) = requested.file_name().and_then(|id| id.to_str()) {
            let path = codex_attachment_path(&state.uploads_dir, id)?;
            return file_response(&path).await;
        }
    }
    let result = client
        .request(
            "thread/read",
            json!({ "threadId": id, "includeTurns": true }),
        )
        .await?;
    let path = codex_file_path(Path::new(cwd), &result["thread"], &query.path)?;
    file_response(&path).await
}

// Outside-workspace media is readable only when the thread actually references it.
fn codex_file_path(root: &Path, thread: &Value, reference: &str) -> AppResult<PathBuf> {
    match workspace_file_path(root, reference) {
        Ok(path) => Ok(path),
        Err(error) => {
            let referenced = codex_messages(thread).iter().any(|message| {
                message
                    .attachments
                    .iter()
                    .any(|attachment| attachment.path.as_deref() == Some(reference))
            });
            if !referenced {
                return Err(error);
            }
            let requested = Path::new(reference);
            let path = if requested.is_absolute() {
                requested.to_path_buf()
            } else {
                root.join(requested)
            }
            .canonicalize()?;
            if !path.is_file() {
                return Err(AppError::BadRequest("path is not a file".into()));
            }
            Ok(path)
        }
    }
}

async fn send_codex_message(
    State(state): State<AppState>,
    AxumPath(requested_thread_id): AxumPath<String>,
    Json(input): Json<CodexMessageCreate>,
) -> AppResult<(StatusCode, Json<CodexTurnStart>)> {
    let chat_lock = state.providers.chat_lock(&requested_thread_id).await;
    let _chat_guard = chat_lock.lock().await;
    send_codex_message_locked(&state, requested_thread_id, input).await
}

// The caller holds ProviderManager::chat_lock for this thread.
async fn send_codex_message_locked(
    state: &AppState,
    requested_thread_id: String,
    input: CodexMessageCreate,
) -> AppResult<(StatusCode, Json<CodexTurnStart>)> {
    let message = input.message.trim().to_string();
    if message.is_empty() && input.attachment_ids.is_empty() {
        return Err(AppError::BadRequest(
            "message or image attachment is required".into(),
        ));
    }
    if input.attachment_ids.len() > 4 {
        return Err(AppError::BadRequest(
            "a message can include at most 4 images".into(),
        ));
    }
    let runtime_defaults = providers::runtime_defaults(state, &requested_thread_id).await?;
    let collaboration_mode = input
        .collaboration_mode
        .as_deref()
        .or_else(|| {
            runtime_defaults
                .as_ref()?
                .get("collaborationMode")?
                .as_str()
        })
        .unwrap_or("default");
    if !matches!(collaboration_mode, "default" | "plan") {
        return Err(AppError::BadRequest("Invalid collaboration mode".into()));
    }
    let active_turn_id = state
        .active_codex_turns
        .read()
        .await
        .get(&requested_thread_id)
        .cloned();
    if let Some(turn_id) = active_turn_id {
        if input.attachment_ids.is_empty() && codex_transcript::is_question_reply(&message) {
            providers::client_for_thread(&state, &requested_thread_id).await?
                .request("turn/steer", json!({"threadId":requested_thread_id,"expectedTurnId":turn_id,"clientUserMessageId":input.client_message_id,"input":[{"type":"text","text":message}]})).await?;
            return Ok((
                StatusCode::ACCEPTED,
                Json(CodexTurnStart {
                    turn_id,
                    thread_id: requested_thread_id,
                    forked_from_thread_id: None,
                }),
            ));
        }
        return Err(AppError::Conflict(
            "This Codex chat already has a running turn".into(),
        ));
    }

    agents::prepare_chat_account_locked(state, &requested_thread_id).await?;
    let client = providers::client_for_thread(&state, &requested_thread_id).await?;
    let mut notifications = client.subscribe();
    let started = state
        .started_codex_threads
        .read()
        .await
        .get(&requested_thread_id)
        .cloned();
    let resume_thread_id = requested_thread_id.clone();
    let (thread_id, resumed, forked_from_thread_id) =
        match open_codex_thread_for_message(started, || {
            client.request("thread/resume", json!({ "threadId": resume_thread_id }))
        })
        .await
        {
            Ok(resumed) => (requested_thread_id.clone(), resumed, None),
            Err(error) if is_codex_thread_writer_conflict(&error) => {
                let forked = client
                    .request(
                        "thread/fork",
                        json!({
                            "threadId": requested_thread_id,
                            "threadSource": "boosted",
                            "excludeTurns": true
                        }),
                    )
                    .await?;
                let forked_thread_id = forked
                    .pointer("/thread/id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| AppError::Internal("Codex returned no forked thread id".into()))?
                    .to_string();
                (forked_thread_id, forked, Some(requested_thread_id.clone()))
            }
            Err(error) => return Err(error),
        };
    if let Some(original) = &forked_from_thread_id {
        if let Ok(mut metadata) = providers::document(&state.db, "provider-chats", original).await {
            metadata["id"] = json!(thread_id);
            providers::save_document(&state.db, "provider-chats", &metadata).await?;
        }
    }
    let codex_options = load_codex_options(&client).await?;
    let requested_model = input
        .model
        .as_deref()
        .or_else(|| runtime_defaults.as_ref()?.get("model")?.as_str())
        .or_else(|| resumed.get("model").and_then(Value::as_str))
        .or_else(|| resumed.pointer("/thread/model").and_then(Value::as_str))
        .unwrap_or(&codex_options.default_model);
    let selected_model = codex_options
        .models
        .iter()
        .find(|model| model.model == requested_model || model.id == requested_model)
        .ok_or_else(|| AppError::BadRequest("selected Codex model is unavailable".into()))?;
    let reasoning_effort = input
        .reasoning_effort
        .as_deref()
        .or_else(|| {
            let defaults = runtime_defaults.as_ref()?;
            (defaults["model"].as_str() == Some(selected_model.model.as_str()))
                .then(|| defaults["reasoningEffort"].as_str())
                .flatten()
        })
        .unwrap_or(&selected_model.default_reasoning_effort);
    if !selected_model.supported_reasoning_efforts.is_empty()
        && !selected_model
            .supported_reasoning_efforts
            .iter()
            .any(|effort| effort.id == reasoning_effort)
    {
        return Err(AppError::BadRequest(
            "selected reasoning effort is not supported by this model".into(),
        ));
    }
    if !input.attachment_ids.is_empty()
        && !selected_model
            .input_modalities
            .iter()
            .any(|modality| modality == "image")
    {
        return Err(AppError::BadRequest(
            "selected Codex model does not support image input".into(),
        ));
    }
    let access_mode = input
        .access_mode
        .as_deref()
        .unwrap_or(&codex_options.default_access_mode);
    if !codex_options
        .access_modes
        .iter()
        .any(|mode| mode.id == access_mode)
    {
        return Err(AppError::BadRequest(
            "selected Codex access mode is invalid".into(),
        ));
    }
    let cwd = resumed
        .pointer("/thread/cwd")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let sandbox_policy = match access_mode {
        "readOnly" => json!({"type":"readOnly","networkAccess":false}),
        "workspaceWrite" => {
            if cwd.is_empty() {
                return Err(AppError::BadRequest(
                    "workspace access requires a thread working directory".into(),
                ));
            }
            json!({"type":"workspaceWrite","writableRoots":[cwd],"networkAccess":true,"excludeTmpdirEnvVar":false,"excludeSlashTmp":false})
        }
        _ => json!({"type":"dangerFullAccess"}),
    };
    let mut turn_input = Vec::with_capacity(1 + input.attachment_ids.len());
    if !message.is_empty() {
        turn_input.push(json!({ "type": "text", "text": message }));
    }
    for attachment_id in &input.attachment_ids {
        let path = codex_attachment_path(&state.uploads_dir, attachment_id)?;
        turn_input.push(json!({ "type": "localImage", "path": path.to_string_lossy() }));
    }
    let client_message_id = input
        .client_message_id
        .filter(|id| !id.trim().is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let forward_client_message_id = client_message_id.clone();
    let approval_policy = input.approval_policy.as_deref().unwrap_or("never");
    if !matches!(
        approval_policy,
        "never" | "on-request" | "untrusted" | "on-failure"
    ) {
        return Err(AppError::BadRequest("Invalid approval policy".into()));
    }
    let service_tier = input
        .service_tier
        .as_deref()
        .or(resumed.get("serviceTier").and_then(Value::as_str));
    let result = providers::start_turn(
        state,
        &client,
        &thread_id,
        json!({
            "threadId": thread_id,
            "clientUserMessageId": client_message_id,
            "input": turn_input,
            "approvalPolicy": approval_policy,
            "sandboxPolicy": sandbox_policy,
            "model": selected_model.model,
            "effort": reasoning_effort,
            "serviceTier": service_tier,
            "collaborationMode": {
                "mode": collaboration_mode,
                "settings": {
                    "model": selected_model.model,
                    "reasoning_effort": reasoning_effort,
                    "developer_instructions": null
                }
            }
        }),
    )
    .await?;
    let turn_id = result
        .pointer("/turn/id")
        .or_else(|| result.get("turnId"))
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Internal("Codex returned no turn id".into()))?
        .to_string();
    providers::save_document(
        &state.db,
        "chat-runtime",
        &json!({
            "id": thread_id, "model": selected_model.model, "reasoningEffort": reasoning_effort,
            "accessMode": access_mode, "serviceTier": service_tier, "approvalPolicy": approval_policy,
            "collaborationMode": collaboration_mode
        }),
    )
    .await?;
    providers::save_document(
        &state.db,
        "coding-requests",
        &json!({"id":turn_id,"chatId":thread_id,"content":message,"attachmentIds":input.attachment_ids}),
    )
    .await?;
    state
        .active_codex_turns
        .write()
        .await
        .insert(thread_id.clone(), turn_id.clone());
    state
        .started_codex_threads
        .write()
        .await
        .remove(&requested_thread_id);
    if let Ok(mut metadata) = providers::document(&state.db, "provider-chats", &thread_id).await {
        metadata["dispatchPaused"] = json!(false);
        providers::save_document(&state.db, "provider-chats", &metadata).await?;
    }
    if let Err(error) = task_comments::chat_started(state, &thread_id, &turn_id).await {
        tracing::warn!(%error, "Unable to update task activity");
    }
    state.emit(
        "codex.event",
        json!({ "threadId": thread_id, "turnId": turn_id, "method": "turn/started" }),
    );

    let forward_state = state.clone();
    let forward_thread_id = thread_id.clone();
    let forward_turn_id = turn_id.clone();
    tokio::spawn(async move {
        let mut initial_user_item_id: Option<String> = None;
        let mut live_items: HashMap<String, Value> = HashMap::new();
        loop {
            let event = match notifications.recv().await {
                Ok(event) => event,
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => break,
            };
            let params = event.get("params").unwrap_or(&Value::Null);
            let event_thread_id = params.get("threadId").and_then(Value::as_str);
            let event_turn_id = params
                .get("turnId")
                .and_then(Value::as_str)
                .or_else(|| params.pointer("/turn/id").and_then(Value::as_str));
            if event_thread_id != Some(forward_thread_id.as_str()) {
                continue;
            }
            if event_turn_id.is_some() && event_turn_id != Some(forward_turn_id.as_str()) {
                continue;
            }
            let Some(method) = event.get("method").and_then(Value::as_str) else {
                continue;
            };
            if let Err(error) = task_comments::chat_event(
                &forward_state,
                &forward_thread_id,
                &forward_turn_id,
                method,
                params,
            )
            .await
            {
                tracing::warn!(%error, "Unable to update task activity");
            }
            if let Err(error) = groups::record_child_event(
                &forward_state,
                &forward_thread_id,
                &forward_turn_id,
                method,
                params,
            )
            .await
            {
                tracing::warn!(%error,"Unable to save group coding activity");
            }
            if matches!(
                method,
                "item/commandExecution/requestApproval"
                    | "item/fileChange/requestApproval"
                    | "item/tool/requestUserInput"
            ) {
                let approval = json!({"id":Uuid::new_v4().to_string(),"threadId":forward_thread_id,"turnId":forward_turn_id,"requestId":event["id"],"method":method,"params":params});
                if let Err(error) =
                    providers::save_document(&forward_state.db, "approvals", &approval).await
                {
                    tracing::warn!(%error,"Unable to save coding approval");
                }
                forward_state.emit("codex.approval", approval);
                continue;
            }
            if method == "serverRequest/resolved" {
                if let Ok(requests) = providers::documents(&forward_state.db, "approvals").await {
                    for request in requests.into_iter().filter(|request| {
                        request["threadId"] == forward_thread_id
                            && request["requestId"] == params["requestId"]
                    }) {
                        let _ = sqlx::query(
                            "DELETE FROM feature_documents WHERE namespace='approvals' AND id=?",
                        )
                        .bind(request["id"].as_str().unwrap_or_default())
                        .execute(&forward_state.db.pool)
                        .await;
                    }
                }
                forward_state.emit("codex.approval", json!({"threadId":forward_thread_id}));
                continue;
            }
            let data = match method {
                "item/started" | "item/completed" => {
                    let item = params.get("item");
                    if let Some(item) = item {
                        if let Some(id) = item["id"].as_str() {
                            live_items.insert(id.to_string(), item.clone());
                        }
                    }
                    if let Some(item) = item.filter(|item| item["type"] == "userMessage") {
                        if initial_user_item_id.is_none() {
                            initial_user_item_id = item["id"].as_str().map(str::to_string);
                        }
                    }
                    let is_initial_user = item.is_some_and(|item| {
                        item["type"] == "userMessage"
                            && item["id"].as_str() == initial_user_item_id.as_deref()
                    });
                    let client_message_id = if is_initial_user {
                        forward_client_message_id.as_str()
                    } else {
                        ""
                    };
                    let normalized = if let Some(item) = params.get("item") {
                        coding_ui_message(
                            &forward_state,
                            &forward_thread_id,
                            item,
                            None,
                            client_message_id,
                            forward_state.sequence.load(Ordering::Relaxed) + 1,
                        )
                        .await
                        .ok()
                        .flatten()
                    } else {
                        None
                    };
                    let client_id = normalized
                        .as_ref()
                        .filter(|message| message.role == "user")
                        .map(|message| message.id.clone());
                    json!({ "threadId": forward_thread_id, "turnId": forward_turn_id, "method": method, "clientMessageId": client_id, "message": normalized })
                }
                "item/commandExecution/outputDelta" => {
                    let id = params["itemId"].as_str().unwrap_or_default();
                    let normalized = if let Some(item) = live_items.get_mut(id) {
                        let output = item["aggregatedOutput"].as_str().unwrap_or_default();
                        item["aggregatedOutput"] = json!(format!(
                            "{output}{}",
                            params["delta"].as_str().unwrap_or_default()
                        ));
                        coding_ui_message(
                            &forward_state,
                            &forward_thread_id,
                            item,
                            None,
                            "",
                            forward_state.sequence.load(Ordering::Relaxed) + 1,
                        )
                        .await
                        .ok()
                        .flatten()
                    } else {
                        None
                    };
                    json!({"threadId":forward_thread_id,"turnId":forward_turn_id,"method":method,"message":normalized})
                }
                "item/agentMessage/delta"
                | "item/reasoning/summaryTextDelta"
                | "item/plan/delta" => json!({
                    "threadId": forward_thread_id,
                    "turnId": forward_turn_id,
                    "method": method,
                    "itemId": params.get("itemId").and_then(Value::as_str),
                    "delta": params.get("delta").and_then(Value::as_str).unwrap_or_default(),
                    "phase": params.get("phase").and_then(Value::as_str)
                }),
                "turn/completed" => json!({
                    "threadId": forward_thread_id,
                    "turnId": forward_turn_id,
                    "method": method,
                    "status": params.pointer("/turn/status"),
                    "error": params.pointer("/turn/error")
                }),
                "error" => {
                    json!({ "threadId": forward_thread_id, "turnId": forward_turn_id, "method": method, "error": params })
                }
                _ => continue,
            };
            // Completion listeners immediately refetch the chat list. Clear the
            // active turn first so those requests cannot report it as running.
            if method == "turn/completed" {
                let mut active = forward_state.active_codex_turns.write().await;
                if active.get(&forward_thread_id) == Some(&forward_turn_id) {
                    active.remove(&forward_thread_id);
                }
            }
            forward_state.emit("codex.event", data);
            if method == "turn/completed" {
                if let Err(error) = agents::record_outcome(
                    &forward_state,
                    &forward_thread_id,
                    &forward_turn_id,
                    params,
                )
                .await
                {
                    tracing::warn!(%error, "Unable to save coding run outcome");
                }
            }
            if method == "turn/completed" {
                break;
            }
        }
        if let Ok(approvals) = providers::documents(&forward_state.db, "approvals").await {
            for approval in approvals
                .into_iter()
                .filter(|a| a["threadId"] == forward_thread_id && a["turnId"] == forward_turn_id)
            {
                let _ = sqlx::query(
                    "DELETE FROM feature_documents WHERE namespace='approvals' AND id=?",
                )
                .bind(approval["id"].as_str().unwrap_or_default())
                .execute(&forward_state.db.pool)
                .await;
            }
        }
        let mut active = forward_state.active_codex_turns.write().await;
        if active.get(&forward_thread_id) == Some(&forward_turn_id) {
            active.remove(&forward_thread_id);
        }
        drop(active);
        forward_state.emit(
            "provider-chats.updated",
            json!({"threadId":forward_thread_id}),
        );
    });

    Ok((
        StatusCode::ACCEPTED,
        Json(CodexTurnStart {
            turn_id,
            thread_id,
            forked_from_thread_id,
        }),
    ))
}

async fn stop_codex_turn(
    State(state): State<AppState>,
    AxumPath(thread_id): AxumPath<String>,
) -> AppResult<StatusCode> {
    let chat_lock = state.providers.chat_lock(&thread_id).await;
    let _chat_guard = chat_lock.lock().await;
    let turn_id = state
        .active_codex_turns
        .read()
        .await
        .get(&thread_id)
        .cloned()
        .ok_or_else(|| AppError::Conflict("This Codex chat has no running turn".into()))?;
    providers::client_for_thread(&state, &thread_id)
        .await?
        .request(
            "turn/interrupt",
            json!({ "threadId": thread_id, "turnId": turn_id }),
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize, Default)]
struct FolderBrowseQuery {
    path: Option<String>,
}

fn folder_roots() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        (b'A'..=b'Z')
            .map(|letter| PathBuf::from(format!("{}:\\", letter as char)))
            .filter(|path| path.is_dir())
            .collect()
    }
    #[cfg(not(windows))]
    {
        vec![PathBuf::from("/")]
    }
}

async fn has_git_marker(path: &Path) -> bool {
    tokio::fs::metadata(path.join(".git")).await.is_ok()
}

async fn browse_folders(
    Query(query): Query<FolderBrowseQuery>,
) -> AppResult<Json<FolderBrowseResponse>> {
    let requested = query
        .path
        .filter(|path| !path.trim().is_empty())
        .map(PathBuf::from)
        .or_else(dirs_next::home_dir)
        .or_else(|| std::env::current_dir().ok())
        .ok_or_else(|| AppError::Internal("unable to determine a starting folder".into()))?;
    let current = tokio::fs::canonicalize(&requested)
        .await
        .map_err(|_| AppError::BadRequest("folder does not exist or cannot be opened".into()))?;
    let metadata = tokio::fs::metadata(&current).await?;
    if !metadata.is_dir() {
        return Err(AppError::BadRequest("path is not a folder".into()));
    }

    let mut reader = tokio::fs::read_dir(&current)
        .await
        .map_err(|_| AppError::BadRequest("folder cannot be read".into()))?;
    let mut folders = Vec::new();
    while let Some(entry) = reader.next_entry().await? {
        let path = entry.path();
        let is_directory = match entry.file_type().await {
            Ok(kind) if kind.is_dir() => true,
            Ok(kind) if kind.is_symlink() => tokio::fs::metadata(&path)
                .await
                .map(|meta| meta.is_dir())
                .unwrap_or(false),
            _ => false,
        };
        if !is_directory {
            continue;
        }
        folders.push(FolderBrowseEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: path.to_string_lossy().into_owned(),
            is_git_repository: has_git_marker(&path).await,
        });
    }
    folders.sort_by_cached_key(|entry| entry.name.to_lowercase());
    let roots = folder_roots()
        .into_iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect();
    let parent = current
        .parent()
        .map(|path| path.to_string_lossy().into_owned());
    Ok(Json(FolderBrowseResponse {
        path: current.to_string_lossy().into_owned(),
        parent,
        roots,
        entries: folders,
        is_git_repository: has_git_marker(&current).await,
    }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListedProject {
    #[serde(flatten)]
    project: Project,
    repository_available: bool,
}

async fn list_projects(State(state): State<AppState>) -> AppResult<Json<Vec<ListedProject>>> {
    let projects = state.db.projects().await?;
    Ok(Json(
        futures_util::future::join_all(projects.into_iter().map(|project| async move {
            let repository_available = has_git_marker(Path::new(&project.repo_path)).await;
            ListedProject {
                project,
                repository_available,
            }
        }))
        .await,
    ))
}

#[derive(Deserialize)]
struct ProjectIconUpdate {
    icon: Option<String>,
}

async fn update_project_icon(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<ProjectIconUpdate>,
) -> AppResult<Json<Project>> {
    let project = state
        .db
        .update_project_icon(&id, input.icon.as_deref())
        .await?;
    state.emit("project.updated", json!({"projectId":id}));
    Ok(Json(project))
}

async fn list_project_branches(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> AppResult<Json<Vec<String>>> {
    let project = state.db.project(&id).await?;
    Ok(Json(git::branches(Path::new(&project.repo_path)).await?))
}

async fn read_project_branch(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> AppResult<Json<Value>> {
    let project = state.db.project(&id).await?;
    Ok(Json(
        json!({"branch": git::current_branch(Path::new(&project.repo_path)).await?}),
    ))
}

#[derive(Deserialize)]
struct ProjectBranchSwitch {
    branch: String,
}

async fn switch_project_branch(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<ProjectBranchSwitch>,
) -> AppResult<Json<Value>> {
    let project = state.db.project(&id).await?;
    let repo = Path::new(&project.repo_path);
    git::switch_branch(repo, &input.branch).await?;
    Ok(Json(json!({"branch": git::current_branch(repo).await?})))
}

async fn create_project(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    Json(input): Json<ProjectCreate>,
) -> AppResult<(StatusCode, Json<Project>)> {
    if input.name.trim().is_empty() {
        return Err(AppError::BadRequest("project name is required".into()));
    }
    let root = git::repository_root(Path::new(&input.repo_path)).await?;
    let id = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO projects(id,name,repo_path,default_branch,created_by,created_at) VALUES(?,?,?,?,?,?)").bind(&id).bind(input.name.trim()).bind(root.to_string_lossy().to_string()).bind(git::current_branch(&root).await?).bind(&user.id).bind(Utc::now().to_rfc3339()).execute(&state.db.pool).await.map_err(|_| AppError::Conflict("repository is already registered".into()))?;
    state.emit("project.created", json!({"projectId":id}));
    Ok((StatusCode::CREATED, Json(state.db.project(&id).await?)))
}

async fn list_integrations(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> AppResult<Json<Vec<Integration>>> {
    state.db.project(&id).await?;
    Ok(Json(state.db.integrations(&id).await?))
}

async fn discover_integration_targets(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<IntegrationDiscoveryRequest>,
) -> AppResult<Json<integrations::IntegrationDiscoveryResult>> {
    state.db.project(&id).await?;
    let config = gitlab_connections::resolve(&state.db, &input.provider, &input.config).await?;
    Ok(Json(
        integrations::discover(&input.provider, &config).await?,
    ))
}

async fn validate_integration(state: &AppState, input: &IntegrationCreate) -> AppResult<()> {
    if !matches!(input.provider.as_str(), "gitlab" | "huly") {
        return Err(AppError::BadRequest(
            "provider must be GitLab or Huly".into(),
        ));
    }
    if input.name.trim().is_empty() {
        return Err(AppError::BadRequest("integration name is required".into()));
    }
    if let Some(minutes) = input.sync_interval_minutes {
        if !(5..=10_080).contains(&minutes) {
            return Err(AppError::BadRequest(
                "sync interval must be between 5 minutes and 7 days".into(),
            ));
        }
    }
    if input.provider == "gitlab"
        && input.config["connectionId"]
            .as_str()
            .is_none_or(|id| id.trim().is_empty())
    {
        return Err(AppError::BadRequest(
            "choose a GitLab connection from Settings → Integrations".into(),
        ));
    }
    let config = gitlab_connections::resolve(&state.db, &input.provider, &input.config).await?;
    integrations::validate_config(&input.provider, &config)?;
    Ok(())
}

async fn create_integration(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    AxumPath(project_id): AxumPath<String>,
    Json(input): Json<IntegrationCreate>,
) -> AppResult<(StatusCode, Json<Integration>)> {
    state.db.project(&project_id).await?;
    validate_integration(&state, &input).await?;
    let config = gitlab_connections::project_config(&input.provider, &input.config);
    let id = Uuid::new_v4().to_string();
    let now = Utc::now().to_rfc3339();
    sqlx::query("INSERT INTO integrations(id,project_id,provider,name,config_json,enabled,sync_interval_minutes,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .bind(&id).bind(&project_id).bind(&input.provider).bind(input.name.trim()).bind(config.to_string())
        .bind(input.enabled).bind(input.sync_interval_minutes).bind(&user.id).bind(&now).bind(&now).execute(&state.db.pool).await?;
    state.emit(
        "integration.created",
        json!({"projectId":project_id,"integrationId":id}),
    );
    Ok((StatusCode::CREATED, Json(state.db.integration(&id).await?)))
}

async fn update_integration(
    State(state): State<AppState>,
    AxumPath((project_id, id)): AxumPath<(String, String)>,
    Json(input): Json<IntegrationUpdate>,
) -> AppResult<Json<Integration>> {
    let current = state.db.integration(&id).await?;
    if current.project_id != project_id {
        return Err(AppError::NotFound("integration not found".into()));
    }
    let validate = IntegrationCreate {
        provider: current.provider,
        name: input.name.clone(),
        config: input.config.clone(),
        enabled: input.enabled,
        sync_interval_minutes: input.sync_interval_minutes,
    };
    validate_integration(&state, &validate).await?;
    let config = gitlab_connections::project_config(&validate.provider, &input.config);
    sqlx::query("UPDATE integrations SET name=?,config_json=?,enabled=?,sync_interval_minutes=?,updated_at=? WHERE id=?")
        .bind(input.name.trim()).bind(config.to_string()).bind(input.enabled).bind(input.sync_interval_minutes)
        .bind(Utc::now().to_rfc3339()).bind(&id).execute(&state.db.pool).await?;
    Ok(Json(state.db.integration(&id).await?))
}

async fn delete_integration(
    State(state): State<AppState>,
    AxumPath((project_id, id)): AxumPath<(String, String)>,
) -> AppResult<StatusCode> {
    let integration = state.db.integration(&id).await?;
    if integration.project_id != project_id {
        return Err(AppError::NotFound("integration not found".into()));
    }
    sqlx::query("DELETE FROM integrations WHERE id=?")
        .bind(&id)
        .execute(&state.db.pool)
        .await?;
    state.emit(
        "integration.deleted",
        json!({"projectId":project_id,"integrationId":id}),
    );
    Ok(StatusCode::NO_CONTENT)
}

async fn sync_integration(
    State(state): State<AppState>,
    AxumPath((project_id, id)): AxumPath<(String, String)>,
) -> AppResult<Json<IntegrationSyncResult>> {
    let integration = state.db.integration(&id).await?;
    if integration.project_id != project_id {
        return Err(AppError::NotFound("integration not found".into()));
    }
    Ok(Json(run_integration_sync(&state, &id).await?))
}

async fn run_integration_sync(state: &AppState, id: &str) -> AppResult<IntegrationSyncResult> {
    let mut integration = state.db.integration(id).await?;
    sqlx::query("UPDATE integrations SET last_sync_status='running',last_sync_error=NULL,updated_at=? WHERE id=?")
        .bind(Utc::now().to_rfc3339()).bind(id).execute(&state.db.pool).await?;
    let issues = match async {
        integration.config =
            gitlab_connections::resolve(&state.db, &integration.provider, &integration.config)
                .await?;
        integrations::fetch_issues(&integration).await
    }
    .await
    {
        Ok(issues) => issues,
        Err(error) => {
            let message = error.to_string();
            sqlx::query("UPDATE integrations SET last_synced_at=?,last_sync_status='failed',last_sync_error=?,updated_at=? WHERE id=?")
                .bind(Utc::now().to_rfc3339()).bind(&message).bind(Utc::now().to_rfc3339()).bind(id).execute(&state.db.pool).await?;
            state.emit(
                "integration.synced",
                json!({"projectId":integration.project_id,"integrationId":id,"imported":0,"skipped":0,"failed":1,"status":"failed","error":message}),
            );
            return Err(error);
        }
    };
    let created_by: String = sqlx::query_scalar("SELECT created_by FROM integrations WHERE id=?")
        .bind(id)
        .fetch_one(&state.db.pool)
        .await?;
    let mut imported = 0;
    let mut updated = 0;
    let mut skipped = 0;
    let mut failed = 0;
    for issue in issues {
        let existing_task: Option<String> = sqlx::query_scalar(
            "SELECT task_id FROM task_sources WHERE integration_id=? AND external_id=?",
        )
        .bind(id)
        .bind(&issue.external_id)
        .fetch_optional(&state.db.pool)
        .await?;
        if let Some(task_id) = existing_task {
            match reconcile_imported_task_status(state, &task_id, &issue).await {
                Ok(true) => updated += 1,
                Ok(false) => skipped += 1,
                Err(error) => {
                    failed += 1;
                    tracing::warn!(integration_id=%id, task_id=%task_id, %error, "failed to update imported task");
                }
            }
            continue;
        }
        if issue.status == Some(integrations::ImportedIssueStatus::Closed) {
            skipped += 1;
            continue;
        }
        match create_imported_task(state, &integration, &created_by, &issue).await {
            Ok(_) => imported += 1,
            Err(error) => {
                failed += 1;
                tracing::warn!(integration_id=%id, %error, "failed to import task");
            }
        }
    }
    let status = if failed > 0 { "partial" } else { "success" };
    let message =
        format!("Imported {imported}, updated {updated}, skipped {skipped}, failed {failed}");
    let now = Utc::now().to_rfc3339();
    sqlx::query("UPDATE integrations SET last_synced_at=?,last_sync_status=?,last_sync_error=?,updated_at=? WHERE id=?")
        .bind(&now).bind(status).bind(if failed > 0 { Some(message.as_str()) } else { None }).bind(&now).bind(id).execute(&state.db.pool).await?;
    state.emit(
        "integration.synced",
        json!({"projectId":integration.project_id,"integrationId":id,"imported":imported,"updated":updated,"skipped":skipped,"failed":failed,"status":status}),
    );
    Ok(IntegrationSyncResult {
        imported,
        updated,
        skipped,
        failed,
        message,
    })
}

async fn reconcile_imported_task_status(
    state: &AppState,
    task_id: &str,
    issue: &integrations::ImportedIssue,
) -> AppResult<bool> {
    let Some(source_status) = issue.status else {
        return Ok(false);
    };
    let task = state.db.task(task_id).await?;
    let next_status = match source_status {
        integrations::ImportedIssueStatus::Closed
            if !matches!(
                task.status.as_str(),
                "done" | "planning" | "running" | "needs_input"
            ) =>
        {
            Some("done")
        }
        integrations::ImportedIssueStatus::Open if task.status == "done" => Some("queued"),
        _ => None,
    };
    let Some(next_status) = next_status else {
        return Ok(false);
    };
    state.set_task_state(task_id, next_status, None).await?;
    Ok(true)
}

async fn create_imported_task(
    state: &AppState,
    integration: &Integration,
    created_by: &str,
    issue: &integrations::ImportedIssue,
) -> AppResult<String> {
    let project = state.db.project(&integration.project_id).await?;
    let id = Uuid::new_v4().to_string();
    let branch = format!("boosted/{}-{}", slugify(&issue.title), &id[..8]);
    let worktree = state.worktrees_dir.join(&project.id).join(&id);
    git::create_worktree(
        Path::new(&project.repo_path),
        &worktree,
        &branch,
        &project.default_branch,
    )
    .await?;
    let now = Utc::now().to_rfc3339();
    sqlx::query("INSERT INTO tasks(id,project_id,title,description,status,branch_name,worktree_path,created_by,created_at,updated_at) VALUES(?,?,?,?,'queued',?,?,?,?,?)")
        .bind(&id).bind(&project.id).bind(issue.title.trim()).bind(issue.description.trim()).bind(&branch)
        .bind(worktree.to_string_lossy().to_string()).bind(created_by).bind(&now).bind(&now).execute(&state.db.pool).await?;
    sqlx::query(
        "INSERT INTO task_options(task_id,base_branch,access_mode) VALUES(?,?,'fullAccess')",
    )
    .bind(&id)
    .bind(&project.default_branch)
    .execute(&state.db.pool)
    .await?;
    sqlx::query("INSERT INTO task_sources(task_id,integration_id,provider,external_id,external_url) VALUES(?,?,?,?,?)")
        .bind(&id).bind(&integration.id).bind(&integration.provider).bind(&issue.external_id).bind(issue.external_url.as_deref()).execute(&state.db.pool).await?;
    state
        .event(
            &id,
            "system",
            Some(created_by),
            json!({"message":format!("Imported from {}", integration.name)}),
        )
        .await?;
    state.emit("task.created", json!({"taskId":id,"projectId":project.id}));
    Ok(id)
}

async fn integration_scheduler(state: AppState) {
    let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
    loop {
        interval.tick().await;
        let ids = sqlx::query_scalar::<_, String>("SELECT id FROM integrations WHERE enabled=1 AND sync_interval_minutes IS NOT NULL AND (last_synced_at IS NULL OR datetime(last_synced_at) <= datetime('now', '-' || sync_interval_minutes || ' minutes'))")
            .fetch_all(&state.db.pool).await.unwrap_or_default();
        for id in ids {
            if let Err(error) = run_integration_sync(&state, &id).await {
                tracing::warn!(integration_id=%id, %error, "scheduled integration sync failed");
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceCodexUpdate {
    instructions: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceMcpUpdate {
    name: String,
    config: Value,
}

async fn workspace_instructions(state: &AppState, project_id: &str) -> AppResult<Option<String>> {
    Ok(sqlx::query_scalar::<_, String>(
        "SELECT instructions FROM workspace_codex_settings WHERE project_id=?",
    )
    .bind(project_id)
    .fetch_optional(&state.db.pool)
    .await?
    .filter(|value| !value.trim().is_empty()))
}

async fn read_workspace_codex_settings(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> AppResult<Json<Value>> {
    let project = state.db.project(&id).await?;
    let instructions = workspace_instructions(&state, &id)
        .await?
        .unwrap_or_default();
    let info = state.codex.info().await;
    let Ok(client) = state.codex.client().await else {
        return Ok(Json(
            json!({"info":info,"instructions":instructions,"account":null,"rateLimits":null,"usage":null,"mcps":null,"config":null}),
        ));
    };
    let (account, rate_limits, usage, mcps, config) = tokio::join!(
        client.request("account/read", json!({"refreshToken":false})),
        client.request("account/rateLimits/read", Value::Null),
        client.request("account/usage/read", Value::Null),
        client.request(
            "mcpServerStatus/list",
            json!({"detail":"toolsAndAuthOnly","limit":100})
        ),
        client.request(
            "config/read",
            json!({"cwd":project.repo_path,"includeLayers":true})
        ),
    );
    Ok(Json(
        json!({"info":info,"instructions":instructions,"account":account.ok(),"rateLimits":rate_limits.ok(),"usage":usage.ok(),"mcps":mcps.ok(),"config":config.ok()}),
    ))
}

async fn update_workspace_codex_settings(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<WorkspaceCodexUpdate>,
) -> AppResult<Json<Value>> {
    state.db.project(&id).await?;
    sqlx::query("INSERT INTO workspace_codex_settings(project_id,instructions,updated_at) VALUES(?,?,?) ON CONFLICT(project_id) DO UPDATE SET instructions=excluded.instructions,updated_at=excluded.updated_at")
        .bind(&id).bind(input.instructions.trim()).bind(Utc::now().to_rfc3339()).execute(&state.db.pool).await?;
    Ok(Json(json!({"instructions":input.instructions.trim()})))
}

async fn upsert_workspace_mcp(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<WorkspaceMcpUpdate>,
) -> AppResult<Json<Value>> {
    let project = state.db.project(&id).await?;
    if input.name.is_empty()
        || !input
            .name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
    {
        return Err(AppError::BadRequest(
            "MCP name can only contain letters, numbers, dashes, and underscores".into(),
        ));
    }
    let config_dir = Path::new(&project.repo_path).join(".codex");
    tokio::fs::create_dir_all(&config_dir).await?;
    let config_path = config_dir.join("config.toml").to_string_lossy().to_string();
    let client = state.codex.client().await?;
    let result = client.request("config/value/write", json!({"keyPath":format!("mcp_servers.{}",input.name),"value":input.config,"mergeStrategy":"replace","filePath":config_path})).await?;
    client
        .request("config/mcpServer/reload", Value::Null)
        .await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskListQuery {
    project_id: String,
}
async fn list_tasks(
    State(state): State<AppState>,
    Query(query): Query<TaskListQuery>,
) -> AppResult<Json<Vec<Task>>> {
    state.db.project(&query.project_id).await?;
    Ok(Json(state.db.tasks(&query.project_id).await?))
}
async fn get_task(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> AppResult<Json<Task>> {
    refresh_diff_stats(&state, &id).await.ok();
    Ok(Json(state.db.task(&id).await?))
}

async fn create_task(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    Json(input): Json<TaskCreate>,
) -> AppResult<(StatusCode, Json<Task>)> {
    if input.title.trim().is_empty() || input.description.trim().is_empty() {
        return Err(AppError::BadRequest(
            "task title and description are required".into(),
        ));
    }
    if input.attachment_ids.len() > 10 {
        return Err(AppError::BadRequest(
            "a task can have at most 10 attachments".into(),
        ));
    }
    for attachment_id in &input.attachment_ids {
        let exists: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM pending_task_attachments WHERE id=? AND created_by=?",
        )
        .bind(attachment_id)
        .bind(&user.id)
        .fetch_one(&state.db.pool)
        .await?;
        if exists == 0 {
            return Err(AppError::BadRequest(
                "one or more attachments are unavailable".into(),
            ));
        }
    }
    let project = state.db.project(&input.project_id).await?;
    let branches = git::branches(Path::new(&project.repo_path)).await?;
    let base_branch = input
        .base_branch
        .as_deref()
        .unwrap_or(&project.default_branch);
    if !branches.iter().any(|branch| branch == base_branch) {
        return Err(AppError::BadRequest(
            "selected base branch does not exist".into(),
        ));
    }
    let access_mode = input.access_mode.as_deref().unwrap_or("fullAccess");
    if !matches!(access_mode, "fullAccess" | "workspaceWrite" | "readOnly") {
        return Err(AppError::BadRequest(
            "selected Codex access mode is invalid".into(),
        ));
    }
    let id = Uuid::new_v4().to_string();
    let short = &id[..8];
    let slug = slugify(&input.title);
    let branch = format!("boosted/{slug}-{short}");
    let worktree = state.worktrees_dir.join(&project.id).join(&id);
    git::create_worktree(
        Path::new(&project.repo_path),
        &worktree,
        &branch,
        base_branch,
    )
    .await?;
    let now = Utc::now().to_rfc3339();
    sqlx::query("INSERT INTO tasks(id,project_id,title,description,status,branch_name,worktree_path,created_by,created_at,updated_at) VALUES(?,?,?,?,'queued',?,?,?,?,?)").bind(&id).bind(&project.id).bind(input.title.trim()).bind(input.description.trim()).bind(&branch).bind(worktree.to_string_lossy().to_string()).bind(&user.id).bind(&now).bind(&now).execute(&state.db.pool).await?;
    sqlx::query("INSERT INTO task_options(task_id,base_branch,model,reasoning_effort,access_mode) VALUES(?,?,?,?,?)").bind(&id).bind(base_branch).bind(input.model.as_deref()).bind(input.reasoning_effort.as_deref()).bind(access_mode).execute(&state.db.pool).await?;
    for attachment_id in &input.attachment_ids {
        sqlx::query("INSERT INTO task_attachments(id,task_id,name,mime_type,size,path,created_at) SELECT id,?,name,mime_type,size,path,created_at FROM pending_task_attachments WHERE id=? AND created_by=?")
            .bind(&id).bind(attachment_id).bind(&user.id).execute(&state.db.pool).await?;
        sqlx::query("DELETE FROM pending_task_attachments WHERE id=?")
            .bind(attachment_id)
            .execute(&state.db.pool)
            .await?;
    }
    state
        .event(
            &id,
            "system",
            Some(&user.id),
            json!({"message":"Task created"}),
        )
        .await?;
    state.emit("task.created", json!({"taskId":id,"projectId":project.id}));
    Ok((StatusCode::CREATED, Json(state.db.task(&id).await?)))
}

#[derive(Deserialize)]
struct EventQuery {
    #[serde(default)]
    after: i64,
}
async fn task_events(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<EventQuery>,
) -> AppResult<Json<Vec<TaskEvent>>> {
    state.db.task(&id).await?;
    let after = (query.after > 0).then_some(query.after);
    let mut events = state
        .db
        .event_page(&id, i64::MAX, after, history::PAGE_SIZE)
        .await?;
    if after.is_none() {
        events.reverse();
    }
    Ok(Json(
        events
            .into_iter()
            .map(history::task_event_summary)
            .collect(),
    ))
}

async fn task_history(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<history::HistoryQuery>,
) -> AppResult<Json<Value>> {
    let task = state.db.task(&id).await?;
    let before = query
        .before
        .as_deref()
        .map(str::parse::<i64>)
        .transpose()
        .map_err(|_| AppError::BadRequest("Invalid history cursor".into()))?
        .unwrap_or(i64::MAX);
    let mut events = state
        .db
        .event_page(&id, before, None, history::PAGE_SIZE + 1)
        .await?;
    let has_older = events.len() > history::PAGE_SIZE;
    events.truncate(history::PAGE_SIZE);
    events.reverse();
    let older_cursor = if has_older {
        events.first().map(|e| e.id.to_string())
    } else {
        None
    };
    let messages: Vec<_> = events
        .into_iter()
        .map(history::task_event_summary)
        .collect();
    // Questions are control state and must stay available beyond the view window.
    let pending_question = if task.status == "needs_input" {
        let id:Option<i64> = sqlx::query_scalar("SELECT id FROM task_events WHERE task_id=? AND json_array_length(json_extract(payload_json,'$.questions'))>0 ORDER BY id DESC LIMIT 1").bind(&id).fetch_optional(&state.db.pool).await?;
        match id {
            Some(event) => Some(history::task_event_summary(
                state.db.event_detail(&task.id, event).await?,
            )),
            None => None,
        }
    } else {
        None
    };
    Ok(Json(
        json!({"messages":messages,"olderCursor":older_cursor,"pendingQuestion":pending_question}),
    ))
}
async fn task_event_detail(
    State(state): State<AppState>,
    AxumPath((task, event)): AxumPath<(String, i64)>,
) -> AppResult<Json<TaskEvent>> {
    state.db.task(&task).await?;
    Ok(Json(state.db.event_detail(&task, event).await?))
}

async fn task_source_activity(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> AppResult<Json<integrations::GitlabIssueActivity>> {
    let source = sqlx::query(
        "SELECT provider,integration_id,external_url FROM task_sources WHERE task_id=?",
    )
    .bind(&id)
    .fetch_optional(&state.db.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("task has no external source".into()))?;
    let provider: String = source.get("provider");
    if provider != "gitlab" {
        return Err(AppError::BadRequest(
            "source activity is currently available for GitLab tasks".into(),
        ));
    }
    let external_url: Option<String> = source.get("external_url");
    let external_url = external_url
        .filter(|url| !url.trim().is_empty())
        .ok_or_else(|| AppError::BadRequest("GitLab task has no issue URL".into()))?;
    let integration = state
        .db
        .integration(&source.get::<String, _>("integration_id"))
        .await?;
    let config = gitlab_connections::resolve(&state.db, &provider, &integration.config).await?;
    Ok(Json(
        integrations::fetch_gitlab_issue_activity(&config, &external_url).await?,
    ))
}

#[derive(Deserialize)]
struct TaskSourceAssetQuery {
    url: String,
}

async fn task_source_asset(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<TaskSourceAssetQuery>,
) -> AppResult<Response> {
    let source = sqlx::query(
        "SELECT provider,integration_id,external_url FROM task_sources WHERE task_id=?",
    )
    .bind(&id)
    .fetch_optional(&state.db.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("task has no external source".into()))?;
    let provider: String = source.get("provider");
    if provider != "gitlab" {
        return Err(AppError::BadRequest(
            "source attachments are currently available for GitLab tasks".into(),
        ));
    }
    let external_url = source
        .get::<Option<String>, _>("external_url")
        .filter(|url| !url.trim().is_empty())
        .ok_or_else(|| AppError::BadRequest("GitLab task has no issue URL".into()))?;
    let integration = state
        .db
        .integration(&source.get::<String, _>("integration_id"))
        .await?;
    let config = gitlab_connections::resolve(&state.db, &provider, &integration.config).await?;
    let asset = integrations::fetch_gitlab_issue_asset(&config, &external_url, &query.url).await?;
    let mut response = Response::new(Body::from(asset.bytes));
    if let Some(content_type) = asset.content_type.and_then(|value| value.parse().ok()) {
        response
            .headers_mut()
            .insert(header::CONTENT_TYPE, content_type);
    }
    let disposition = asset.content_disposition.unwrap_or_else(|| {
        let filename = asset
            .filename
            .chars()
            .map(|character| {
                if matches!(character, '"' | '\r' | '\n') {
                    '_'
                } else {
                    character
                }
            })
            .collect::<String>();
        format!("inline; filename=\"{filename}\"")
    });
    if let Ok(disposition) = disposition.parse() {
        response
            .headers_mut()
            .insert(header::CONTENT_DISPOSITION, disposition);
    }
    Ok(response)
}

async fn send_task_message(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<MessageCreate>,
) -> AppResult<Json<Task>> {
    task_comments::post(&state, &user, &id, &input.message).await?;
    Ok(Json(state.db.task(&id).await?))
}

fn validated_task_answers(question_ids: &[String], input: &Value) -> AppResult<Value> {
    let answers = input
        .as_object()
        .ok_or_else(|| AppError::BadRequest("Question answers are required".into()))?;
    if answers.len() != question_ids.len()
        || question_ids.iter().any(|id| {
            answers
                .get(id)
                .and_then(|value| value["answers"].as_array())
                .is_none_or(|values| {
                    values.is_empty()
                        || values.iter().any(|value| {
                            !value
                                .as_str()
                                .is_some_and(|answer| !answer.trim().is_empty())
                        })
                })
        })
    {
        return Err(AppError::BadRequest(
            "Provide an answer for each question".into(),
        ));
    }
    Ok(json!({"answers":answers}))
}

fn task_answer_summary(questions: &[Value], answers: &Value) -> String {
    let values = answers.as_object();
    questions
        .iter()
        .filter_map(|question| {
            let id = question["id"].as_str()?;
            let label = question["question"].as_str().unwrap_or("Codex question");
            let answer = values?.get(id)?["answers"]
                .as_array()?
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("\n");
            Some(format!("**{label}**\n\n{answer}"))
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

async fn answer_task_questions(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<TaskAnswersCreate>,
) -> AppResult<Json<Task>> {
    submit_task_answers(&state, &id, &input.answers, Some(&user.id), None, None).await?;
    Ok(Json(state.db.task(&id).await?))
}

async fn submit_task_answers(
    state: &AppState,
    id: &str,
    answers: &Value,
    actor_id: Option<&str>,
    agent_id: Option<&str>,
    expected_request_id: Option<&str>,
) -> AppResult<()> {
    let mut inputs = state.pending_inputs.write().await;
    let pending = inputs
        .get(id)
        .ok_or_else(|| AppError::Conflict("Codex is no longer waiting for input".into()))?;
    if let Some(expected) = expected_request_id {
        let task = state.db.task(id).await?;
        if pending.request_token != expected
            || pending.resume_status != "planning"
            || task.status != "needs_input"
            || task.active_turn_id.is_none()
        {
            return Err(AppError::Conflict(
                "Planning questions changed or are no longer pending".into(),
            ));
        }
    };
    let response = validated_task_answers(&pending.question_ids, answers)?;
    let pending = inputs.remove(id).unwrap();
    drop(inputs);
    if let Err(error) = pending
        .client
        .respond(pending.request_id.clone(), response)
        .await
    {
        state
            .pending_inputs
            .write()
            .await
            .entry(id.to_owned())
            .or_insert(pending);
        return Err(error);
    }
    let agent_name = match agent_id {
        Some(agent_id) => Some(state.agents.get(agent_id).await?["profile"]["name"].clone()),
        None => None,
    };
    state
        .event(
            id,
            "user_message",
            actor_id,
            json!({"text":task_answer_summary(&pending.questions, answers),"questions":pending.questions.clone(),"answers":answers,"agentId":agent_id,"agentName":agent_name}),
        )
        .await?;
    // A fast completion can arrive as soon as the response is sent. Preserve it.
    let resumed =
        sqlx::query("UPDATE tasks SET status=?,updated_at=? WHERE id=? AND status='needs_input'")
            .bind(&pending.resume_status)
            .bind(Utc::now().to_rfc3339())
            .bind(id)
            .execute(&state.db.pool)
            .await?
            .rows_affected();
    if resumed > 0 {
        state.emit(
            "task.updated",
            json!({"taskId":id,"status":pending.resume_status}),
        );
    }
    Ok(())
}

async fn start_task_plan(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    AxumPath(id): AxumPath<String>,
) -> AppResult<Json<Task>> {
    let task = state.db.task(&id).await?;
    if task.status != "queued" {
        return Err(AppError::Conflict(
            "task is not waiting to start planning".into(),
        ));
    }
    state
        .event(
            &id,
            "user_message",
            Some(&user.id),
            json!({"text":task.description}),
        )
        .await?;
    state.set_task_state(&id, "planning", None).await?;
    let runner_state = state.clone();
    let task_id = id.clone();
    let prompt = task.description;
    tokio::spawn(async move {
        if let Err(error) = start_plan(runner_state.clone(), task_id.clone(), prompt).await {
            let _ = runner_state
                .set_task_state(&task_id, "failed", Some(&error.to_string()))
                .await;
        }
    });
    Ok(Json(state.db.task(&id).await?))
}

async fn approve_plan(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<PlanApprove>,
) -> AppResult<Json<Task>> {
    let task = state.db.task(&id).await?;
    if task.status != "ready" {
        return Err(AppError::Conflict(
            "task is not waiting for plan approval".into(),
        ));
    }
    let plan = task
        .plan
        .ok_or_else(|| AppError::Conflict("task has no plan".into()))?;
    if plan.revision != input.revision {
        return Err(AppError::Conflict(
            "plan changed; review the latest revision".into(),
        ));
    }
    sqlx::query("UPDATE plans SET approved_at=?,approved_by=? WHERE task_id=? AND revision=?")
        .bind(Utc::now().to_rfc3339())
        .bind(&user.id)
        .bind(&id)
        .bind(input.revision)
        .execute(&state.db.pool)
        .await?;
    state.set_task_state(&id, "running", None).await?;
    let runner_state = state.clone();
    let task_id = id.clone();
    tokio::spawn(async move {
        if let Err(error) = start_execution(runner_state.clone(), task_id.clone()).await {
            let _ = runner_state
                .set_task_state(&task_id, "failed", Some(&error.to_string()))
                .await;
        }
    });
    Ok(Json(state.db.task(&id).await?))
}

async fn stop_task(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> AppResult<Json<Task>> {
    let task = state.db.task(&id).await?;
    let client = providers::client_for_thread(
        &state,
        task.provider_thread_id
            .as_deref()
            .ok_or_else(|| AppError::Conflict("task has no Codex thread".into()))?,
    )
    .await?;
    client.request("turn/interrupt",json!({"threadId":task.provider_thread_id.ok_or_else(||AppError::Conflict("task has no Codex thread".into()))?,"turnId":task.active_turn_id.ok_or_else(||AppError::Conflict("task is not running".into()))?})).await?;
    state
        .set_task_state(&id, "failed", Some("Run stopped by user"))
        .await?;
    Ok(Json(state.db.task(&id).await?))
}

async fn update_task_status(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<StatusUpdate>,
) -> AppResult<Json<Task>> {
    let task = state.db.task(&id).await?;
    let allowed = matches!(
        (task.status.as_str(), input.status.as_str()),
        ("review", "done") | ("done", "review")
    );
    if !allowed {
        return Err(AppError::Conflict(
            "this board transition is controlled by the agent workflow".into(),
        ));
    }
    state.set_task_state(&id, &input.status, None).await?;
    Ok(Json(state.db.task(&id).await?))
}

#[derive(Deserialize, Default)]
struct FileQuery {
    #[serde(default)]
    path: String,
}
async fn list_project_files(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FileQuery>,
) -> AppResult<Json<Vec<FileEntry>>> {
    let project = state.db.project(&id).await?;
    Ok(Json(
        files::list(Path::new(&project.repo_path), &query.path).await?,
    ))
}
async fn read_project_file(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FileQuery>,
) -> AppResult<Json<FileContent>> {
    let project = state.db.project(&id).await?;
    Ok(Json(
        files::read(Path::new(&project.repo_path), &query.path).await?,
    ))
}
async fn list_files(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FileQuery>,
) -> AppResult<Json<Vec<FileEntry>>> {
    let task = state.db.task(&id).await?;
    Ok(Json(
        files::list(Path::new(&task.worktree_path), &query.path).await?,
    ))
}
async fn read_file(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FileQuery>,
) -> AppResult<Json<FileContent>> {
    let task = state.db.task(&id).await?;
    Ok(Json(
        files::read(Path::new(&task.worktree_path), &query.path).await?,
    ))
}
async fn download_task_artifact(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FileQuery>,
) -> AppResult<Response> {
    let task = state.db.task(&id).await?;
    download_workspace_file(Path::new(&task.worktree_path), &query.path).await
}

async fn download_workspace_file(root: &Path, reference: &str) -> AppResult<Response> {
    let path = workspace_file_path(root, reference)?;
    file_response(&path).await
}

async fn file_response(path: &Path) -> AppResult<Response> {
    let bytes = tokio::fs::read(path).await?;
    let content_type = mime_guess::from_path(path).first_or_octet_stream();
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("artifact");
    let safe_name = name
        .chars()
        .map(|character| {
            if character.is_ascii()
                && !character.is_ascii_control()
                && !matches!(character, '"' | '\\')
            {
                character
            } else {
                '_'
            }
        })
        .collect::<String>();
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type.as_ref())
        .header(
            header::CONTENT_DISPOSITION,
            format!("inline; filename=\"{safe_name}\""),
        )
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Body::from(bytes))
        .map_err(|error| AppError::Internal(error.to_string()))
}

fn workspace_file_path(root: &Path, reference: &str) -> AppResult<PathBuf> {
    let root = root.canonicalize()?;
    let reference = reference.trim();
    if reference.is_empty() || reference.contains('\0') {
        return Err(AppError::BadRequest("file path is required".into()));
    }

    match resolve_workspace_file(&root, reference) {
        Err(AppError::NotFound(_)) => {
            if let Some(without_location) = strip_source_location(reference) {
                resolve_workspace_file(&root, without_location)
            } else {
                Err(AppError::NotFound("file not found".into()))
            }
        }
        result => result,
    }
}

fn resolve_workspace_file(root: &Path, reference: &str) -> AppResult<PathBuf> {
    let reference = reference.strip_prefix("file://").unwrap_or(reference);
    #[cfg(target_os = "windows")]
    let reference = if reference.starts_with('/')
        && reference
            .as_bytes()
            .get(2)
            .is_some_and(|character| *character == b':')
    {
        &reference[1..]
    } else {
        reference
    };
    let requested = Path::new(reference);
    let candidate = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        root.join(requested)
    };
    let path = candidate
        .canonicalize()
        .map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound => AppError::NotFound("file not found".into()),
            _ => AppError::Internal(error.to_string()),
        })?;
    if !path.starts_with(root) {
        return Err(AppError::Forbidden);
    }
    if !path.is_file() {
        return Err(AppError::BadRequest("path is not a file".into()));
    }
    Ok(path)
}

fn strip_source_location(reference: &str) -> Option<&str> {
    if let Some((path, fragment)) = reference.rsplit_once('#') {
        let lines = fragment.strip_prefix('L').unwrap_or(fragment);
        if !lines.is_empty()
            && lines.split("-L").all(|line| {
                !line.is_empty() && line.chars().all(|character| character.is_ascii_digit())
            })
        {
            return Some(path);
        }
    }
    let (path, line) = reference.rsplit_once(':')?;
    (!line.is_empty() && line.chars().all(|character| character.is_ascii_digit())).then_some(path)
}
async fn write_file(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<FileWrite>,
) -> AppResult<Json<FileContent>> {
    let task = state.db.task(&id).await?;
    let file = files::write(
        Path::new(&task.worktree_path),
        &input.path,
        &input.content,
        &input.revision,
    )
    .await?;
    state
        .event(
            &id,
            "file_change",
            Some(&user.id),
            json!({"path":input.path,"summary":"File saved from editor"}),
        )
        .await?;
    refresh_diff_stats(&state, &id).await?;
    Ok(Json(file))
}

async fn git_status(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> AppResult<Json<GitStatus>> {
    let task = state.db.task(&id).await?;
    Ok(Json(git::status(Path::new(&task.worktree_path)).await?))
}
#[derive(Deserialize, Default)]
struct DiffQuery {
    path: Option<String>,
    #[serde(default)]
    staged: bool,
}
async fn git_diff(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<DiffQuery>,
) -> AppResult<Json<Value>> {
    let task = state.db.task(&id).await?;
    Ok(Json(
        json!({"diff":git::diff(Path::new(&task.worktree_path),query.path.as_deref(),query.staged).await?}),
    ))
}
async fn git_stage(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<GitPaths>,
) -> AppResult<Json<GitStatus>> {
    let task = state.db.task(&id).await?;
    git::stage(Path::new(&task.worktree_path), &input.paths).await?;
    Ok(Json(git::status(Path::new(&task.worktree_path)).await?))
}
async fn git_unstage(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<GitPaths>,
) -> AppResult<Json<GitStatus>> {
    let task = state.db.task(&id).await?;
    git::unstage(Path::new(&task.worktree_path), &input.paths).await?;
    Ok(Json(git::status(Path::new(&task.worktree_path)).await?))
}
async fn git_discard(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<GitPaths>,
) -> AppResult<Json<GitStatus>> {
    let task = state.db.task(&id).await?;
    git::discard(Path::new(&task.worktree_path), &input.paths).await?;
    state
        .event(
            &id,
            "system",
            Some(&user.id),
            json!({"message":format!("Discarded {} path(s)",input.paths.len())}),
        )
        .await?;
    refresh_diff_stats(&state, &id).await?;
    Ok(Json(git::status(Path::new(&task.worktree_path)).await?))
}
async fn git_commit(
    State(state): State<AppState>,
    Extension(user): Extension<AuthUser>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<GitCommitCreate>,
) -> AppResult<Json<Value>> {
    let task = state.db.task(&id).await?;
    let commit = git::commit(Path::new(&task.worktree_path), &input.message).await?;
    state
        .event(
            &id,
            "system",
            Some(&user.id),
            json!({"message":format!("Created commit {}",&commit[..8])}),
        )
        .await?;
    refresh_diff_stats(&state, &id).await?;
    Ok(Json(json!({"commit":commit})))
}
async fn project_git_status(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> AppResult<Json<GitStatus>> {
    let project = state.db.project(&id).await?;
    Ok(Json(git::status(Path::new(&project.repo_path)).await?))
}
async fn project_git_history(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> AppResult<Json<Vec<models::GitCommit>>> {
    let project = state.db.project(&id).await?;
    Ok(Json(
        git::history(Path::new(&project.repo_path), 100).await?,
    ))
}
async fn project_git_diff(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<DiffQuery>,
) -> AppResult<Json<Value>> {
    let project = state.db.project(&id).await?;
    Ok(Json(
        json!({"diff":git::diff(Path::new(&project.repo_path),query.path.as_deref(),query.staged).await?}),
    ))
}
async fn project_git_stage(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<GitPaths>,
) -> AppResult<Json<GitStatus>> {
    let project = state.db.project(&id).await?;
    git::stage(Path::new(&project.repo_path), &input.paths).await?;
    state.emit("project.git", json!({"projectId":id}));
    Ok(Json(git::status(Path::new(&project.repo_path)).await?))
}
async fn project_git_unstage(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<GitPaths>,
) -> AppResult<Json<GitStatus>> {
    let project = state.db.project(&id).await?;
    git::unstage(Path::new(&project.repo_path), &input.paths).await?;
    state.emit("project.git", json!({"projectId":id}));
    Ok(Json(git::status(Path::new(&project.repo_path)).await?))
}
async fn project_git_discard(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<GitPaths>,
) -> AppResult<Json<GitStatus>> {
    let project = state.db.project(&id).await?;
    git::discard(Path::new(&project.repo_path), &input.paths).await?;
    state.emit("project.git", json!({"projectId":id}));
    Ok(Json(git::status(Path::new(&project.repo_path)).await?))
}
async fn project_git_commit(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(input): Json<GitCommitCreate>,
) -> AppResult<Json<Value>> {
    let project = state.db.project(&id).await?;
    let commit = git::commit(Path::new(&project.repo_path), &input.message).await?;
    state.emit("project.git", json!({"projectId":id}));
    Ok(Json(json!({"commit":commit})))
}
async fn live_ws(ws: WebSocketUpgrade, State(state): State<AppState>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_live_ws(socket, state))
}
async fn handle_live_ws(mut socket: WebSocket, state: AppState) {
    let Some(Ok(WsMessage::Text(auth_message))) = socket.recv().await else {
        return;
    };
    let Ok(value) = serde_json::from_str::<Value>(&auth_message) else {
        return;
    };
    let Some(token) = value.get("token").and_then(Value::as_str) else {
        return;
    };
    if authenticate(&state.db, token).await.is_err() {
        let _ = socket.send(WsMessage::Close(None)).await;
        return;
    }
    let (mut sender, mut receiver) = socket.split();
    let mut events = state.live.subscribe();
    loop {
        tokio::select! { event=events.recv()=>match event {Ok(event)=>{if sender.send(WsMessage::Text(serde_json::to_string(&event).unwrap_or_default().into())).await.is_err(){break}},Err(broadcast::error::RecvError::Lagged(_))=>continue,Err(_)=>break}, incoming=receiver.next()=>if incoming.is_none(){break} }
    }
}

async fn start_plan(state: AppState, task_id: String, prompt: String) -> AppResult<()> {
    let task = state.db.task(&task_id).await?;
    let client = providers::task_client(&state, &task).await?;
    let codex_options = if task.model.is_some() {
        load_codex_options(&client).await?
    } else {
        providers::model_options(&state, &client).await?
    };
    let requested_model = task
        .model
        .as_deref()
        .unwrap_or(&codex_options.default_model);
    let selected_model = codex_options
        .models
        .iter()
        .find(|model| model.model == requested_model || model.id == requested_model)
        .ok_or_else(|| AppError::BadRequest("selected Codex model is unavailable".into()))?;
    let reasoning_effort = task
        .reasoning_effort
        .as_deref()
        .unwrap_or(&selected_model.default_reasoning_effort);
    if !selected_model.supported_reasoning_efforts.is_empty()
        && !selected_model
            .supported_reasoning_efforts
            .iter()
            .any(|effort| effort.id == reasoning_effort)
    {
        return Err(AppError::BadRequest(
            "selected reasoning effort is not supported by this model".into(),
        ));
    }
    sqlx::query("UPDATE task_options SET model=?,reasoning_effort=? WHERE task_id=?")
        .bind(&selected_model.model)
        .bind(reasoning_effort)
        .bind(&task_id)
        .execute(&state.db.pool)
        .await?;
    let task = state.db.task(&task_id).await?;
    let mut notifications = client.subscribe();
    let (thread_id, model) = ensure_thread(&state, &client, &task).await?;
    let revision: i64 =
        sqlx::query_scalar("SELECT COALESCE(MAX(revision),0)+1 FROM plans WHERE task_id=?")
            .bind(&task_id)
            .fetch_one(&state.db.pool)
            .await?;
    sqlx::query("INSERT INTO plans(task_id,revision,steps_json) VALUES(?,?, '[]')")
        .bind(&task_id)
        .bind(revision)
        .execute(&state.db.pool)
        .await?;
    let planning_prompt = format!(
        "Inspect the repository as needed, then create a concise execution plan for the task below. You must publish at least one concrete, actionable plan step before finishing. Do not edit files or execute the task yet.\n\nTask:\n{prompt}"
    );
    let developer_instructions = workspace_instructions(&state, &task.project_id).await?;
    let result=providers::start_turn(&state,&client,&thread_id,json!({"threadId":thread_id,"clientUserMessageId":Uuid::new_v4().to_string(),"input":[{"type":"text","text":planning_prompt}],"cwd":task.worktree_path,"approvalPolicy":"never","sandboxPolicy":{"type":"readOnly","networkAccess":false},"model":model,"effort":task.reasoning_effort,"collaborationMode":{"mode":"plan","settings":{"model":model,"reasoning_effort":task.reasoning_effort,"developer_instructions":developer_instructions}}})).await?;
    let turn_id = result
        .pointer("/turn/id")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Internal("Codex did not return a turn id".into()))?
        .to_string();
    sqlx::query("UPDATE tasks SET provider_thread_id=?,active_turn_id=?,status='planning',updated_at=? WHERE id=?").bind(&thread_id).bind(&turn_id).bind(Utc::now().to_rfc3339()).bind(&task_id).execute(&state.db.pool).await?;
    tokio::spawn(async move {
        consume_turn(
            state,
            client,
            &task_id,
            &thread_id,
            &turn_id,
            "plan",
            revision,
            &mut notifications,
        )
        .await;
    });
    Ok(())
}

async fn start_execution(state: AppState, task_id: String) -> AppResult<()> {
    let task = state.db.task(&task_id).await?;
    let plan = task
        .plan
        .clone()
        .ok_or_else(|| AppError::Conflict("approved plan not found".into()))?;
    let client = providers::task_client(&state, &task).await?;
    let mut notifications = client.subscribe();
    let (thread_id, model) = ensure_thread(&state, &client, &task).await?;
    set_first_plan_step_in_progress(&state, &task_id, plan.revision).await?;
    let plan_text = plan
        .steps
        .iter()
        .enumerate()
        .map(|(index, step)| format!("{}. {}", index + 1, step.step))
        .collect::<Vec<_>>()
        .join("\n");
    let prompt = format!(
        "Execute the approved plan below completely. Make the required code changes, verify them with relevant tests or checks, and report the outcome.\n\n{plan_text}"
    );
    let sandbox_policy = match task.access_mode.as_str() {
        "readOnly" => json!({"type":"readOnly","networkAccess":false}),
        "workspaceWrite" => {
            json!({"type":"workspaceWrite","writableRoots":[task.worktree_path],"networkAccess":true,"excludeTmpdirEnvVar":false,"excludeSlashTmp":false})
        }
        _ => json!({"type":"dangerFullAccess"}),
    };
    let developer_instructions = workspace_instructions(&state, &task.project_id).await?;
    let result=providers::start_turn(&state,&client,&thread_id,json!({"threadId":thread_id,"clientUserMessageId":Uuid::new_v4().to_string(),"input":[{"type":"text","text":prompt}],"cwd":task.worktree_path,"approvalPolicy":"never","sandboxPolicy":sandbox_policy,"model":model,"effort":task.reasoning_effort,"collaborationMode":{"mode":"default","settings":{"model":model,"reasoning_effort":task.reasoning_effort,"developer_instructions":developer_instructions}}})).await?;
    let turn_id = result
        .pointer("/turn/id")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Internal("Codex did not return a turn id".into()))?
        .to_string();
    sqlx::query("UPDATE tasks SET active_turn_id=?,status='running',updated_at=? WHERE id=?")
        .bind(&turn_id)
        .bind(Utc::now().to_rfc3339())
        .bind(&task_id)
        .execute(&state.db.pool)
        .await?;
    tokio::spawn(async move {
        consume_turn(
            state,
            client,
            &task_id,
            &thread_id,
            &turn_id,
            "execute",
            plan.revision,
            &mut notifications,
        )
        .await;
    });
    Ok(())
}

async fn ensure_thread(
    state: &AppState,
    client: &CodexClient,
    task: &Task,
) -> AppResult<(String, String)> {
    let response = if let Some(thread_id) = &task.provider_thread_id {
        client.request("thread/resume",json!({"threadId":thread_id,"model":task.model,"cwd":task.worktree_path,"approvalPolicy":"never","sandbox":"read-only"})).await?
    } else {
        client.request("thread/start",json!({"model":task.model,"cwd":task.worktree_path,"approvalPolicy":"never","sandbox":"read-only","serviceName":"boosted"})).await?
    };
    let thread_id = response
        .pointer("/thread/id")
        .and_then(Value::as_str)
        .or(task.provider_thread_id.as_deref())
        .ok_or_else(|| AppError::Internal("Codex did not return a thread id".into()))?
        .to_string();
    let model = if let Some(model) = task.model.clone().or_else(|| {
        response
            .pointer("/thread/model")
            .and_then(Value::as_str)
            .map(str::to_string)
    }) {
        model
    } else {
        load_codex_options(client).await?.default_model
    };
    sqlx::query("UPDATE tasks SET provider_thread_id=? WHERE id=?")
        .bind(&thread_id)
        .bind(&task.id)
        .execute(&state.db.pool)
        .await?;
    if task.provider_thread_id.is_none() {
        if let Ok(owner) = providers::document(&state.db, "task-provider", &task.id).await {
            if let Some(account_id) = owner["accountId"].as_str() {
                providers::save_document(
                    &state.db,
                    "provider-chats",
                    &json!({
                        "id":thread_id,"title":task.title,"workingDirectory":task.worktree_path,
                        "accountId":account_id,"taskId":task.id,"autoRotateAccount":true
                    }),
                )
                .await?;
            }
        }
    }
    Ok((thread_id, model))
}

async fn consume_turn(
    state: AppState,
    client: CodexClient,
    task_id: &str,
    thread_id: &str,
    turn_id: &str,
    mode: &str,
    revision: i64,
    notifications: &mut broadcast::Receiver<Value>,
) {
    let mut last_agent = String::new();
    loop {
        let message = match notifications.recv().await {
            Ok(message) => message,
            Err(broadcast::error::RecvError::Lagged(skipped)) => {
                tracing::warn!(task_id,%skipped,"Codex event consumer lagged");
                continue;
            }
            Err(broadcast::error::RecvError::Closed) => {
                let _ = state
                    .set_task_state(task_id, "failed", Some("Codex app-server disconnected"))
                    .await;
                let _ = sqlx::query("UPDATE tasks SET active_turn_id=NULL WHERE id=?")
                    .bind(task_id)
                    .execute(&state.db.pool)
                    .await;
                break;
            }
        };
        let method = message.get("method").and_then(Value::as_str).unwrap_or("");
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        if params.get("threadId").and_then(Value::as_str) != Some(thread_id) {
            continue;
        }
        if params
            .get("turnId")
            .and_then(Value::as_str)
            .is_some_and(|id| id != turn_id)
        {
            continue;
        }
        match method {
            "turn/plan/updated" => {
                let explanation = params.get("explanation").and_then(Value::as_str);
                let steps = params.get("plan").cloned().unwrap_or_else(|| json!([]));
                let normalized = normalize_steps(&steps);
                let _ = sqlx::query(
                    "UPDATE plans SET explanation=?,steps_json=? WHERE task_id=? AND revision=?",
                )
                .bind(explanation)
                .bind(normalized.to_string())
                .bind(task_id)
                .bind(revision)
                .execute(&state.db.pool)
                .await;
                let _ = state
                    .event(
                        task_id,
                        "plan_updated",
                        None,
                        json!({"revision":revision,"steps":normalized}),
                    )
                    .await;
            }
            "item/completed" => {
                if let Some(item) = params.get("item") {
                    match item.get("type").and_then(Value::as_str) {
                        Some("agentMessage") => {
                            if let Some(message) = codex_item_message(item, None, "task-item") {
                                if !message.content.is_empty() {
                                    last_agent = message.content.clone();
                                }
                                if message.attachments.is_empty()
                                    && message
                                        .questions
                                        .as_ref()
                                        .and_then(Value::as_array)
                                        .is_none_or(Vec::is_empty)
                                {
                                    let _ = state
                                        .event(
                                            task_id,
                                            "agent_message",
                                            None,
                                            json!({"text":message.content}),
                                        )
                                        .await;
                                } else {
                                    let _ = state
                                        .event(
                                            task_id,
                                            "provider_item",
                                            None,
                                            json!({"label":"Assistant message","message":message}),
                                        )
                                        .await;
                                }
                            }
                        }
                        Some("reasoning") => {
                            let text = item
                                .get("summary")
                                .and_then(Value::as_array)
                                .map(|items| {
                                    items
                                        .iter()
                                        .filter_map(Value::as_str)
                                        .collect::<Vec<_>>()
                                        .join("\n")
                                })
                                .unwrap_or_default();
                            let _ = state
                                .event(task_id, "reasoning", None, json!({"text":text}))
                                .await;
                        }
                        Some("commandExecution") => {
                            let _=state.event(task_id,"command",None,json!({"command":item.get("command"),"output":item.get("aggregatedOutput"),"exitCode":item.get("exitCode")})).await;
                        }
                        Some("fileChange") => {
                            let _=state.event(task_id,"file_change",None,json!({"summary":"Codex updated files","changes":item.get("changes")})).await;
                        }
                        Some("plan") => {
                            if let Some(text) = item.get("text").and_then(Value::as_str) {
                                last_agent = text.to_string();
                                let _ = sqlx::query(
                                    "UPDATE plans SET markdown=? WHERE task_id=? AND revision=?",
                                )
                                .bind(text)
                                .bind(task_id)
                                .bind(revision)
                                .execute(&state.db.pool)
                                .await;
                            }
                        }
                        // The task prompt already has its own user_message event.
                        Some("userMessage") => {}
                        _ => {
                            if let Some(message) = codex_item_message(item, None, "task-item") {
                                let label: String = message
                                    .content
                                    .lines()
                                    .next()
                                    .unwrap_or("Chat activity")
                                    .replace("**", "")
                                    .chars()
                                    .take(96)
                                    .collect();
                                let _ = state
                                    .event(
                                        task_id,
                                        "provider_item",
                                        None,
                                        json!({"label":label,"message":message}),
                                    )
                                    .await;
                            }
                        }
                    }
                }
            }
            "item/tool/requestUserInput" => {
                let request_id = message.get("id").cloned().unwrap_or_else(|| json!(0));
                let questions = params
                    .get("questions")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let question_ids = questions
                    .iter()
                    .filter_map(|q| q.get("id").and_then(Value::as_str).map(str::to_string))
                    .collect();
                state.pending_inputs.write().await.insert(
                    task_id.into(),
                    PendingInput {
                        request_id,
                        request_token: Uuid::new_v4().to_string(),
                        question_ids,
                        questions: questions.clone(),
                        client: client.clone(),
                        resume_status: if mode == "plan" {
                            "planning".into()
                        } else {
                            "running".into()
                        },
                    },
                );
                let _ = state.set_task_state(task_id, "needs_input", None).await;
                let question = params
                    .pointer("/questions/0/question")
                    .and_then(Value::as_str)
                    .unwrap_or("Codex needs more information.");
                let _ = state
                    .event(
                        task_id,
                        "agent_message",
                        None,
                        json!({"text":question,"questions":questions}),
                    )
                    .await;
            }
            "turn/completed" => {
                let status = params
                    .pointer("/turn/status")
                    .and_then(Value::as_str)
                    .unwrap_or("failed");
                if status == "completed" {
                    if mode == "plan" {
                        let has_steps: i64=sqlx::query_scalar("SELECT json_array_length(steps_json) FROM plans WHERE task_id=? AND revision=?").bind(task_id).bind(revision).fetch_one(&state.db.pool).await.unwrap_or(0);
                        if has_steps == 0 {
                            let task_description = state
                                .db
                                .task(task_id)
                                .await
                                .map(|task| task.description)
                                .unwrap_or_else(|_| {
                                    "Execute the requested task and verify the result".into()
                                });
                            let stored_markdown = sqlx::query_scalar::<_, Option<String>>(
                                "SELECT markdown FROM plans WHERE task_id=? AND revision=?",
                            )
                            .bind(task_id)
                            .bind(revision)
                            .fetch_one(&state.db.pool)
                            .await
                            .unwrap_or(None);
                            let (markdown, fallback) =
                                fallback_plan(stored_markdown, &last_agent, &task_description);
                            let _=sqlx::query("UPDATE plans SET markdown=?,steps_json=? WHERE task_id=? AND revision=?").bind(markdown).bind(serde_json::to_string(&fallback).unwrap_or_else(|_|"[]".into())).bind(task_id).bind(revision).execute(&state.db.pool).await;
                        }
                        let _ = state.set_task_state(task_id, "ready", None).await;
                    } else {
                        let _ = complete_plan_steps(&state, task_id, revision).await;
                        let _ = refresh_diff_stats(&state, task_id).await;
                        let _ = state.set_task_state(task_id, "review", None).await;
                    }
                } else {
                    let error = params
                        .pointer("/turn/error/message")
                        .and_then(Value::as_str)
                        .unwrap_or("Codex turn failed");
                    if agents::quota_error(&params["turn"]["error"].to_string()) {
                        if let Ok(chat) =
                            providers::document(&state.db, "provider-chats", thread_id).await
                        {
                            if let Some(id) = chat["accountId"].as_str() {
                                let _ = providers::mark_exhausted(&state, id).await;
                            }
                        }
                    }
                    let _ = state.set_task_state(task_id, "failed", Some(error)).await;
                }
                let _ = sqlx::query("UPDATE tasks SET active_turn_id=NULL WHERE id=?")
                    .bind(task_id)
                    .execute(&state.db.pool)
                    .await;
                break;
            }
            _ => {}
        }
    }
}

fn normalize_steps(value: &Value) -> Value {
    Value::Array(value.as_array().into_iter().flatten().map(|step|json!({"step":step.get("step").and_then(Value::as_str).unwrap_or(""),"status":match step.get("status").and_then(Value::as_str).unwrap_or("pending"){"inProgress"=>"in_progress",other=>other}})).collect())
}

fn fallback_plan(
    stored_markdown: Option<String>,
    last_agent: &str,
    task_description: &str,
) -> (String, Vec<PlanStep>) {
    let markdown = stored_markdown
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| last_agent.trim().to_string());
    let step = if markdown.is_empty() {
        task_description.to_string()
    } else {
        markdown.clone()
    };
    (
        markdown,
        vec![PlanStep {
            step,
            status: "pending".into(),
        }],
    )
}

async fn set_first_plan_step_in_progress(
    state: &AppState,
    task_id: &str,
    revision: i64,
) -> AppResult<()> {
    update_plan_step_statuses(state, task_id, revision, false).await
}

async fn complete_plan_steps(state: &AppState, task_id: &str, revision: i64) -> AppResult<()> {
    update_plan_step_statuses(state, task_id, revision, true).await
}

async fn update_plan_step_statuses(
    state: &AppState,
    task_id: &str,
    revision: i64,
    complete: bool,
) -> AppResult<()> {
    let raw: String =
        sqlx::query_scalar("SELECT steps_json FROM plans WHERE task_id=? AND revision=?")
            .bind(task_id)
            .bind(revision)
            .fetch_one(&state.db.pool)
            .await?;
    let mut steps: Vec<PlanStep> = serde_json::from_str(&raw).unwrap_or_default();
    if complete {
        for step in &mut steps {
            step.status = "completed".into();
        }
    } else if let Some(step) = steps.iter_mut().find(|step| step.status != "completed") {
        step.status = "in_progress".into();
    }
    let value = serde_json::to_value(&steps)?;
    sqlx::query("UPDATE plans SET steps_json=? WHERE task_id=? AND revision=?")
        .bind(value.to_string())
        .bind(task_id)
        .bind(revision)
        .execute(&state.db.pool)
        .await?;
    state
        .event(
            task_id,
            "plan_updated",
            None,
            json!({"revision":revision,"steps":value}),
        )
        .await?;
    Ok(())
}

async fn refresh_diff_stats(state: &AppState, task_id: &str) -> AppResult<()> {
    let task = state.db.task(task_id).await?;
    let status = git::status(Path::new(&task.worktree_path)).await?;
    let additions = status
        .changes
        .iter()
        .map(|change| change.additions)
        .sum::<i64>();
    let deletions = status
        .changes
        .iter()
        .map(|change| change.deletions)
        .sum::<i64>();
    sqlx::query("UPDATE tasks SET additions=?,deletions=?,updated_at=CASE WHEN additions<>? OR deletions<>? THEN ? ELSE updated_at END WHERE id=?")
        .bind(additions)
        .bind(deletions)
        .bind(additions)
        .bind(deletions)
        .bind(Utc::now().to_rfc3339())
        .bind(task_id)
        .execute(&state.db.pool)
        .await?;
    state.emit(
        "task.git",
        json!({"taskId":task_id,"additions":additions,"deletions":deletions}),
    );
    Ok(())
}
fn task_status_message(status: &str, error: Option<&str>) -> String {
    match status {
        "queued" => "Task added to the board".into(),
        "planning" => "Planning started".into(),
        "ready" => "Plan is ready for approval".into(),
        "running" => "Execution started".into(),
        "needs_input" => "Codex needs input".into(),
        "review" => "Execution finished; review required".into(),
        "done" => "Task completed".into(),
        "failed" => error.unwrap_or("Task failed").into(),
        _ => status.into(),
    }
}
fn slugify(value: &str) -> String {
    let slug = value
        .to_ascii_lowercase()
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
        .collect::<String>();
    let slug = slug
        .split('-')
        .filter(|part| !part.is_empty())
        .take(6)
        .collect::<Vec<_>>()
        .join("-");
    if slug.is_empty() { "task".into() } else { slug }
}

#[cfg(test)]
mod project_git_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn ui_history_production_restart_discards_previous_process_freshness() {
        let root = tempfile::tempdir().unwrap();
        let database_path = root.path().join("boosted.sqlite3");
        let db = Database::connect(&database_path).await.unwrap();
        let state = initialize_app_state(
            root.path(),
            db,
            CodexManager::test_unavailable(),
            updater::ServerUpdater::disabled("Test"),
        )
        .await
        .unwrap();
        let durable_chat =
            json!({"id":"chat","title":"Preserve provider metadata","accountId":null});
        providers::save_document(&state.db, "provider-chats", &durable_chat)
            .await
            .unwrap();
        let old_items = [
            json!({"id":"user","type":"userMessage","content":[{"type":"text","text":"old user text"}]}),
            json!({"id":"assistant","type":"agentMessage","text":"old assistant text"}),
            json!({"id":"tool","type":"dynamicToolCall","tool":"read_file","status":"inProgress","arguments":{"path":"old.txt"},"contentItems":[{"type":"text","text":"old tool output"},{"type":"image","name":"old.png","mimeType":"image/png","url":"data:image/png;base64,T0xE"}]}),
        ];
        state.sequence.store(10_000, Ordering::Relaxed);
        let mut old_revision = None;
        for item in &old_items {
            let message = coding_ui_message(
                &state,
                "chat",
                item,
                None,
                "",
                state.sequence.load(Ordering::Relaxed),
            )
            .await
            .unwrap()
            .unwrap();
            if item["id"] == "tool" {
                old_revision = message.detail_revision;
            }
        }
        let count:i64 = sqlx::query_scalar("SELECT COUNT(*) FROM feature_documents WHERE namespace='chat-ui-items' AND json_extract(content_json,'$.freshness')=10000").fetch_one(&state.db.pool).await.unwrap();
        assert_eq!(count, 3);
        state.db.pool.close().await;
        drop(state);

        // Reopen the same on-disk database, with the old cache still present,
        // and invoke the exact initializer used by run_with_updater.
        let db = Database::connect(&database_path).await.unwrap();
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM feature_documents WHERE namespace='chat-ui-items'",
        )
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(count, 3);
        let restarted = initialize_app_state(
            root.path(),
            db,
            CodexManager::test_unavailable(),
            updater::ServerUpdater::disabled("Test"),
        )
        .await
        .unwrap();
        assert_eq!(restarted.sequence.load(Ordering::Relaxed), 1);
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM feature_documents WHERE namespace='chat-ui-items'",
        )
        .fetch_one(&restarted.db.pool)
        .await
        .unwrap();
        assert_eq!(count, 0);
        assert_eq!(
            providers::document(&restarted.db, "provider-chats", "chat")
                .await
                .unwrap(),
            durable_chat
        );
        assert!(
            coding_detail(
                State(restarted.clone()),
                AxumPath(("chat".into(), "tool".into()))
            )
            .await
            .is_err()
        );

        let fresh_tool = json!({"id":"tool","type":"dynamicToolCall","tool":"read_file","status":"completed","arguments":{"path":"fresh.txt"},"contentItems":[{"type":"text","text":"fresh tool output"},{"type":"image","name":"fresh.png","mimeType":"image/png","url":"data:image/png;base64,TkVX"}]});
        let fresh_items = [
            json!({"id":"user","type":"userMessage","content":[{"type":"text","text":"fresh user text"}]}),
            json!({"id":"assistant","type":"agentMessage","text":"fresh assistant text"}),
            fresh_tool.clone(),
        ];
        let mut messages = Vec::new();
        for item in &fresh_items {
            let message = coding_ui_message(
                &restarted,
                "chat",
                item,
                None,
                "",
                restarted.sequence.load(Ordering::Relaxed),
            )
            .await
            .unwrap()
            .unwrap();
            let record = providers::document(
                &restarted.db,
                "chat-ui-items",
                &serde_json::to_string(&("chat", &message.id)).unwrap(),
            )
            .await
            .unwrap();
            assert_eq!(record["freshness"], 1);
            assert_eq!(record["item"], *item);
            messages.push(message);
        }
        assert_eq!(messages[0].content, "fresh user text");
        assert_eq!(messages[1].content, "fresh assistant text");
        assert!(messages[2].content.contains("completed"));
        assert_eq!(
            messages[2].detail_revision,
            Some(history::revision(&fresh_tool))
        );
        assert_ne!(messages[2].detail_revision, old_revision);
        let summary = serde_json::to_string(&messages).unwrap();
        assert!(!summary.contains("old "));
        assert!(!summary.contains("fresh tool output"));
        assert!(!summary.contains("data:image"));
        let Json(detail) = coding_detail(
            State(restarted.clone()),
            AxumPath(("chat".into(), "tool".into())),
        )
        .await
        .unwrap();
        assert!(detail.content.contains("completed"));
        assert!(detail.content.contains("fresh tool output"));
        assert!(!detail.content.contains("old tool output"));
        assert_eq!(detail.attachments.len(), 1);
        assert_eq!(detail.attachments[0].name, "fresh.png");
        assert!(
            detail.attachments[0]
                .url
                .as_deref()
                .unwrap()
                .starts_with("boosted-attachment:")
        );
        let Json(attachment) = coding_attachment(
            State(restarted.clone()),
            AxumPath(("chat".into(), "tool".into(), 0)),
        )
        .await
        .unwrap();
        assert_eq!(attachment["dataUrl"], "data:image/png;base64,TkVX");

        // A stale page captured in the new process must still lose to live data.
        let mut live_tool = fresh_tool.clone();
        live_tool["contentItems"][0]["text"] = json!("newer live output");
        coding_ui_message(&restarted, "chat", &live_tool, None, "", 2)
            .await
            .unwrap();
        let protected = coding_ui_message(&restarted, "chat", &fresh_tool, None, "", 1)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            protected.detail_revision,
            Some(history::revision(&live_tool))
        );
        let Json(detail) =
            coding_detail(State(restarted), AxumPath(("chat".into(), "tool".into())))
                .await
                .unwrap();
        assert!(detail.content.contains("newer live output"));
        assert!(!detail.content.contains("fresh tool output"));
        println!(
            "RESTART_CACHE old_generation=10000 restarted_generation=1 user_text=fresh assistant_text=fresh tool_status=completed output=fresh attachment=fresh revision=changed stale_page_rejected=true"
        );
    }
    #[test]
    fn chat_activity_uses_the_current_turn_and_ignores_stale_approvals() {
        let mut chat = codex_chat(&json!({"id":"thread", "status":{"type":"notLoaded"}}));
        let stale = json!({"threadId":"thread", "turnId":"old-turn"});
        apply_codex_chat_activity(&mut chat, Some("turn"), &[stale]);
        assert_eq!(chat.status, "active");
        let pending = json!({"threadId":"thread", "turnId":"turn"});
        apply_codex_chat_activity(&mut chat, Some("turn"), &[pending.clone()]);
        assert_eq!(chat.status, "needs_input");
        chat.status = "idle".into();
        apply_codex_chat_activity(&mut chat, None, &[pending]);
        assert_eq!(chat.status, "idle");
    }

    #[test]
    fn creates_safe_slug() {
        assert_eq!(
            slugify("Add loading skeleton to SearchBox"),
            "add-loading-skeleton-to-searchbox"
        );
    }
    #[test]
    fn normalizes_plan_status() {
        assert_eq!(
            normalize_steps(&json!([{"step":"Build","status":"inProgress"}]))[0]["status"],
            "in_progress"
        );
    }
    #[test]
    fn plan_fallback_preserves_the_plan_markdown() {
        let (markdown, steps) = fallback_plan(
            Some("## Plan\n\n- Implement the change".into()),
            "A later agent message",
            "Original task description",
        );
        assert_eq!(markdown, "## Plan\n\n- Implement the change");
        assert_eq!(steps[0].step, markdown);

        let (markdown, steps) = fallback_plan(None, "Verify the implementation", "Task");
        assert_eq!(markdown, "Verify the implementation");
        assert_eq!(steps[0].step, markdown);
    }
    #[test]
    fn task_question_answers_keep_each_choice_scoped_to_its_question() {
        let ids = vec!["privacy".into(), "analytics".into()];
        let answers = json!({
            "privacy":{"answers":["Keep required cookies only"]},
            "analytics":{"answers":["Enable after opt-in"]}
        });
        assert_eq!(
            validated_task_answers(&ids, &answers).unwrap(),
            json!({"answers":answers})
        );
        let questions = vec![
            json!({"id":"privacy","question":"Privacy behavior?"}),
            json!({"id":"analytics","question":"Analytics behavior?"}),
        ];
        let summary = task_answer_summary(&questions, &answers);
        assert!(summary.contains("**Privacy behavior?**\n\nKeep required cookies only"));
        assert!(summary.contains("**Analytics behavior?**\n\nEnable after opt-in"));
        assert!(
            validated_task_answers(&ids, &json!({"privacy":{"answers":["Only one"]}})).is_err()
        );
    }
    #[test]
    fn live_user_message_keeps_client_id() {
        let item = json!({"id":"server-item","type":"userMessage","content":[{"type":"text","text":"Hello"}]});
        let message = codex_live_item_message(&item, "client-message").expect("user message");
        assert_eq!(message.id, "client-message");
        assert_eq!(message.content, "Hello");
    }
    #[test]
    fn recognizes_codex_thread_writer_conflicts() {
        assert!(is_codex_thread_writer_conflict(&AppError::Internal(
            "Codex: thread thread-a already has an active writer".into()
        )));
        assert!(is_codex_thread_writer_conflict(&AppError::Internal(
            "Codex: thread thread-a already has a live local writer".into()
        )));
        assert!(!is_codex_thread_writer_conflict(&AppError::Internal(
            "Codex app-server disconnected".into()
        )));
    }
    #[tokio::test]
    async fn newly_started_codex_thread_skips_resume() {
        let started = json!({
            "thread": {
                "id": "thread-a",
                "cwd": "/tmp/project",
                "model": "gpt-5.6-sol"
            }
        });
        let resume_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let resume_called_in_request = resume_called.clone();

        let opened = open_codex_thread_for_message(Some(started.clone()), move || async move {
            resume_called_in_request.store(true, Ordering::Relaxed);
            Err(AppError::Internal("resume should not be called".into()))
        })
        .await
        .expect("started thread");

        assert_eq!(opened, started);
        assert!(!resume_called.load(Ordering::Relaxed));
    }
    #[tokio::test]
    async fn stored_codex_thread_is_resumed() {
        let resumed = json!({"thread": {"id": "thread-a"}});
        let expected = resumed.clone();
        let resume_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let resume_called_in_request = resume_called.clone();

        let opened = open_codex_thread_for_message(None, move || async move {
            resume_called_in_request.store(true, Ordering::Relaxed);
            Ok(resumed)
        })
        .await
        .expect("resumed thread");

        assert_eq!(opened, expected);
        assert!(resume_called.load(Ordering::Relaxed));
    }
    #[test]
    fn codex_images_only_accept_supported_mime_types() {
        assert_eq!(codex_image_extension("image/png"), Some("png"));
        assert_eq!(codex_image_extension("image/jpeg"), Some("jpg"));
        assert_eq!(codex_image_extension("image/svg+xml"), None);
        assert_eq!(codex_image_extension("text/plain"), None);
    }
    #[test]
    fn codex_attachment_paths_are_confined_to_uploads() {
        let root = tempfile::tempdir().expect("temporary uploads directory");
        let id = format!("{}.png", Uuid::new_v4());
        std::fs::write(root.path().join(&id), b"image").expect("attachment fixture");
        assert_eq!(
            codex_attachment_path(root.path(), &id).expect("valid attachment"),
            root.path().join(&id)
        );
        assert!(codex_attachment_path(root.path(), "../attachment.png").is_err());
        assert!(codex_attachment_path(root.path(), "not-a-uuid.png").is_err());
    }
    #[test]
    fn codex_media_outside_the_workspace_requires_an_actual_attachment_reference() {
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let image = outside.path().join("image.png");
        let secret = outside.path().join("secret.txt");
        std::fs::write(&image, b"image").unwrap();
        std::fs::write(&secret, b"secret").unwrap();
        let thread = json!({"turns":[{"items":[{"type":"userMessage", "content":[{"type":"localImage", "path":image}]}]}]});
        assert_eq!(
            codex_file_path(workspace.path(), &thread, image.to_str().unwrap()).unwrap(),
            image.canonicalize().unwrap()
        );
        assert!(matches!(
            codex_file_path(workspace.path(), &thread, secret.to_str().unwrap()),
            Err(AppError::Forbidden)
        ));
        assert!(matches!(
            codex_file_path(workspace.path(), &json!({}), image.to_str().unwrap()),
            Err(AppError::Forbidden)
        ));
    }
    #[test]
    fn workspace_file_references_are_confined_and_accept_source_locations() {
        let workspace = tempfile::tempdir().expect("temporary workspace");
        let outside = tempfile::tempdir().expect("outside directory");
        let artifact = workspace.path().join("report.pdf");
        let secret = outside.path().join("secret.txt");
        std::fs::write(&artifact, b"report").expect("artifact fixture");
        std::fs::write(&secret, b"secret").expect("outside fixture");
        let canonical_artifact = artifact.canonicalize().expect("canonical artifact");

        assert_eq!(
            workspace_file_path(workspace.path(), "report.pdf").expect("relative artifact"),
            canonical_artifact
        );
        assert_eq!(
            workspace_file_path(workspace.path(), &format!("{}:12", artifact.display()))
                .expect("absolute artifact with line"),
            canonical_artifact
        );
        assert_eq!(
            workspace_file_path(workspace.path(), &format!("{}#L4-L8", artifact.display()))
                .expect("absolute artifact with line range"),
            canonical_artifact
        );
        assert!(matches!(
            workspace_file_path(workspace.path(), secret.to_str().expect("UTF-8 path")),
            Err(AppError::Forbidden)
        ));
        let traversal = format!(
            "../{}/secret.txt",
            outside
                .path()
                .file_name()
                .and_then(|name| name.to_str())
                .expect("outside directory name")
        );
        assert!(matches!(
            workspace_file_path(workspace.path(), &traversal),
            Err(AppError::Forbidden)
        ));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&secret, workspace.path().join("linked-secret.txt"))
                .expect("outside symlink fixture");
            assert!(matches!(
                workspace_file_path(workspace.path(), "linked-secret.txt"),
                Err(AppError::Forbidden)
            ));
        }
    }
    #[test]
    fn ip_allowlist_is_public_when_empty_and_always_accepts_localhost() {
        let empty = HashSet::new();
        assert!(peer_ip_allowed(
            &empty,
            Some("198.51.100.8".parse().unwrap())
        ));

        let allowed = HashSet::from(["192.0.2.10".parse().unwrap()]);
        assert!(peer_ip_allowed(
            &allowed,
            Some("192.0.2.10".parse().unwrap())
        ));
        assert!(peer_ip_allowed(
            &allowed,
            Some("127.0.0.1".parse().unwrap())
        ));
        assert!(!peer_ip_allowed(
            &allowed,
            Some("198.51.100.8".parse().unwrap())
        ));
        assert!(!peer_ip_allowed(&allowed, None));
    }
    #[test]
    fn public_listener_covers_the_desktop_local_port() {
        assert!(bind_covers(
            "0.0.0.0:4782".parse().unwrap(),
            "127.0.0.1:4782".parse().unwrap()
        ));
        assert!(bind_covers(
            "127.0.0.1:4782".parse().unwrap(),
            "127.0.0.1:4782".parse().unwrap()
        ));
        assert!(!bind_covers(
            "0.0.0.0:9000".parse().unwrap(),
            "127.0.0.1:4782".parse().unwrap()
        ));
    }
    #[tokio::test]
    async fn global_web_settings_default_and_round_trip() {
        let root = tempfile::tempdir().expect("temporary database directory");
        let db = Database::connect(&root.path().join("boosted.sqlite3"))
            .await
            .expect("database");
        let defaults = db.global_settings().await.expect("default settings");
        assert_eq!(defaults.web_port, 4782);
        assert!(defaults.web_ui_enabled);
        assert!(defaults.allowed_ips.is_empty());

        let saved = db
            .update_global_settings(&GlobalSettings {
                web_port: 9000,
                web_ui_enabled: false,
                allowed_ips: vec!["192.0.2.10".into()],
                updated_at: None,
            })
            .await
            .expect("saved settings");
        assert_eq!(saved.web_port, 9000);
        assert!(!saved.web_ui_enabled);
        assert_eq!(
            db.global_settings()
                .await
                .expect("reloaded settings")
                .allowed_ips,
            vec!["192.0.2.10"]
        );
    }
    #[tokio::test]
    async fn existing_sessions_are_migrated_to_never_expire() {
        let root = tempfile::tempdir().expect("temporary database directory");
        let database_path = root.path().join("boosted.sqlite3");
        let db = Database::connect(&database_path).await.expect("database");
        let user_id = Uuid::new_v4().to_string();
        let raw_token = "persisted-session-token";
        sqlx::query("INSERT INTO users(id,username,password_hash,role,must_change_password,disabled,created_at) VALUES(?,?,?,'member',0,0,?)")
            .bind(&user_id)
            .bind("persistent-user")
            .bind("unused-password-hash")
            .bind(Utc::now().to_rfc3339())
            .execute(&db.pool)
            .await
            .expect("user fixture");
        sqlx::query(
            "INSERT INTO sessions(id,user_id,token_hash,expires_at,created_at) VALUES(?,?,?,?,?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&user_id)
        .bind(token_hash(raw_token))
        .bind("2000-01-01T00:00:00Z")
        .bind(Utc::now().to_rfc3339())
        .execute(&db.pool)
        .await
        .expect("expired session fixture");
        db.pool.close().await;

        let db = Database::connect(&database_path)
            .await
            .expect("reopened database");
        let expires_at: String =
            sqlx::query_scalar("SELECT expires_at FROM sessions WHERE user_id=?")
                .bind(&user_id)
                .fetch_one(&db.pool)
                .await
                .expect("session expiry");
        assert_eq!(expires_at, auth::SESSION_NEVER_EXPIRES);
        let authenticated = db
            .auth_by_token_hash(&token_hash(raw_token))
            .await
            .expect("authentication")
            .expect("persistent session");
        assert_eq!(authenticated.id, user_id);
    }
    #[cfg(feature = "embedded-web")]
    #[tokio::test]
    async fn embedded_web_serves_the_spa_entrypoint() {
        let response = embedded_web_asset("/workspace/active".parse().unwrap()).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "text/html");
    }

    #[cfg(feature = "embedded-web")]
    #[tokio::test]
    async fn embedded_web_serves_installable_pwa_assets() {
        for (path, content_type) in [
            ("/manifest.webmanifest", "application/manifest+json"),
            ("/sw.js", "text/javascript"),
            ("/pwa-192x192.png", "image/png"),
        ] {
            let response = embedded_web_asset(path.parse().unwrap()).await;
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            assert_eq!(
                response.headers()[header::CONTENT_TYPE],
                content_type,
                "{path}"
            );
        }
    }
}
