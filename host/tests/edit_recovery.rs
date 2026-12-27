use gcb_host::rpc::HostServer;
use gcb_host::transport::{RpcRequest, RpcResponse};
use serde_json::{json, Value};
use std::fs;
use tempfile::TempDir;

async fn rpc(host: &HostServer, method: &str, params: Value) -> RpcResponse {
    host.handle_request(RpcRequest {
        v: 1,
        id: method.into(),
        method: method.into(),
        params,
    })
    .await
}

async fn fixture() -> (TempDir, TempDir, HostServer, Value, Value) {
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");
    let data = TempDir::new().unwrap();
    let ws = TempDir::new().unwrap();
    for name in ["a.txt", "b.txt"] {
        fs::write(ws.path().join(name), "before").unwrap();
    }
    let host = HostServer::new(data.path().into()).unwrap();
    let info = rpc(
        &host,
        "workspace.pick",
        json!({"testDirectoryPath":ws.path(),"allowSendToGemini":true}),
    )
    .await
    .result
    .unwrap();
    let id = &info["workspace"]["workspaceId"];
    let bind =
        json!({"sessionId":"recover","workspaceId":id,"mode":"agent","includeBootstrap":false});
    assert!(rpc(&host, "session.bind", bind.clone()).await.ok);
    let request = json!({"sessionId":"recover","workspaceId":id,"operationId":"operation",
    "name":"edit_files","args":{"edits":[
        {"path":"a.txt","oldText":"before","newText":"after"},
        {"path":"b.txt","oldText":"before","newText":"after"}
    ]}});
    (data, ws, host, bind, request)
}

#[tokio::test]
async fn inaccessible_backup_area_means_zero_writes_and_stable_failure() {
    let (data, ws, host, _, request) = fixture().await;
    fs::write(data.path().join("snapshots/recover"), "not a directory").unwrap();
    for _ in 0..2 {
        let response = rpc(&host, "tool.call", request.clone()).await;
        assert!(!response.ok);
        for name in ["a.txt", "b.txt"] {
            assert_eq!(fs::read(ws.path().join(name)).unwrap(), b"before");
        }
    }
    let status = rpc(&host, "operation.status", request)
        .await
        .result
        .unwrap();
    assert_eq!(status["state"], "FAILED");
}

#[tokio::test]
async fn polling_via_tool_call_records_the_same_test_evidence_as_job_poll() {
    let (_data, ws, host, bind, request) = fixture().await;
    assert!(rpc(&host, "tool.call", request).await.ok);
    fs::write(ws.path().join("test_ok.py"), "import unittest\nclass Smoke(unittest.TestCase):\n    def test_one(self):\n        self.assertTrue(True)\n").unwrap();
    let mut start = json!({
        "sessionId":"recover","workspaceId":bind["workspaceId"],
        "operationId":"start","name":"start_job",
        "args":{"program": if cfg!(windows) {"python"} else {"python3"}, "args":["-m","unittest","test_ok"]}
    });
    let approval = rpc(&host, "tool.approve", start.clone())
        .await
        .result
        .unwrap();
    start["approvalId"] = approval["approvalId"].clone();
    let job = rpc(&host, "tool.call", start).await.result.unwrap();
    let mut args = json!({"sessionId":"recover","workspaceId":bind["workspaceId"],
        "operationId":"poll","name":"poll_job","args":{"jobId":job["jobId"],"waitMs":500}});
    for n in 0..20 {
        args["operationId"] = json!(format!("poll-{n}"));
        let result = rpc(&host, "tool.call", args.clone()).await.result.unwrap();
        args["args"]["stdoutCursor"] = result["stdoutCursor"].clone();
        args["args"]["stderrCursor"] = result["stderrCursor"].clone();
        if result["running"] == false {
            assert_eq!(result["exitCode"], 0, "{result}");
            assert_eq!(result["testStatus"], "passed", "{result}");
            assert_eq!(
                rpc(&host, "logs.export", bind.clone())
                    .await
                    .result
                    .unwrap()["session"]["lastTestStatus"],
                "passed"
            );
            return;
        }
    }
    panic!("test job did not finish");
}

#[tokio::test]
async fn verification_cannot_rollback_an_external_edit_or_report_it_as_a_success() {
    let (data, ws, host, bind, mut request) = fixture().await;
    request["args"]["verify"] = json!({
        "program": if cfg!(windows) { "python" } else { "python3" },
        "args":["-c","from pathlib import Path; Path('b.txt').write_text('manual'); raise SystemExit(1)"],
        "rollbackOnFail":true
    });
    let failure = rpc(&host, "tool.call", request.clone())
        .await
        .error
        .unwrap();
    assert_eq!(failure.code.as_str(), "FILE_CHANGED");
    assert!(!failure.retryable);
    let details = failure.details.unwrap();
    assert!(details["checkpointId"].is_string());
    assert_eq!(details["rolledBack"], false);
    assert_eq!(details["verify"]["passed"], false);
    assert_eq!(details["testStatus"], "pending_retest");
    drop(host);
    let host = HostServer::new(data.path().into()).unwrap();
    assert!(rpc(&host, "session.bind", bind).await.ok);
    let retry = rpc(&host, "tool.call", request.clone())
        .await
        .error
        .unwrap();
    assert_eq!(retry.details.unwrap(), details);
    let status = rpc(&host, "operation.status", request)
        .await
        .result
        .unwrap();
    assert_eq!(status["state"], "FAILED");
    assert_eq!(status["error"]["details"], details);
    assert_eq!(fs::read(ws.path().join("a.txt")).unwrap(), b"after");
    assert_eq!(fs::read(ws.path().join("b.txt")).unwrap(), b"manual");
}

#[tokio::test]
async fn failed_finalization_is_unknown_until_the_host_can_verify_the_receipts() {
    let (data, ws, host, bind, request) = fixture().await;
    let counter = data.path().join("snapshots/sequence");
    fs::write(&counter, "broken").unwrap();
    let failure = rpc(&host, "tool.call", request.clone())
        .await
        .error
        .unwrap();
    assert_eq!(failure.code.as_str(), "UNKNOWN_OUTCOME");
    assert_eq!(failure.details.unwrap()["testStatus"], "pending_retest");
    assert_eq!(fs::read(ws.path().join("a.txt")).unwrap(), b"after");
    drop(host);
    let host = HostServer::new(data.path().into()).unwrap();
    let status = rpc(&host, "operation.status", request.clone())
        .await
        .result
        .unwrap();
    assert_eq!(status["state"], "UNKNOWN");
    drop(host);
    fs::write(&counter, "2").unwrap();
    let host = HostServer::new(data.path().into()).unwrap();
    assert!(rpc(&host, "session.bind", bind).await.ok);
    let replay = rpc(&host, "tool.call", request.clone())
        .await
        .result
        .unwrap();
    assert_eq!(replay["recovered"], true);
    let undo = json!({"sessionId":"recover","workspaceId":request["workspaceId"],
                      "checkpointId":replay["checkpointId"]});
    assert!(rpc(&host, "workspace.restore_checkpoint", undo).await.ok);
    assert_eq!(fs::read(ws.path().join("a.txt")).unwrap(), b"before");
}

#[tokio::test]
async fn restarted_host_compensates_only_durable_receipts_and_never_reissues_an_edit() {
    for stage in ["partial", "complete", "external", "unverified"] {
        let (data, ws, host, bind, request) = fixture().await;
        let result = rpc(&host, "tool.call", request.clone())
            .await
            .result
            .unwrap();
        drop(host);
        // Reproduce a killed writer by retaining STARTED and the last verified file receipt.
        let journal = data.path().join("journal.jsonl");
        let raw = fs::read_to_string(&journal).unwrap();
        let mut lines = raw.lines().collect::<Vec<_>>();
        assert!(lines.pop().unwrap().contains("SUCCEEDED"));
        assert!(lines.last().unwrap().contains("checkpointId"));
        fs::write(&journal, format!("{}\n", lines.join("\n"))).unwrap();
        let manifest = data
            .path()
            .join("snapshots/recover")
            .join(result["checkpointId"].as_str().unwrap())
            .join("manifest.json");
        let mut cp: Value = serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
        cp["state"] = json!("prepared");
        if stage != "complete" {
            cp["applied"] = json!(["a.txt"]);
            if stage != "unverified" {
                fs::write(
                    ws.path().join("b.txt"),
                    if stage == "external" {
                        "human"
                    } else {
                        "before"
                    },
                )
                .unwrap();
            }
        }
        fs::write(manifest, serde_json::to_vec(&cp).unwrap()).unwrap();
        for _ in 0..2 {
            let host = HostServer::new(data.path().into()).unwrap();
            assert!(rpc(&host, "session.bind", bind.clone()).await.ok);
            let status = rpc(&host, "operation.status", request.clone())
                .await
                .result
                .unwrap();
            let replay = rpc(&host, "tool.call", request.clone()).await;
            if stage == "complete" {
                assert_eq!(status["state"], "SUCCEEDED");
                assert_eq!(replay.result.unwrap()["recovered"], true);
            } else {
                assert_eq!(status["state"], "FAILED");
                let err = replay.error.unwrap();
                let details = err.details.unwrap();
                assert_eq!(details["checkpointId"], result["checkpointId"]);
                if stage == "partial" {
                    assert_eq!(details["restoredPaths"], json!(["a.txt"]));
                } else {
                    assert_eq!(details["unverifiedPaths"], json!(["b.txt"]));
                    assert_eq!(details["residualPaths"], json!(["a.txt"]));
                }
            }
            let read = |name: &str| fs::read_to_string(ws.path().join(name)).unwrap();
            assert_eq!(
                read("a.txt"),
                if stage == "partial" {
                    "before"
                } else {
                    "after"
                }
            );
            assert_eq!(
                read("b.txt"),
                match stage {
                    "partial" => "before",
                    "external" => "human",
                    _ => "after",
                }
            );
        }
    }
}
