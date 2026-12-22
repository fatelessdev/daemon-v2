//! Daemon: an Antigravity chat rewound through the engine
//! (`AntigravityRewindPoints`, `RewindAntigravityChat`;
//! crates/engine/src/antigravity_rewind.rs), against the real Antigravity
//! server with the local sign-in copied into a scratch `GEMINI_HOME`.
//!
//! Three turns tell it ALPHA-1, BRAVO-2 and CHARLIE-3; the chat is rewound
//! to just before the third; the new chat asks for the code words. Passes
//! when it names ALPHA-1 and BRAVO-2 but not CHARLIE-3, the conversation
//! kept its id, a backup was left, and Antigravity's own record of that
//! last model call shows cached input tokens (`gen_metadata` field 1.4.5).
//!
//!   cargo test -p zeron-engine --test antigravity_rewind_live -- --ignored --nocapture
//!
//! `AGY_ACP_BIN` names the server; else Daemon's installed one.
#![cfg(unix)]

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use zeron_doc::{MessagePart, MessageRole, MessageStatus, SessionCommandPayload, SessionMessageEntry};
use zeron_engine::{EngineCore, HarnessRegistry};
use zeron_harness::AcpHarness;
use zeron_proto::{AccessMode, HarnessId, ReasoningLevel, RunRequest, SandboxLevel};
use zeron_rpc::methods;

const CHAT: &str = "chat-agy-rewind";
const REWOUND: &str = "chat-agy-rewound";
const DEVICE: &str = "dev-agy-rewind";
const MODEL: &str = "gemini-4-carbon";

fn antigravity_binary() -> PathBuf {
    if let Ok(path) = std::env::var("AGY_ACP_BIN") {
        return PathBuf::from(path);
    }
    let home = PathBuf::from(std::env::var("HOME").expect("HOME set"));
    let installed = ["~/.daemon", "~/.zeron"]
        .iter()
        .map(|d| home.join(&d[2..]).join("adapters/antigravity-acp"))
        .filter_map(|root| std::fs::read_dir(root).ok())
        .flatten()
        .flatten()
        .map(|version| version.path().join("antigravity"))
        .filter(|p| p.is_file())
        .max_by_key(|p| p.metadata().and_then(|m| m.modified()).ok());
    installed.expect("no Antigravity server under ~/.daemon or ~/.zeron adapters; set AGY_ACP_BIN")
}

/// A scratch `GEMINI_HOME` with the local sign-in, so the person's own
/// conversations are never touched.
fn isolated_gemini_home(tmp: &Path) -> PathBuf {
    let src = PathBuf::from(std::env::var("HOME").unwrap()).join(".gemini/antigravity-acp");
    let home = tmp.join("gemini-home");
    let dst = home.join("antigravity-acp");
    std::fs::create_dir_all(&dst).unwrap();
    let mut copied = 0;
    for file in ["antigravity-oauth-token", "acp_token.json", "settings.json", "oauth_creds.json", "google_accounts.json"] {
        if src.join(file).exists() {
            std::fs::copy(src.join(file), dst.join(file)).unwrap();
            copied += 1;
        }
    }
    assert!(copied > 0, "no Antigravity sign-in under {}", src.display());
    home
}

fn request(cwd: &Path, gemini_home: &Path, prompt: &str) -> RunRequest {
    let mut env = std::collections::BTreeMap::new();
    env.insert("GEMINI_HOME".into(), gemini_home.display().to_string());
    RunRequest {
        mcp: None,
        prompt: prompt.into(),
        harness: Some(HarnessId::Antigravity),
        model: Some(MODEL.into()),
        reasoning: Some(ReasoningLevel::Low),
        model_options: Default::default(),
        cwd: cwd.display().to_string(),
        sandbox: SandboxLevel::DangerFullAccess,
        auto_approve: true,
        access: AccessMode::FullAccess,
        plan: false,
        code_mode: false,
        zeron_mcp_only: false,
        attachments: Vec::new(),
        worktree: None,
        resume: None,
        env,
        extra_mcp: Vec::new(),
        system_instructions: None,
        disable_native_subagents: false,
    }
}

fn entries(core: &EngineCore, chat: &str) -> Vec<SessionMessageEntry> {
    core.doc_host.open(chat).ok().and_then(|h| h.doc().read_entries().ok()).unwrap_or_default()
}

fn text(entry: &SessionMessageEntry) -> String {
    entry.parts.iter().filter_map(|p| match p {
        MessagePart::Text { text, .. } => Some(text.as_str()),
        _ => None,
    }).collect()
}

/// One turn of chat `chat`: the person's message recorded as a client
/// records it, the run queued, its reply's words once complete.
async fn turn(core: &EngineCore, chat: &str, id: &str, prompt: &str, cwd: &Path, home: &Path) -> String {
    let done = |core: &EngineCore| entries(core, chat).iter().filter(|e| e.role == MessageRole::Assistant && e.status == Some(MessageStatus::Complete)).count();
    let before = done(core);
    let doc = core.doc_host.open(chat).unwrap();
    if !doc.doc().read_entries().unwrap().iter().any(|e| e.id == id) {
        doc.doc()
            .push_message(&SessionMessageEntry {
                id: id.into(),
                role: MessageRole::User,
                parts: vec![MessagePart::Text { id: format!("{id}-text"), text: prompt.into() }],
                created_at: chrono::Utc::now().timestamp_millis(),
                device_id: DEVICE.into(),
                status: Some(MessageStatus::Complete),
                continuation_of: None,
                duration_ms: None,
            })
            .unwrap();
    }
    core.doc_host
        .queue_command(chat, SessionCommandPayload::Run { request: request(cwd, home, prompt), message_id: id.into() })
        .unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(180);
    while done(core) <= before {
        assert!(tokio::time::Instant::now() < deadline, "no reply in 180s to {prompt:?}: {:#?}", entries(core, chat));
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // (The turn's run settles before the next is queued.)
    while core.sessions.turn_in_flight(chat) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    entries(core, chat).iter().rev().find(|e| e.role == MessageRole::Assistant).map(text).unwrap_or_default()
}

/// The cached input tokens of the conversation's newest model call
/// (`gen_metadata` field 1.4.5, beside 1.4.2's uncached input).
fn last_call_cached(file: &Path) -> u64 {
    let conn = rusqlite::Connection::open(file).unwrap();
    let data: Vec<u8> = conn.query_row("select data from gen_metadata order by idx desc limit 1", [], |r| r.get(0)).unwrap();
    let one = field(&data, 1).expect("gen_metadata 1");
    let four = field(one, 4).expect("gen_metadata 1.4");
    varint_of(four, 5).unwrap_or(0)
}

fn fields(msg: &[u8]) -> Vec<(u64, Result<u64, &[u8]>)> {
    let (mut at, mut out) = (0, Vec::new());
    let varint = |at: &mut usize| -> Option<u64> {
        let mut v = 0u64;
        for shift in (0..64).step_by(7) {
            let b = *msg.get(*at)?;
            *at += 1;
            v |= u64::from(b & 0x7f) << shift;
            if b < 0x80 {
                return Some(v);
            }
        }
        None
    };
    while let Some(key) = varint(&mut at) {
        match key & 7 {
            0 => match varint(&mut at) {
                Some(v) => out.push((key >> 3, Ok(v))),
                None => break,
            },
            2 => {
                let Some(n) = varint(&mut at) else { break };
                let Some(b) = msg.get(at..at + n as usize) else { break };
                at += n as usize;
                out.push((key >> 3, Err(b)));
            }
            1 => at += 8,
            5 => at += 4,
            _ => break,
        }
    }
    out
}
fn field(msg: &[u8], n: u64) -> Option<&[u8]> {
    fields(msg).into_iter().find_map(|(f, v)| v.err().filter(|_| f == n))
}
fn varint_of(msg: &[u8], n: u64) -> Option<u64> {
    fields(msg).into_iter().find_map(|(f, v)| v.ok().filter(|_| f == n))
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "live: the real Antigravity server and the local sign-in"]
async fn an_antigravity_chat_rewinds_in_place_and_keeps_the_cache() {
    let bin = antigravity_binary();
    let tmp = tempfile::tempdir().unwrap();
    let home = isolated_gemini_home(tmp.path());
    let cwd = tmp.path().join("workspace");
    let data = tmp.path().join("data");
    std::fs::create_dir_all(&cwd).unwrap();
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("device-id"), DEVICE).unwrap();
    // (The engine finds the conversation under GEMINI_HOME, as the run does.)
    unsafe { std::env::set_var("GEMINI_HOME", &home) };

    let registry = HarnessRegistry::new();
    registry.register(Arc::new(AcpHarness::antigravity().with_executable(&bin)));
    let core = EngineCore::assemble(&data, Arc::new(registry), HarnessId::Antigravity, None).unwrap();
    core.workspace.create_space("space", &core.device_id, &cwd.display().to_string(), None, false).unwrap();
    core.workspace.create_chat(CHAT, Some("space"), None, None, None).unwrap();
    core.workspace.rename_chat(CHAT, "Rewind live").unwrap();
    let mut chat = core.workspace.chat(CHAT).unwrap().unwrap();
    chat.config = Some(zeron_proto::ChatConfig {
        harness: HarnessId::Antigravity,
        model: Some(MODEL.into()),
        reasoning: Some(ReasoningLevel::Low),
        model_options: Default::default(),
        unrecognized_reasoning: None,
        unrecognized_sandbox: None,
        sandbox: SandboxLevel::DangerFullAccess,
        access: AccessMode::FullAccess,
        plan: false,
    });
    core.workspace.import_chat_row(&chat).unwrap();

    let words = ["ALPHA-1", "BRAVO-2", "CHARLIE-3"];
    for (n, word) in words.iter().enumerate() {
        let said = turn(&core, CHAT, &format!("msg-{}", n + 1), &format!("Memory test: remember the code word {word}. Do not call tools. Reply with only: OK"), &cwd, &home).await;
        eprintln!("turn {}: {said:?}", n + 1);
    }
    let session = core.workspace.chat(CHAT).unwrap().unwrap().harness_session_id.expect("Antigravity's session saved");
    eprintln!("session {session}");

    let client = zeron_rpc::memory_client(core.rpc_service());
    let points: serde_json::Value = client.call(methods::ANTIGRAVITY_REWIND_POINTS, serde_json::json!({ "chatId": CHAT })).await.unwrap();
    let ids: Vec<&str> = points.as_array().unwrap().iter().map(|p| p["messageId"].as_str().unwrap()).collect();
    assert_eq!(ids, ["msg-3", "msg-2", "msg-1"], "each message found in Antigravity's conversation, newest first: {points}");

    let rewound: zeron_proto::Chat = client
        .call_as(methods::REWIND_ANTIGRAVITY_CHAT, serde_json::json!({ "chatId": CHAT, "newChatId": REWOUND, "messageId": "msg-3" }))
        .await
        .unwrap();
    assert_eq!(rewound.harness_session_id.as_deref(), Some(session.as_str()), "the same conversation, for the cache");
    assert_eq!(rewound.title.as_deref(), Some("Rewind live"));
    let kept: Vec<String> = entries(&core, REWOUND).iter().map(|e| e.id.clone()).collect();
    assert_eq!(kept.iter().filter(|id| id.starts_with("msg-")).collect::<Vec<_>>(), ["msg-1", "msg-2"], "{kept:?}");
    let conversations = home.join("antigravity-acp/conversations");
    let file = conversations.join(format!("{session}.db"));
    let backups: Vec<_> = std::fs::read_dir(&conversations).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().contains(".db.before-rewind-")).collect();
    assert_eq!(backups.len(), 1, "one backup beside the conversation");

    let answer = turn(&core, REWOUND, "msg-4", "List every code word I asked you to remember in this conversation. Do not call tools. Reply with only the code words.", &cwd, &home).await;
    let cached = last_call_cached(&file);
    eprintln!("reply {answer:?}, cached input tokens {cached}");
    assert!(answer.contains("ALPHA-1") && answer.contains("BRAVO-2"), "remembers what came before: {answer:?}");
    assert!(!answer.contains("CHARLIE-3"), "forgot what was rewound: {answer:?}");
    assert!(cached > 0, "the prompt cache held");
}
