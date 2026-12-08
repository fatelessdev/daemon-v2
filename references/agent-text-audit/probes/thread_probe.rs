
#[cfg(test)]
mod eval_probe_thread {
    use super::*;
    use serde_json::json;
    const RECORD: &str = "Answered queued questions (AskUser call call_1):\nQ: \"Which colour?\"\nA: \"Blue\"";
    fn shown(id: &str) -> Vec<Piece> {
        let mut t = Thread::default();
        t.load(&[json!({"id": id, "role": "user", "createdAt": 10, "content": [{"type": "text", "text": RECORD}]})]);
        t.pieces(&DroidSessionState::new("s"))
    }
    #[test]
    fn probe_answer_record_is_not_the_persons() {
        let p = shown("ask-user-answer:call_1");
        let piece = p.iter().find(|p| p.id.starts_with("ask-user-answer:")).expect("the record shows");
        assert!(!piece.user, "{p:#?}");
    }
    #[test]
    fn probe_answer_record_is_an_answered_card() {
        let p = shown("ask-user-answer:call_1");
        let piece = p.iter().find(|p| p.id.starts_with("ask-user-answer:")).expect("the record shows");
        assert!(
            matches!(piece.parts.first(), Some(zeron_doc::MessagePart::Input { resolved: true, answers: Some(a), .. })
                if a.iter().any(|a| a.labels.iter().any(|l| l.contains("Blue")))),
            "{p:#?}"
        );
    }
    #[test]
    fn probe_receipt_is_hidden() {
        let p = shown("ask-user-receipt:call_1");
        assert!(p.is_empty(), "{p:#?}");
    }
}
