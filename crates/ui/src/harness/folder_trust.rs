//! A new Droid chat in a folder Droid doesn't trust yet asks first, as the
//! Factory desktop app does before it starts a session on this computer
//! (`checkFolderTrust` in the new-session flow, renderer
//! `renderer-index.js:845490-845515`; dialog strings `_Uu`): "Trust this
//! folder?" with Trust folder / Don't trust. The daemon decides what needs
//! asking and remembers the answer (`check_folder_trust`, `trust_folder`).

/// Factory's dialog title.
pub const TITLE: &str = "Trust this folder?";
/// Factory's dialog body.
pub const BODY: &str = "Droid may read, write, or execute files in this folder and load project configuration defined here, including hooks and MCP servers. Only proceed if you trust this folder.";
pub const TRUST: &str = "Trust folder";
pub const DONT_TRUST: &str = "Don't trust";
/// `cwdValidation.unableToVerifyFolderTrust`.
pub const UNVERIFIED: &str = "Unable to verify folder trust. Please try again.";

/// A send waiting on the person's trust decision.
#[derive(Debug, Clone, PartialEq)]
pub struct TrustAsk {
    /// The folder the chat would run in.
    pub path: String,
    /// The folder trust applies to (its repository's root), as Droid names it.
    pub root: String,
}
