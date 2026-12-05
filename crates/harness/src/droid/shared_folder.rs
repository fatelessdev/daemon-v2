//! A workstream's shared folder, read the way the Factory desktop app reads
//! it: straight from the Context API (`/api/context`), which Droid's daemon
//! serves on this computer (deviation 79). The listing is the desktop app's
//! `HNo` (pages of `wAo` = 100, binary documents included through `kinds`
//! with a fallback to text alone when the server refuses it, capped at
//! `o8o` = 500 for the Files tab); a file's bytes are its `QNo` (every part
//! in order, checked against the recorded size and SHA-256). Adding a file is
//! `Sau`'s: a text document in one request, a binary one as a file sent in
//! parts and then committed through its document (cancelled when that fails).
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::daemon_client;
use crate::HarnessError;

/// The token Droid's daemon accepts for its Context API.
const TOKEN: &str = daemon_client::AIRGAPPED_TOKEN;
/// `wAo`: one page of documents.
const PAGE: usize = 100;
/// `o8o`: the most documents the Files tab lists.
pub const FILES_TAB_CAP: usize = 500;

/// A binary document's file (`ContextFileMetadataSchema`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedBinary {
    pub file_id: String,
    pub content_type: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub part_count: u32,
}

/// A document's metadata (`ContextDocumentMetadataSchema`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedDocument {
    pub id: String,
    pub path: String,
    pub version: String,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub retired_at: Option<String>,
    #[serde(default)]
    pub file: Option<SharedBinary>,
}

/// The listing the Files tab shows.
#[derive(Debug, Clone, PartialEq, Eq, Default, serde::Serialize, Deserialize)]
pub struct SharedListing {
    pub documents: Vec<SharedDocument>,
    /// More documents exist than the cap (`truncated`): "Showing the first
    /// {{count}} files".
    pub truncated: bool,
}

/// A document read whole.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SharedContents {
    Text(String),
    Bytes { content_type: String, bytes: Vec<u8> },
}

/// Why the shared folder couldn't be read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SharedFolderError {
    /// No document there (404).
    NotFound,
    /// The server refused the request as malformed (400).
    BadRequest(String),
    /// Anything else, in the server's words where it gave some.
    Failed(String),
}

impl From<SharedFolderError> for HarnessError {
    fn from(error: SharedFolderError) -> Self {
        match error {
            SharedFolderError::NotFound => HarnessError::Protocol("Not found".into()),
            SharedFolderError::BadRequest(why) | SharedFolderError::Failed(why) => HarnessError::Protocol(why),
        }
    }
}

/// A write the server refused (`ContextErrorResponseSchema`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, serde::Serialize)]
pub struct SharedRefusal {
    pub status: u16,
    #[serde(default)]
    pub code: Option<String>,
}

/// The document a write replaces.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedReplace {
    pub document_id: String,
    pub expected_version: String,
}

/// A folder's download (`GV`): text compressed, binaries stored as they are
/// (`Q`, R:897505).
pub fn zip_files(files: Vec<(String, Vec<u8>, bool)>) -> Result<Vec<u8>, String> {
    use std::io::Write as _;
    use zip::write::SimpleFileOptions;
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for (path, bytes, compress) in files {
        let method = if compress { zip::CompressionMethod::Deflated } else { zip::CompressionMethod::Stored };
        let options = SimpleFileOptions::default().compression_method(method).large_file(bytes.len() > u32::MAX as usize);
        zip.start_file(path, options).map_err(|e| e.to_string())?;
        zip.write_all(&bytes).map_err(|e| e.to_string())?;
    }
    Ok(zip.finish().map_err(|e| e.to_string())?.into_inner())
}

/// The Context API on this computer's Droid daemon.
#[derive(Debug, Clone)]
pub struct SharedFolder {
    base: String,
    http: reqwest::Client,
}

impl SharedFolder {
    /// The daemon Daemon talks to.
    pub fn local() -> Self {
        Self::on(daemon_client::port(&Default::default()))
    }

    /// The daemon on `port`.
    pub fn on(port: u16) -> Self {
        // A daemon that stops answering ends the call, as the desktop app's
        // HTTP client gives up after 30 s.
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .unwrap_or_default();
        Self { base: format!("http://127.0.0.1:{port}/api/context"), http }
    }

    async fn get(&self, path: &str, query: &[(&str, String)]) -> Result<reqwest::Response, SharedFolderError> {
        let response = self
            .http
            .get(format!("{}{}", self.base, path))
            .bearer_auth(TOKEN)
            .query(query)
            .send()
            .await
            .map_err(|e| SharedFolderError::Failed(e.to_string()))?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Err(SharedFolderError::NotFound);
        }
        if !response.status().is_success() {
            let status = response.status();
            let body: Value = response.json().await.unwrap_or_default();
            let detail = body["detail"].as_str().map(str::to_owned).unwrap_or_else(|| status.to_string());
            return Err(if status == reqwest::StatusCode::BAD_REQUEST {
                SharedFolderError::BadRequest(detail)
            } else {
                SharedFolderError::Failed(detail)
            });
        }
        Ok(response)
    }

    async fn json<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        query: &[(&str, String)],
    ) -> Result<T, SharedFolderError> {
        self.get(path, query).await?.json().await.map_err(|e| SharedFolderError::Failed(e.to_string()))
    }

    /// The space's live documents, text and binary, up to `cap`.
    pub async fn list(&self, space_id: &str, cap: usize) -> Result<SharedListing, SharedFolderError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Page {
            items: Vec<Value>,
            next_cursor: Option<String>,
        }
        let path = format!("/spaces/{space_id}/documents");
        let mut documents = Vec::new();
        let mut cursor: Option<String> = None;
        let mut text_only = false;
        loop {
            let mut query = vec![("limit", PAGE.min(cap - documents.len()).to_string())];
            if let Some(cursor) = &cursor {
                query.push(("cursor", cursor.clone()));
            }
            if !text_only {
                query.push(("kinds", "text,binary".into()));
            }
            let page: Page = match self.json(&path, &query).await {
                Ok(page) => page,
                // An older server refuses `kinds`: list text alone (`HNo`).
                Err(SharedFolderError::BadRequest(_)) if cursor.is_none() && !text_only => {
                    text_only = true;
                    continue;
                }
                Err(error) => return Err(error),
            };
            let empty = page.items.is_empty();
            // Entries the protocol can't read are left out (`filterInvalidArrayEntries`).
            documents.extend(page.items.into_iter().filter_map(|item| serde_json::from_value(item).ok()));
            cursor = page.next_cursor;
            if empty || cursor.is_none() || documents.len() >= cap {
                break;
            }
        }
        Ok(SharedListing { documents, truncated: cursor.is_some() })
    }

    /// One document with its contents: its body, or a binary's bytes.
    pub async fn read(
        &self,
        space_id: &str,
        document_id: &str,
    ) -> Result<(SharedDocument, SharedContents), SharedFolderError> {
        let body: Value = self.json(&format!("/spaces/{space_id}/documents/{document_id}"), &[]).await?;
        let document: SharedDocument =
            serde_json::from_value(body.clone()).map_err(|e| SharedFolderError::Failed(e.to_string()))?;
        let contents = match &document.file {
            None => SharedContents::Text(body["body"].as_str().unwrap_or_default().to_owned()),
            Some(file) => SharedContents::Bytes {
                content_type: file.content_type.clone(),
                bytes: self.file_bytes(space_id, file).await?,
            },
        };
        Ok((document, contents))
    }

    /// The live document at `path`, when there is one (`a`, `by-path`).
    pub async fn find(&self, space_id: &str, path: &str) -> Result<Option<SharedDocument>, SharedFolderError> {
        match self.json(&format!("/spaces/{space_id}/documents/by-path"), &[("path", path.to_owned())]).await {
            Ok(document) => Ok(Some(document)),
            Err(SharedFolderError::NotFound) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn write(&self, request: reqwest::RequestBuilder) -> Result<reqwest::Response, SharedRefusal> {
        let response = request
            .bearer_auth(TOKEN)
            .send()
            .await
            .map_err(|_| SharedRefusal { status: 0, code: None })?;
        if response.status().is_success() {
            return Ok(response);
        }
        let status = response.status().as_u16();
        let body: Value = response.json().await.unwrap_or_default();
        Err(SharedRefusal { status, code: body["code"].as_str().map(str::to_owned) })
    }

    /// Create the document at `path`, or replace `replace` (`s`, `r`).
    async fn commit(
        &self,
        space_id: &str,
        path: &str,
        mut content: Value,
        replace: Option<&SharedReplace>,
    ) -> Result<(), SharedRefusal> {
        let request = match replace {
            None => {
                content["path"] = Value::String(path.to_owned());
                self.http.post(format!("{}/spaces/{space_id}/documents", self.base))
            }
            Some(replace) => {
                content["expectedVersion"] = Value::String(replace.expected_version.clone());
                self.http.put(format!("{}/spaces/{space_id}/documents/{}", self.base, replace.document_id))
            }
        };
        self.write(request.json(&content)).await.map(|_| ())
    }

    /// Add a text file (`ve`).
    pub async fn add_text(
        &self,
        space_id: &str,
        path: &str,
        body: &str,
        replace: Option<&SharedReplace>,
    ) -> Result<(), SharedRefusal> {
        self.commit(space_id, path, serde_json::json!({ "body": body }), replace).await
    }

    /// Add a binary file (`pe`): start it, send its parts, commit it; a file
    /// that doesn't commit is cancelled.
    pub async fn add_binary(
        &self,
        space_id: &str,
        path: &str,
        content_type: &str,
        bytes: Vec<u8>,
        replace: Option<&SharedReplace>,
    ) -> Result<(), SharedRefusal> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Upload {
            file_id: String,
            part_size_bytes: usize,
        }
        let sha256 = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect::<String>();
        let files = format!("{}/spaces/{space_id}/files", self.base);
        let start = self.http.post(&files).json(&serde_json::json!({
            "contentType": content_type,
            "sizeBytes": bytes.len(),
            "sha256": sha256,
        }));
        let upload: Upload = self
            .write(start)
            .await?
            .json()
            .await
            .map_err(|_| SharedRefusal { status: 0, code: None })?;
        let file = format!("{files}/{}", upload.file_id);
        let sent = async {
            for (index, part) in bytes.chunks(upload.part_size_bytes.max(1)).enumerate() {
                self.write(self.http.put(format!("{file}/parts/{index}")).body(part.to_vec())).await?;
            }
            self.commit(space_id, path, serde_json::json!({ "fileId": upload.file_id }), replace).await
        }
        .await;
        if sent.is_err()
            && let Err(refusal) = self.write(self.http.delete(&file)).await
        {
            tracing::warn!(?refusal, "a pending shared-file upload could not be cancelled");
        }
        sent
    }

    /// `QNo`: every part in order, then the recorded size and hash.
    async fn file_bytes(&self, space_id: &str, file: &SharedBinary) -> Result<Vec<u8>, SharedFolderError> {
        let mismatch = || SharedFolderError::Failed("A shared file does not match its recorded size and hash".into());
        let mut bytes = Vec::with_capacity(file.size_bytes as usize);
        for part in 0..file.part_count {
            let chunk = self
                .get(&format!("/spaces/{space_id}/files/{}/parts/{part}", file.file_id), &[])
                .await?
                .bytes()
                .await
                .map_err(|e| SharedFolderError::Failed(e.to_string()))?;
            if bytes.len() + chunk.len() > file.size_bytes as usize {
                return Err(mismatch());
            }
            bytes.extend_from_slice(&chunk);
        }
        let hash = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect::<String>();
        if bytes.len() as u64 != file.size_bytes || hash != file.sha256 {
            return Err(mismatch());
        }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_zip_holds_each_file_under_its_path() {
        let bytes = zip_files(vec![
            ("a/b.md".to_owned(), b"hello hello hello".to_vec(), true),
            ("c.png".to_owned(), vec![1, 2, 3], false),
        ])
        .unwrap();
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        assert_eq!(zip.len(), 2);
        let mut read = |name: &str| {
            let mut out = Vec::new();
            std::io::Read::read_to_end(&mut zip.by_name(name).unwrap(), &mut out).unwrap();
            out
        };
        assert_eq!(read("a/b.md"), b"hello hello hello");
        assert_eq!(read("c.png"), [1, 2, 3]);
    }

    /// Against a real `droid daemon` (`DROID_LIVE_PORT`): a file joins, shows,
    /// reads back, is refused when it's there, and is replaced by version.
    #[tokio::test]
    #[ignore = "needs a running droid daemon"]
    async fn the_real_daemon_takes_files() {
        let port: u16 = std::env::var("DROID_LIVE_PORT").unwrap().parse().unwrap();
        let folder = SharedFolder::on(port);
        let http = reqwest::Client::new();
        let space: Value = http
            .post(format!("http://127.0.0.1:{port}/api/context/spaces"))
            .bearer_auth(TOKEN)
            .json(&serde_json::json!({"name": "live check", "accessScope": "organization"}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let space = space["id"].as_str().expect("a space id").to_owned();

        folder.add_text(&space, "docs/a.md", "# one", None).await.unwrap();
        let taken = folder.add_text(&space, "docs/a.md", "# two", None).await.unwrap_err();
        assert_eq!(taken.code.as_deref(), Some("path_exists"));

        let found = folder.find(&space, "docs/a.md").await.unwrap().expect("found by path");
        assert_eq!(folder.find(&space, "docs/none.md").await.unwrap(), None);
        let replace = SharedReplace { document_id: found.id.clone(), expected_version: found.version.clone() };
        folder.add_text(&space, "docs/a.md", "# two", Some(&replace)).await.unwrap();
        let stale = folder.add_text(&space, "docs/a.md", "# three", Some(&replace)).await.unwrap_err();
        assert_eq!(stale.code.as_deref(), Some("revision_conflict"));
        let (_, read) = folder.read(&space, &found.id).await.unwrap();
        assert_eq!(read, SharedContents::Text("# two".into()));

        // A binary crosses in parts, large enough to need more than one.
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.resize(5 * 1024 * 1024 + 17, 7);
        folder.add_binary(&space, "shots/a.png", "image/png", png.clone(), None).await.unwrap();
        let wrong = folder.add_binary(&space, "shots/a.jpg", "image/png", png.clone(), None).await.unwrap_err();
        assert_eq!(wrong.code.as_deref(), Some("file_extension_mismatch"));

        let listing = folder.list(&space, FILES_TAB_CAP).await.unwrap();
        let paths: Vec<&str> = listing.documents.iter().map(|d| d.path.as_str()).collect();
        assert!(paths.contains(&"docs/a.md") && paths.contains(&"shots/a.png"), "{paths:?}");
        let shot = listing.documents.iter().find(|d| d.path == "shots/a.png").unwrap();
        let (_, read) = folder.read(&space, &shot.id).await.unwrap();
        assert_eq!(read, SharedContents::Bytes { content_type: "image/png".into(), bytes: png });
    }
}
