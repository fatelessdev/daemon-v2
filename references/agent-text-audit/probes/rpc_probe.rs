
#[cfg(test)]
mod eval_probe_rpc {
    #[test]
    fn probe_initialize_declares_non_blocking_ask_user() {
        let f = super::request_frame("1", "daemon.initialize_session", serde_json::json!({"sessionId": "s", "cwd": "."}));
        assert_eq!(f["params"]["clientCapabilities"]["nonBlockingAskUser"], true, "{f}");
    }
    #[test]
    fn probe_load_declares_non_blocking_ask_user() {
        let f = super::request_frame("1", "daemon.load_session", serde_json::json!({"sessionId": "s"}));
        assert_eq!(f["params"]["clientCapabilities"]["nonBlockingAskUser"], true, "{f}");
    }
}
