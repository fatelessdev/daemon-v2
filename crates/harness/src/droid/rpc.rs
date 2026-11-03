//! Droid's stdio framing (`droid exec --input-format stream-jsonrpc
//! --output-format stream-jsonrpc`): newline-delimited JSON-RPC 2.0 in
//! Factory's envelope. Every frame also says what it is (`type`: request,
//! response or notification) and carries the legacy `factoryApiVersion`
//! (fixed at `1.0.0`) and the `factoryProtocolVersion` its sender speaks.
//! Ids are strings. Droid sends requests of its own on the same stream
//! (`droid.request_permission`, `droid.ask_user`, `droid.pick_options`) and
//! waits for their answers; everything else it reports arrives as a
//! `droid.session_notification`.
use crate::HarnessError;
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    sync::mpsc,
    task::JoinHandle,
};

/// The protocol release this driver speaks (Droid 1.0.0's
/// `FACTORY_PROTOCOL_VERSION`); Droid tolerates other releases.
pub(super) const PROTOCOL_VERSION: &str = "1.286.0";
/// The envelope's legacy version: the protocol requires exactly this value.
const LEGACY_API_VERSION: &str = "1.0.0";
/// Droid inlines whole tool outputs (a large `Read`) in one frame.
const MAX_FRAME: usize = 64 * 1024 * 1024;
const SESSION_NOTIFICATION: &str = "droid.session_notification";
/// JSON-RPC `ENTITY_NOT_FOUND`: the session to load does not exist.
const ENTITY_NOT_FOUND: i64 = -32004;
pub(super) const METHOD_NOT_FOUND: i64 = -32601;

fn envelope(kind: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "factoryApiVersion": LEGACY_API_VERSION,
        "factoryProtocolVersion": PROTOCOL_VERSION,
        "type": kind,
    })
}

/// A request in Factory's envelope.
pub(super) fn request_frame(id: &str, method: &str, params: Value) -> Value {
    let mut frame = envelope("request");
    frame["id"] = json!(id);
    frame["method"] = json!(method);
    frame["params"] = params;
    frame
}

#[derive(Clone)]
pub(super) struct Client {
    writer: mpsc::UnboundedSender<Value>,
    next_id: Arc<AtomicU64>,
    /// Set when the client speaks to Droid's daemon for one run
    /// ([`super::daemon_client`]): it turns the exec calls into the
    /// daemon's and routes their answers.
    scope: Option<Arc<super::daemon_client::Scope>>,
}

impl Client {
    /// A client on the daemon connection's writer, for one run's scope.
    pub(super) fn scoped(
        writer: mpsc::UnboundedSender<Value>,
        next_id: Arc<AtomicU64>,
        scope: Arc<super::daemon_client::Scope>,
    ) -> Self {
        Self {
            writer,
            next_id,
            scope: Some(scope),
        }
    }

    /// The daemon scope, when the run is on Droid's daemon.
    pub(super) fn scope(&self) -> Option<&Arc<super::daemon_client::Scope>> {
        self.scope.as_ref()
    }

    fn send(&self, frame: Value) -> Result<(), HarnessError> {
        self.writer
            .send(frame)
            .map_err(|_| HarnessError::Protocol("Droid stdin closed".into()))
    }

    /// Send `method`; returns the id its response will answer.
    pub fn request(&self, method: &str, params: Value) -> Result<String, HarnessError> {
        let id = format!("zeron-{}", self.next_id.fetch_add(1, Ordering::Relaxed));
        let mut frame = request_frame(&id, method, params);
        if let Some(scope) = &self.scope {
            scope.outgoing(&mut frame)?;
        }
        self.send(frame)?;
        Ok(id)
    }

    /// Answer one of Droid's requests.
    pub fn reply(&self, id: &str, mut result: Value) -> Result<(), HarnessError> {
        if let Some(scope) = &self.scope {
            scope.answering(id, &mut result);
        }
        let mut frame = envelope("response");
        frame["id"] = json!(id);
        frame["result"] = result;
        self.send(frame)
    }

    /// Refuse a request this driver does not serve, so Droid never waits on it.
    pub fn reply_unknown(&self, id: &str, method: &str) -> Result<(), HarnessError> {
        let mut frame = envelope("response");
        frame["id"] = json!(id);
        frame["error"] = json!({
            "code": METHOD_NOT_FOUND,
            "message": format!("method not found: {method}"),
        });
        self.send(frame)
    }
}

/// One decoded inbound frame.
#[derive(Debug)]
pub(super) enum Inbound {
    /// A response to one of our requests.
    Response {
        id: String,
        result: Result<Value, Failure>,
    },
    /// Droid asking us something; it waits for the answer.
    Request {
        id: String,
        method: String,
        params: Value,
    },
    /// A session notification. `session` is the session it names, absent on
    /// some (streamed tool calls carry none).
    Notification {
        session: Option<String>,
        notification: Value,
    },
}

/// A JSON-RPC error Droid answered with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Failure {
    pub code: i64,
    pub message: String,
}

impl Failure {
    pub fn not_found(&self) -> bool {
        self.code == ENTITY_NOT_FOUND
    }
}

pub(super) struct Transport {
    pub client: Client,
    pub incoming: mpsc::Receiver<Result<Inbound, HarnessError>>,
    reader: JoinHandle<()>,
    writer: JoinHandle<()>,
}

impl Drop for Transport {
    fn drop(&mut self) {
        self.reader.abort();
        self.writer.abort();
    }
}

impl Transport {
    pub fn new(
        input: impl AsyncWrite + Unpin + Send + 'static,
        output: impl AsyncRead + Unpin + Send + 'static,
    ) -> Self {
        let (writer_tx, mut writer_rx) = mpsc::unbounded_channel::<Value>();
        let (tx, incoming) = mpsc::channel(512);
        let errors = tx.clone();
        let writer = tokio::spawn(async move {
            let mut input = input;
            while let Some(frame) = writer_rx.recv().await {
                let mut bytes = serde_json::to_vec(&frame).expect("JSON value");
                bytes.push(b'\n');
                let result = async {
                    input.write_all(&bytes).await?;
                    input.flush().await
                }
                .await;
                if let Err(e) = result {
                    let _ = errors.send(Err(e.into())).await;
                    break;
                }
            }
        });
        let reader = tokio::spawn(async move {
            let mut reader = BufReader::new(output);
            let mut bytes = Vec::new();
            loop {
                // fill_buf bounds allocation before a noisy peer sends LF.
                let chunk = match reader.fill_buf().await {
                    Ok([]) => {
                        let _ = tx
                            .send(Err(HarnessError::Protocol("Droid stdout closed".into())))
                            .await;
                        break;
                    }
                    Ok(chunk) => chunk,
                    Err(e) => {
                        let _ = tx.send(Err(e.into())).await;
                        break;
                    }
                };
                let count = chunk
                    .iter()
                    .position(|b| *b == b'\n')
                    .map_or(chunk.len(), |i| i + 1);
                if bytes.len() + count > MAX_FRAME {
                    let _ = tx
                        .send(Err(HarnessError::Protocol(
                            "Droid frame exceeds 64 MiB".into(),
                        )))
                        .await;
                    break;
                }
                bytes.extend_from_slice(&chunk[..count]);
                reader.consume(count);
                if bytes.last() != Some(&b'\n') {
                    continue;
                }
                if !bytes.iter().all(u8::is_ascii_whitespace) {
                    // A stray non-UTF-8 byte (raw tool output echoed into a
                    // frame) costs that character, never the session.
                    let text = String::from_utf8_lossy(&bytes);
                    match serde_json::from_str::<Value>(&text) {
                        Ok(frame) => match decode(frame) {
                            Ok(Some(frame)) => {
                                if tx.send(Ok(frame)).await.is_err() {
                                    break;
                                }
                            }
                            Ok(None) => {}
                            Err(error) => {
                                let _ = tx.send(Err(error)).await;
                                break;
                            }
                        },
                        // A line a dependency printed to stdout is not the
                        // protocol: skip it rather than end the session.
                        Err(error) => tracing::warn!(
                            target: "zeron_harness::droid",
                            %error,
                            "skipped a non-JSON line on Droid's stdout"
                        ),
                    }
                }
                bytes.clear();
            }
        });
        Self {
            client: Client {
                writer: writer_tx,
                next_id: Arc::new(AtomicU64::new(1)),
                scope: None,
            },
            incoming,
            reader,
            writer,
        }
    }
}

/// `None` for a frame this driver has no use for (a notification method
/// other than session notifications).
fn decode(frame: Value) -> Result<Option<Inbound>, HarnessError> {
    if frame["jsonrpc"] != "2.0" {
        return Err(HarnessError::Protocol(
            "Droid sent a frame that is not JSON-RPC 2.0".into(),
        ));
    }
    let id = || frame["id"].as_str().map(str::to_owned);
    Ok(match frame["type"].as_str() {
        Some("response") => {
            let id = id().ok_or_else(|| {
                HarnessError::Protocol("Droid response has no usable id".into())
            })?;
            // A failure may carry a result too; the error decides.
            let result = match frame.get("error").filter(|e| !e.is_null()) {
                Some(error) => Err(Failure {
                    code: error["code"].as_i64().unwrap_or(0),
                    message: error["message"]
                        .as_str()
                        .unwrap_or("request failed")
                        .into(),
                }),
                None => Ok(frame.get("result").cloned().unwrap_or(Value::Null)),
            };
            Some(Inbound::Response { id, result })
        }
        Some("request") => Some(Inbound::Request {
            id: id().ok_or_else(|| {
                HarnessError::Protocol("Droid request has no usable id".into())
            })?,
            method: frame["method"].as_str().unwrap_or_default().into(),
            params: frame.get("params").cloned().unwrap_or(Value::Null),
        }),
        Some("notification") if frame["method"] == SESSION_NOTIFICATION => {
            let params = &frame["params"];
            Some(Inbound::Notification {
                session: params["sessionId"].as_str().map(str::to_owned),
                notification: params["notification"].clone(),
            })
        }
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn frames_carry_the_envelope_and_decode_by_type() {
        let (host, peer) = tokio::io::duplex(8192);
        let (read, write) = tokio::io::split(host);
        let (peer_read, mut peer_write) = tokio::io::split(peer);
        let mut transport = Transport::new(write, read);
        let first = transport
            .client
            .request("droid.list_models", json!({}))
            .unwrap();
        let second = transport
            .client
            .request("droid.interrupt_session", json!({}))
            .unwrap();
        assert_ne!(first, second);
        transport
            .client
            .reply("perm-1", json!({"selectedOption":"cancel"}))
            .unwrap();
        let mut lines = BufReader::new(peer_read).lines();
        let request: Value =
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(request["type"], "request");
        assert_eq!(request["id"], first.as_str());
        assert_eq!(request["factoryApiVersion"], "1.0.0");
        assert_eq!(request["factoryProtocolVersion"], PROTOCOL_VERSION);
        assert_eq!(request["method"], "droid.list_models");
        lines.next_line().await.unwrap();
        let reply: Value =
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(reply["type"], "response");
        assert_eq!(reply["id"], "perm-1");
        assert_eq!(reply["result"]["selectedOption"], "cancel");

        let envelope = r#""jsonrpc":"2.0","factoryApiVersion":"1.0.0""#;
        for frame in [
            format!(r#"{{{envelope},"type":"response","id":"{first}","result":null}}"#),
            "console noise from a dependency".to_owned(),
            format!(
                r#"{{{envelope},"type":"response","id":"{second}","error":{{"code":-32004,"message":"Session not found"}}}}"#
            ),
            format!(
                r#"{{{envelope},"type":"request","id":"p1","method":"droid.ask_user","params":{{"questions":[]}}}}"#
            ),
            format!(
                r#"{{{envelope},"type":"notification","method":"droid.other","params":{{}}}}"#
            ),
            format!(
                r#"{{{envelope},"type":"notification","method":"droid.session_notification","params":{{"sessionId":"s","notification":{{"type":"assistant_text_delta","textDelta":"ñ"}}}}}}"#
            ),
        ] {
            peer_write
                .write_all(format!("{frame}\r\n").as_bytes())
                .await
                .unwrap();
        }
        assert!(matches!(
            transport.incoming.recv().await.unwrap().unwrap(),
            Inbound::Response { id, result: Ok(Value::Null) } if id == first
        ));
        assert!(matches!(
            transport.incoming.recv().await.unwrap().unwrap(),
            Inbound::Response { result: Err(failure), .. } if failure.not_found()
        ));
        assert!(matches!(
            transport.incoming.recv().await.unwrap().unwrap(),
            Inbound::Request { method, .. } if method == "droid.ask_user"
        ));
        assert!(matches!(
            transport.incoming.recv().await.unwrap().unwrap(),
            Inbound::Notification { session: Some(s), notification }
                if s == "s" && notification["textDelta"] == "ñ"
        ));
    }
}
