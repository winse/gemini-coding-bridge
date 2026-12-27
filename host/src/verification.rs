//! Test evidence is specific to an edited folder, not to the last command that exited.
use crate::jobs::{CommandLaunchMode, ValidatedCommandSpec};
use regex::Regex;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

fn executable_name(program: &str) -> String {
    let program = program
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    program
        .trim_end_matches(".exe")
        .trim_end_matches(".cmd")
        .trim_end_matches(".bat")
        .to_string()
}

fn is_test(mode: &CommandLaunchMode) -> bool {
    let CommandLaunchMode::Program { program, args } = mode else {
        return false;
    };
    let arg = |i: usize| args.get(i).map(String::as_str).unwrap_or("");
    if args.iter().any(|s| {
        matches!(
            s.split('=').next().unwrap_or_default(),
            "--version"
                | "-V"
                | "--help"
                | "-h"
                | "--list"
                | "-list"
                | "--listTests"
                | "--list-tests"
                | "--list-tests-only"
                | "--collect-only"
                | "--collectonly"
                | "--co"
                | "--fixtures"
                | "--fixtures-per-test"
                | "--setup-plan"
                | "--markers"
                | "--no-run"
                | "--showConfig"
                | "--if-present"
                | "--dry-run"
        )
    }) {
        return false;
    }
    match executable_name(program).as_str() {
        "cargo" | "go" | "dotnet" | "flutter" | "mvn" | "mvnw" | "gradle" | "gradlew" => {
            arg(0) == "test"
        }
        "npm" | "pnpm" | "yarn" | "bun" => {
            arg(0) == "test" || (arg(0) == "run" && arg(1) == "test")
        }
        "pytest" | "jest" | "mocha" => true,
        "vitest" => !matches!(arg(0), "list" | "init" | "bench"),
        "python" | "python3" | "py" => arg(0) == "-m" && matches!(arg(1), "pytest" | "unittest"),
        "npx" => matches!(arg(0), "jest" | "mocha") || (arg(0) == "vitest" && arg(1) == "run"),
        "node" => arg(0) == "--test",
        _ => false,
    }
}

/// Exit code zero also covers empty suites and arbitrary package scripts.
/// Match test-level reports rather than file/suite totals or command banners.
fn has_test_results(output: &str, cargo: bool) -> bool {
    static ANSI: OnceLock<Regex> = OnceLock::new();
    static SUMMARY: OnceLock<Regex> = OnceLock::new();
    let ansi = ANSI.get_or_init(|| Regex::new(r"\x1b\[[0-9;?]*[a-zA-Z]").unwrap());
    let summary = SUMMARY.get_or_init(|| {
        Regex::new(concat!(
            r"(?i)^(?:",
            // Cargo, Node's TAP and spec reporters.
            r"test result: ok\.\s+[1-9][0-9]* passed\b",
            r"|(?:#|ℹ)\s+pass\s+[1-9][0-9]*\b",
            // Vitest and Jest. A passing test file can itself have zero tests.
            r"|tests:?\s+(?:[0-9]+\s+\w+[, |]+)*[1-9][0-9]*\s+passed\b",
            // pytest (including quiet mode), unittest, Mocha and Bun.
            r"|=*\s*(?:[0-9]+\s+\w+,\s*)*[1-9][0-9]* passed\b.*\bin\s+[0-9]",
            r"|ran [1-9][0-9]* tests? in\s+[0-9]",
            r"|[1-9][0-9]* (?:passing\b|pass$)",
            // Go, .NET, Maven and Flutter.
            r"|ok\s+\S+\s+(?:[0-9.]+s|\(cached\))",
            r"|passed!.*\bpassed:\s*[1-9][0-9]*\b",
            r"|(?:\[info\]\s*)?tests run:\s*[1-9][0-9]*,",
            r"|[0-9:]+\s+\+[1-9][0-9]*.*all tests passed",
            r")",
        ))
        .unwrap()
    });
    let plain = ansi.replace_all(output, "");
    let mut cargo_started = false;
    let mut cargo_finished = false;
    let echoed: Vec<_> = plain
        .lines()
        .filter_map(|line| {
            line.trim()
                .strip_prefix("> echo ")
                .map(|s| s.trim_matches(['\'', '"']))
        })
        .collect();
    for line in plain.lines().map(str::trim) {
        if echoed.contains(&line) {
            continue;
        }
        if summary.is_match(line) {
            return true;
        }
        // The UI may only retain the start of a long Cargo report. When
        // a summary exists, it takes precedence over the count of ignored tests.
        cargo_finished |= line.starts_with("test result:");
        if let Some(rest) = line.strip_prefix("running ") {
            if let Some((number, "test" | "tests")) = rest.split_once(' ') {
                cargo_started |= number.parse::<usize>().is_ok_and(|n| n > 0);
            }
        }
    }
    cargo && cargo_started && !cargo_finished
}

#[derive(Clone, Debug)]
pub(crate) struct Attempt {
    task: String,
    root: PathBuf,
    id: u64,
    cargo: bool,
}

#[derive(Default)]
struct Evidence {
    status: Option<&'static str>,
    attempt: u64,
}

#[derive(Default)]
pub(crate) struct VerificationTracker {
    serial: u64,
    tasks: HashMap<String, HashMap<PathBuf, Evidence>>,
    jobs: HashMap<String, Attempt>,
}

impl VerificationTracker {
    pub fn changed(&mut self, task: &str, root: &Path) {
        self.serial += 1;
        let id = self.serial;
        self.tasks
            .entry(task.into())
            .or_default()
            .entry(root.into())
            .or_default();
        for roots in self.tasks.values_mut() {
            if let Some(e) = roots.get_mut(root) {
                e.status = Some("pending_retest");
                e.attempt = id;
            }
        }
        self.jobs.retain(|_, a| a.root != root);
    }

    pub fn start(
        &mut self,
        task: &str,
        root: &Path,
        spec: &ValidatedCommandSpec,
    ) -> Option<Attempt> {
        if !is_test(&spec.mode) {
            return None;
        }
        self.serial += 1;
        let e = self
            .tasks
            .entry(task.into())
            .or_default()
            .entry(root.into())
            .or_default();
        e.attempt = self.serial;
        e.status = Some("pending_retest");
        self.jobs.retain(|_, a| a.task != task || a.root != root);
        Some(Attempt {
            task: task.to_owned(),
            root: root.into(),
            id: self.serial,
            cargo: matches!(&spec.mode, CommandLaunchMode::Program { program, .. } if executable_name(program) == "cargo"),
        })
    }

    pub fn status(&self, task: &str) -> Option<&'static str> {
        let results = self.tasks.get(task)?;
        if results.values().any(|e| e.status == Some("failed")) {
            return Some("failed");
        }
        if results.values().any(|e| e.status != Some("passed")) {
            return Some("pending_retest");
        }
        (!results.is_empty()).then_some("passed")
    }

    pub fn close(&mut self, task: &str) {
        self.jobs.retain(|_, a| a.task != task);
        self.tasks.remove(task);
    }

    pub fn cancel(&mut self, job: &str) {
        self.jobs.remove(job);
    }

    pub fn poll(&mut self, job: &str, result: &Value) {
        if result["running"] != false {
            return;
        }
        let attempt = self.jobs.remove(job);
        self.note(attempt, result);
    }

    pub fn note(&mut self, attempt: Option<Attempt>, result: &Value) {
        let Some(a) = attempt else {
            return;
        };
        let Some(e) = self
            .tasks
            .get_mut(&a.task)
            .and_then(|roots| roots.get_mut(&a.root))
        else {
            return;
        };
        if a.id != e.attempt {
            return;
        }
        if result["running"] == true {
            if let Some(job) = result["jobId"].as_str() {
                self.jobs.insert(job.into(), a);
            }
            return;
        }
        let code = result["exitCode"].as_i64();
        if code.is_none() || result["timedOut"] == true || result["status"] == "failed" {
            return;
        }
        let output = [
            "uiStdout",
            "uiStderr",
            "finalStdout",
            "finalStderr",
            "stdout",
            "stderr",
        ]
        .iter()
        .filter_map(|k| result[*k].as_str())
        .collect::<Vec<_>>()
        .join("\n");
        e.status = Some(if code != Some(0) {
            "failed"
        } else if !has_test_results(&output, a.cargo) {
            "pending_retest"
        } else {
            "passed"
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn spec(program: &str, args: &[&str]) -> ValidatedCommandSpec {
        ValidatedCommandSpec {
            label: program.into(),
            cwd_rel: ".".into(),
            timeout_ms: None,
            wait_ms: 1,
            mode: CommandLaunchMode::Program {
                program: program.into(),
                args: args.iter().map(|s| s.to_string()).collect(),
            },
        }
    }
    #[test]
    fn argv_is_not_a_substring_search() {
        for (program, args) in [
            ("git", vec!["log", "--", "tests"]),
            ("git", vec!["--version"]),
            ("cargo", vec!["check"]),
            ("cargo", vec!["test", "--no-run"]),
            ("pytest", vec!["--collect-only"]),
            ("pytest", vec!["--collectonly"]),
            ("pytest", vec!["--fixtures"]),
            ("cargo", vec!["test", "--", "--list"]),
            ("npm", vec!["test", "--", "--listTests=true"]),
            ("dotnet", vec!["test", "--list-tests"]),
            ("go", vec!["test", "-list", "."]),
            ("vitest", vec!["list"]),
            ("npm", vec!["run", "latest"]),
        ] {
            assert!(!is_test(&spec(program, &args).mode));
        }
        for (program, args) in [
            ("cargo", vec!["test"]),
            ("vitest", vec!["run"]),
            ("pytest", vec![]),
            ("npm.cmd", vec!["test"]),
            ("python", vec!["-m", "pytest"]),
        ] {
            assert!(is_test(&spec(program, &args).mode));
        }
    }

    #[test]
    fn successful_exit_without_executed_tests_stays_pending() {
        for (program, args, output) in [
            ("npm", vec!["test"], ""),
            ("npm.cmd", vec!["test"], "> demo@1 test\n> echo ok\nok"),
            ("npm", vec!["run", "test"], "> echo 2 passed\n2 passed"),
            (
                "npm",
                vec!["test"],
                "> echo \"Tests 1 passed\"\nTests 1 passed",
            ),
            ("npm", vec!["test"], "running 1 test"),
            (
                "npm",
                vec!["test"],
                "Test Suites: 1 passed, 1 total\nTests: 0 total",
            ),
            (
                "node",
                vec!["--test"],
                "TAP version 13\n1..0\n# tests 0\n# pass 0",
            ),
            ("node", vec!["--test"], "ℹ tests 1\nℹ pass 0\nℹ skipped 1"),
            (
                "vitest",
                vec!["run"],
                "Test Files  1 passed (1)\nTests  0 passed (0)",
            ),
            ("vitest", vec!["run"], "Tests  2 skipped (2)"),
            (
                "pytest",
                vec![],
                "collected 0 items\n=== no tests ran in 0.01s ===",
            ),
            ("pytest", vec![], "=== 0 passed, 1 skipped in 0.01s ==="),
            (
                "cargo",
                vec!["test"],
                "running 1 test\ntest result: ok. 0 passed; 1 ignored",
            ),
        ] {
            let mut tracker = VerificationTracker::default();
            let root = Path::new("A");
            tracker.changed("task", root);
            let attempt = tracker.start("task", root, &spec(program, &args));
            tracker.note(attempt, &json!({"exitCode":0,"stdout":output}));
            assert_eq!(
                tracker.status("task"),
                Some("pending_retest"),
                "{program} {output}"
            );
        }
    }

    #[test]
    fn terminal_summaries_count_on_either_stream_and_only_for_the_latest_attempt() {
        for (program, args, output) in [
            (
                "npm",
                vec!["test"],
                "Tests:       1 skipped, 2 passed, 3 total",
            ),
            ("npm.cmd", vec!["run", "test"], "  12 passing (4ms)"),
            ("node", vec!["--test"], "# tests 2\n# pass 1\n# skipped 1"),
            ("node", vec!["--test"], "ℹ tests 8\nℹ pass 8"),
            (
                "vitest",
                vec!["run"],
                "  Tests  \u{1b}[32m3 passed\u{1b}[0m (3)",
            ),
            ("pytest", vec!["-q"], "10 passed in 0.32s"),
            (
                "python",
                vec!["-m", "pytest"],
                "==== 2 passed, 1 warning in 0.4s ====",
            ),
            (
                "python",
                vec!["-m", "unittest"],
                "Ran 2 tests in 0.12s\n\nOK",
            ),
            (
                "cargo",
                vec!["test"],
                "test result: ok. 2 passed; 0 failed\nrunning 0 tests",
            ),
        ] {
            let mut tracker = VerificationTracker::default();
            let root = Path::new("A");
            let command = spec(program, &args);
            let previous = tracker.start("task", root, &command);
            tracker.note(previous, &json!({"running":true,"jobId":"old"}));
            let latest = tracker.start("task", root, &command);
            tracker.poll(
                "old",
                &json!({"running":false,"exitCode":0,"finalStdout":output}),
            );
            assert_eq!(tracker.status("task"), Some("pending_retest"));
            tracker.note(latest, &json!({"exitCode":0,"stderr":output}));
            assert_eq!(tracker.status("task"), Some("passed"), "{program} {output}");
            let live = tracker.start("task", root, &command);
            tracker.note(live, &json!({"running":true,"jobId":"live"}));
            tracker.poll(
                "live",
                &json!({"running":false,"exitCode":0,"finalStdout":output}),
            );
            assert_eq!(tracker.status("task"), Some("passed"));
        }
    }
    #[test]
    fn late_duplicate_cancelled_and_empty_results_cannot_green_other_edits() {
        let mut t = VerificationTracker::default();
        let a = Path::new("A");
        let b = Path::new("B");
        let test = spec("cargo", &["test"]);
        let ok = json!({"running":false,"exitCode":0,"stdout":"running 1 test"});
        t.changed("task", a);
        let first = t.start("task", a, &test);
        t.note(first, &json!({"running":true,"jobId":"old"}));
        t.changed("task", a);
        t.poll("old", &ok);
        assert_eq!(t.status("task"), Some("pending_retest"));
        t.changed("task", b);
        let second = t.start("task", a, &test);
        t.note(second, &ok);
        assert_eq!(t.status("task"), Some("pending_retest"));
        let third = t.start("task", b, &test);
        t.note(third, &json!({"running":true,"jobId":"background"}));
        t.poll("background", &ok);
        assert_eq!(t.status("task"), Some("passed"));
        let fourth = t.start("task", a, &test);
        t.note(fourth, &json!({"running":false,"exitCode":1}));
        t.poll("background", &ok);
        assert_eq!(t.status("task"), Some("failed"));
        let empty = t.start("task", a, &test);
        t.note(empty, &json!({"exitCode":0,"stdout":"running 0 tests"}));
        assert_eq!(t.status("task"), Some("pending_retest"));
        let stopped = t.start("task", a, &test);
        t.note(stopped, &json!({"running":true,"jobId":"stopped"}));
        t.cancel("stopped");
        t.poll("stopped", &ok);
        assert_eq!(t.status("task"), Some("pending_retest"));
    }
}
