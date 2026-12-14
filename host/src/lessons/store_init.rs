use super::*;

const DEFAULT_GIT_PUSH_SAFE_PS1: &str = r#"param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$GitArgs,
    [int]$TimeoutSec = 45
)

$ErrorActionPreference = "Stop"
$env:GIT_TERMINAL_PROMPT = "0"
$env:GCM_INTERACTIVE = "never"

function Resolve-PreferredSshExe {
    $candidates = @()
    if ($env:GCB_PORTABLE_GIT_SSH) { $candidates += $env:GCB_PORTABLE_GIT_SSH }
    $candidates += @(
        "E:\local\PortableGit\usr\bin\ssh.exe",
        "D:\local\PortableGit\usr\bin\ssh.exe",
        "C:\PortableGit\usr\bin\ssh.exe",
        "C:\Program Files\Git\usr\bin\ssh.exe"
    )
    try {
        $execPath = (& git --exec-path 2>$null)
        if ($execPath) {
            $gitRoot = Split-Path (Split-Path $execPath -Parent) -Parent
            $candidates += (Join-Path $gitRoot "usr\bin\ssh.exe")
        }
    } catch {}

    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c)) {
            return $c
        }
    }
    $fallback = (Get-Command ssh.exe -ErrorAction SilentlyContinue)
    if ($fallback) {
        return $fallback.Source
    }
    throw "No ssh.exe found in PortableGit, Git for Windows, or PATH."
}

function Invoke-BoundedGitPush([string[]]$PushArgs, [string]$SshCmd, [int]$WaitSec) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = "git"
    $escapedArgs = $PushArgs | ForEach-Object {
        if ($_ -match '\s') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ }
    }
    $psi.Arguments = (@("push") + $escapedArgs) -join " "
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.EnvironmentVariables["GIT_TERMINAL_PROMPT"] = "0"
    $psi.EnvironmentVariables["GCM_INTERACTIVE"] = "never"
    $psi.EnvironmentVariables["GIT_SSH_COMMAND"] = $SshCmd

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    [void]$proc.Start()
    $outTask = $proc.StandardOutput.ReadToEndAsync()
    $errTask = $proc.StandardError.ReadToEndAsync()

    if (-not $proc.WaitForExit($WaitSec * 1000)) {
        try { $proc.Kill() } catch {}
        return @{
            TimedOut = $true
            ExitCode = 124
            Stdout   = ""
            Stderr   = "Timed out after ${WaitSec}s running: git $($psi.Arguments)"
        }
    }
    [void]$proc.WaitForExit()
    return @{
        TimedOut = $false
        ExitCode = $proc.ExitCode
        Stdout   = $outTask.Result
        Stderr   = $errTask.Result
    }
}

$sshExe = Resolve-PreferredSshExe
$sshNormalized = $sshExe -replace '\\', '/'
$baseSshCmd = "`"$sshNormalized`" -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=2"
Write-Host "[git-push-safe] Using SSH: $sshExe (timeout=${TimeoutSec}s)"

$effectiveArgs = if ($GitArgs -and $GitArgs.Count -gt 0) { $GitArgs } else { @("origin", "HEAD") }
$res = Invoke-BoundedGitPush -PushArgs $effectiveArgs -SshCmd $baseSshCmd -WaitSec $TimeoutSec

if ($res.Stdout) { Write-Host $res.Stdout.TrimEnd() }
if ($res.ExitCode -eq 0 -and -not $res.TimedOut) {
    if ($res.Stderr) { Write-Host $res.Stderr.TrimEnd() }
    exit 0
}

Write-Warning "[git-push-safe] Primary push failed (exit=$($res.ExitCode), timedOut=$($res.TimedOut)): $($res.Stderr.Trim())"

# Automatic port 443 fallback when pushing to GitHub SSH remote
$remoteName = $effectiveArgs[0]
$remoteUrl = (& git remote get-url $remoteName 2>$null)
if ($remoteUrl -match '^git@github\.com:(.+)$' -or $remoteUrl -match '^ssh://git@github\.com(?::22)?/(.+)$') {
    $repoPath = $Matches[1]
    $altUrl = "ssh://git@ssh.github.com:443/$repoPath"
    $altArgs = @($altUrl) + ($effectiveArgs | Select-Object -Skip 1)
    $altSshCmd = "$baseSshCmd -p 443"
    Write-Host "[git-push-safe] Retrying via ssh.github.com:443 -> $altUrl"
    $res443 = Invoke-BoundedGitPush -PushArgs $altArgs -SshCmd $altSshCmd -WaitSec $TimeoutSec
    if ($res443.Stdout) { Write-Host $res443.Stdout.TrimEnd() }
    if ($res443.Stderr) { Write-Host $res443.Stderr.TrimEnd() }
    exit $res443.ExitCode
}

if ($res.Stderr) { [Console]::Error.WriteLine($res.Stderr.TrimEnd()) }
exit $res.ExitCode
"#;

const DEFAULT_RECORD_LESSON_SKILL_MD: &str = r#"---
name: record-lesson
description: 当同一命令或同类错误重复失败触发熔断、或排查超预期耗时解决了一个跨项目通用环境/工具链踩坑后，将根因与标准解法查重并写入 ~/.gcb/lessons/ 全局错题集。
---

# Record Lesson（记录全局错题集）

## 何时触发
1. 同一命令或同类错误连续失败 ≥ 2 次触发熔断，最终更换策略解决后；
2. 定位并解决了本机环境、Shell 语法、SSH/代理、构建测试参数等跨项目可复用的坑（耗时较长或容易重犯）。

## 标准提交流程
1. **先查重**：
   - 若已连接 `gcb-dock` MCP 或处于 GCB 工作台，优先调用 `lesson_search({ query: "<核心报错词或命令>" })`；
   - 若无工具通道，检索 `~/.gcb/lessons/AGENTS.md` 与 `~/.gcb/lessons/items/`。
2. **原子写入或累加计数**：
   - **优先调用工具**：调用 `lesson_record`（传入已有 `id` 或新 `title`、`commands`、`fingerprints`、`rootCause`、`rootCauseConfirmed`、`solution`、`forbiddenAttempts`、`verification`、`tags`），由 `gcb-host` 自动完成查重、递增 `occurrences`、同步 `AGENTS.md`（≤ 4 KiB 预算守护）并提交本地 Git 记录。
   - **手工兜底**（仅离线无工具时）：按 `~/.gcb/lessons/items/README.md` 模板新增或更新 `L00x-<slug>.md`，在 `~/.gcb/lessons/AGENTS.md` 的 `## 错题索引` 补一行紧凑摘要（总大小 ≤ 4 KiB），并在 `~/.gcb/lessons/` 执行 `git add -A && git commit -m "lesson(L00x): ..."`。
3. **质量铁律**：
   - `fingerprints` 必须填写能直接从 `stderr` / 命令输出 grep 到的真实报错子串；
   - 严禁把未验证的猜测写成“已确认”；
   - 严禁写入 API Key / Token / 私钥等敏感凭据（本机工具路径与本地代理端口可如实记录）。
"#;

const DEFAULT_ITEMS_README_MD: &str = r#"# 全局错题条目规范（`~/.gcb/lessons/items/`）

每条错题命名为 `L<三位编号>-<英文短横线slug>.md`（例如 `L001-git-push-hang-windows-ssh.md`），包含 YAML Frontmatter（供 `gcb-host` 在命令报错/超时时毫秒级自动匹配）与固定正文小节：

```markdown
---
id: L001
title: 简明标题
commands: ["git push", "ssh"]
fingerprints: ["SSH_EXIT=255", "Connection timed out"]
tags: ["windows", "git", "ssh"]
occurrences: 1
updated_at: "2026-12-14"
---

# [L001] 简明标题

- **症状指纹**：`SSH_EXIT=255` 或 `git push` 无输出挂起超时
- **根因**（已确认 / 推测）：具体技术根因
- **正确做法**：可直接复制执行的命令或 `~/.gcb/lessons/scripts/...` 脚本路径
- **禁止的无效尝试**：明确写出不要原样重复的错误动作
- **验证方法**：如何快速确认修复生效
- **记录元数据**：出现次数 `1` | 最近更新 `2026-12-14` | 来源会话 `...`
```
"#;


fn default_seed_entries(lessons_dir: &Path, date_str: &str) -> Vec<LessonEntry> {
    let push_script = lessons_dir
        .join("scripts")
        .join("git-push-safe.ps1")
        .to_string_lossy()
        .replace('\\', "/");
    let mut entries = Vec::new();

    let mut l1 = LessonEntry {
        id: "L001".to_string(),
        slug_filename: "L001-git-push-hang-windows-ssh.md".to_string(),
        title: "Windows 下 git push 卡死或 SSH_EXIT=255".to_string(),
        commands: vec![
            "git push".to_string(),
            "git fetch".to_string(),
            "git pull".to_string(),
            "ssh ".to_string(),
        ],
        fingerprints: vec![
            "SSH_EXIT=255".to_string(),
            "System32\\OpenSSH\\ssh.exe".to_string(),
            "System32/OpenSSH/ssh.exe".to_string(),
            "Connection timed out".to_string(),
            "Connection reset by".to_string(),
            "kex_exchange_identification".to_string(),
        ],
        tags: vec![
            "windows".to_string(),
            "git".to_string(),
            "ssh".to_string(),
            "proxy".to_string(),
        ],
        occurrences: 1,
        updated_at: date_str.to_string(),
        root_cause: "PATH 优先命中 C:\\WINDOWS\\System32\\OpenSSH\\ssh.exe 或命令未加 BatchMode/超时保护，在代理或交互提示下直接挂死。".to_string(),
        root_cause_confirmed: true,
        solution: format!(
            "直接调用 `powershell -ExecutionPolicy Bypass -File \"{push_script}\" origin main`（内部强制 PortableGit ssh.exe + `-o BatchMode=yes -o ConnectTimeout=10` + `GIT_TERMINAL_PROMPT=0`，22 端口失败自动回退 `ssh.github.com:443`）。"
        ),
        forbidden_attempts: "禁止不带 BatchMode/超时保护裸跑 `git push` 或挂死后原样后台重复重试。".to_string(),
        verification: "先执行 PortableGit `ssh.exe -T -o BatchMode=yes git@github.com` 或直接跑 `git-push-safe.ps1` 验证退出码。".to_string(),
        raw_markdown: String::new(),
    };
    l1.raw_markdown = render_lesson_markdown(&l1, Some("s-mxn2ilkv-8ylv"));
    entries.push(l1);

    let mut l2 = LessonEntry {
        id: "L002".to_string(),
        slug_filename: "L002-windows-powershell-shell-syntax.md".to_string(),
        title: "Windows PowerShell 5.1 与 Bash/CMD 语法混用报错".to_string(),
        commands: vec!["powershell".to_string(), "cmd".to_string()],
        fingerprints: vec![
            "标记“&&”不是此版本中的有效语句分隔符".to_string(),
            "The token '&&' is not a valid statement separator".to_string(),
            "export : 无法将“export”项识别为".to_string(),
            "The term 'export' is not recognized".to_string(),
            "rm : 找不到与参数名称“rf”匹配的参数".to_string(),
            "A parameter cannot be found that matches parameter name 'rf'".to_string(),
        ],
        tags: vec!["windows".to_string(), "powershell".to_string(), "shell".to_string()],
        occurrences: 1,
        updated_at: date_str.to_string(),
        root_cause: "Windows 默认 `powershell.exe` 为 5.1 版本，不支持 `&&` 连接符、Bash `export VAR=val` 或 `rm -rf` 参数。".to_string(),
        root_cause_confirmed: true,
        solution: "Windows PowerShell 脚本中环境变量统一用 `$env:VAR = 'val'`，语句顺序执行用 `;`（配合 `$ErrorActionPreference = 'Stop'`），删除目录用 `Remove-Item -Recurse -Force`；或优先用 `run_command({ program, args, cwd })` 直接传参绕过 Shell 转义。".to_string(),
        forbidden_attempts: "禁止在 `shell: \"powershell\"` 中拼写 `export FOO=1 && cmd` 或 `rm -rf`。".to_string(),
        verification: "使用纯 `program + args` 或标准 PowerShell 语法单次执行返回 `exitCode = 0`。".to_string(),
        raw_markdown: String::new(),
    };
    l2.raw_markdown = render_lesson_markdown(&l2, Some("seed"));
    entries.push(l2);

    let mut l3 = LessonEntry {
        id: "L003".to_string(),
        slug_filename: "L003-noninteractive-command-timeout-guard.md".to_string(),
        title: "网络与交互式 CLI 缺少非交互参数和超时导致后台挂死".to_string(),
        commands: vec![
            "npm ".to_string(),
            "npx ".to_string(),
            "ssh ".to_string(),
            "git ".to_string(),
            "vitest".to_string(),
        ],
        fingerprints: vec![
            "Worker terminated due to reaching memory limit".to_string(),
            "JS heap out of memory".to_string(),
            "Host key verification failed".to_string(),
            "could not read Username for".to_string(),
        ],
        tags: vec!["cli".to_string(), "timeout".to_string(), "vitest".to_string()],
        occurrences: 1,
        updated_at: date_str.to_string(),
        root_cause: "CLI 等待 TTY 确认提示（如密码/yes-no/watch 模式）或并发 Worker 过多耗尽内存。".to_string(),
        root_cause_confirmed: true,
        solution: "所有网络/脚手架/测试命令显式加非交互参数与超时（如 `npx --yes`、Vitest 必带 `npx vitest run --minWorkers=1 --maxWorkers=2` 禁 watch 防 OOM、`GIT_TERMINAL_PROMPT=0`、`timeoutMs`）。".to_string(),
        forbidden_attempts: "禁止不加 `run` 直接跑 `npx vitest`（会进交互 watch 模式永不退出）或无超时裸跑远程连接命令。".to_string(),
        verification: "命令在预期时间内非交互自动退出并返回明确退出码。".to_string(),
        raw_markdown: String::new(),
    };
    l3.raw_markdown = render_lesson_markdown(&l3, Some("seed"));
    entries.push(l3);

    entries
}

pub fn render_agents_index_markdown(lessons_dir: &Path, entries: &[LessonEntry]) -> String {
    let push_script = lessons_dir
        .join("scripts")
        .join("git-push-safe.ps1")
        .to_string_lossy()
        .replace('\\', "/");

    let header = format!(
        "# 全局错题集与执行基线（Agent Lessons）\n\n\
## 熔断铁律\n\
- **二次失败即熔断**：同一命令或同类错误连续失败 **2 次** → 立即停止原样重试！先阅读报错末尾附带的 `[错题集命中]` 提示或调用 `lesson_search`（外部 Agent 可查 `~/.gcb/lessons/items/`），更换已验证策略。\n\
- **解决必写回**：踩坑排查解决后，调用 `lesson_record`（或按 `record-lesson` skill）将「症状指纹 → 根因 → 正确做法」写回全局错题集（已有条目自动累加计数）。\n\n\
## 本机执行环境基线\n\
- **Shell 与非交互保护**：Windows 环境明确使用 PowerShell 5.1 语法（`$env:VAR='x'; cmd`，勿写 `export` / `rm -rf`）或直接传 `program + args`；网络与测试命令一律加非交互参数和超时（如 `npx vitest run --minWorkers=1 --maxWorkers=2`、`GIT_TERMINAL_PROMPT=0`）。\n\
- **Git 推送规范**：Windows 下推送远端优先调用 `{push_script}`（内置 PortableGit SSH、`BatchMode=yes`、超时控制与 443 端口自动回退）。\n\n\
{INDEX_SECTION_HEADER}\n"
    );

    let mut sorted: Vec<&LessonEntry> = entries.iter().collect();
    sorted.sort_by(|a, b| {
        b.occurrences
            .cmp(&a.occurrences)
            .then_with(|| a.id.cmp(&b.id))
    });

    let mut out = header;
    if sorted.is_empty() {
        out.push_str("- （暂无条目，解决问题后通过 `lesson_record` 自动沉淀）\n");
        return out;
    }

    let reserve_tail = 120usize;
    let mut omitted = 0usize;
    for entry in sorted {
        let short_sol = summarize_one_line(&entry.solution, 110);
        let fp_hint = entry
            .fingerprints
            .first()
            .map(|s| format!("（指纹: `{}`）", summarize_one_line(s, 36)))
            .unwrap_or_default();
        let line = format!(
            "- **[{}]** {}{} → {} `[items/{}]`\n",
            entry.id,
            summarize_one_line(&entry.title, 48),
            fp_hint,
            short_sol,
            entry.slug_filename
        );
        if out.len() + line.len() + reserve_tail > GLOBAL_LESSONS_MAX_BYTES {
            omitted += 1;
            continue;
        }
        out.push_str(&line);
    }

    if omitted > 0 {
        out.push_str(&format!(
            "- *（其余 {omitted} 条低频错题已省略以保持 ≤ 4 KiB 预算，报错时会自动匹配或用 `lesson_search` 查询）*\n"
        ));
    }
    out
}

pub(super) fn summarize_one_line(s: &str, max_chars: usize) -> String {
    let single = s
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if single.chars().count() <= max_chars {
        single
    } else {
        let clipped: String = single.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{clipped}…")
    }
}

pub fn render_lesson_markdown(entry: &LessonEntry, source_session: Option<&str>) -> String {
    let confirmed_tag = if entry.root_cause_confirmed {
        "已确认"
    } else {
        "推测"
    };
    let cmds_json = serde_json::to_string(&entry.commands).unwrap_or_else(|_| "[]".to_string());
    let fps_json = serde_json::to_string(&entry.fingerprints).unwrap_or_else(|_| "[]".to_string());
    let tags_json = serde_json::to_string(&entry.tags).unwrap_or_else(|_| "[]".to_string());
    let fp_display = if entry.fingerprints.is_empty() {
        "（无特定报错子串）".to_string()
    } else {
        entry
            .fingerprints
            .iter()
            .map(|f| format!("`{f}`"))
            .collect::<Vec<_>>()
            .join(" / ")
    };
    let session_note = source_session
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("manual");

    format!(
        "---\n\
id: {}\n\
title: {}\n\
commands: {}\n\
fingerprints: {}\n\
tags: {}\n\
occurrences: {}\n\
updated_at: \"{}\"\n\
root_cause_confirmed: {}\n\
---\n\n\
# [{}] {}\n\n\
- **症状指纹**：{}\n\
- **根因**（{}）：{}\n\
- **正确做法**：{}\n\
- **禁止的无效尝试**：{}\n\
- **验证方法**：{}\n\
- **记录元数据**：出现次数 `{}` | 最近更新 `{}` | 来源会话 `{}`\n",
        entry.id,
        serde_json::to_string(&entry.title).unwrap_or_else(|_| format!("\"{}\"", entry.title)),
        cmds_json,
        fps_json,
        tags_json,
        entry.occurrences.max(1),
        entry.updated_at,
        entry.root_cause_confirmed,
        entry.id,
        entry.title,
        fp_display,
        confirmed_tag,
        entry.root_cause,
        entry.solution,
        if entry.forbidden_attempts.trim().is_empty() {
            "禁止未排查根因前原样重复执行失败命令。"
        } else {
            entry.forbidden_attempts.as_str()
        },
        if entry.verification.trim().is_empty() {
            "重新执行修正后的命令确认退出码为 0。"
        } else {
            entry.verification.as_str()
        },
        entry.occurrences.max(1),
        entry.updated_at,
        session_note
    )
}

/// Initializes `~/.gcb/lessons/` directory structure, scripts, `record-lesson` skill, seed items,
/// `AGENTS.md` index, and optional standalone local Git repository.
pub fn init_lessons_store(
    lessons_dir: &Path,
    seed_defaults: bool,
    init_git: bool,
    dry_run: bool,
) -> HostResult<LessonsInitReport> {
    let items_dir = lessons_dir.join("items");
    let scripts_dir = lessons_dir.join("scripts");
    let skill_dir = lessons_dir.join("skills").join("record-lesson");
    let agents_md_path = lessons_dir.join("AGENTS.md");
    let push_script_path = scripts_dir.join("git-push-safe.ps1");
    let skill_path = skill_dir.join("SKILL.md");
    let readme_path = items_dir.join("README.md");

    if dry_run {
        return Ok(LessonsInitReport {
            ok: true,
            dry_run: true,
            lessons_dir: lessons_dir.to_string_lossy().into_owned(),
            agents_md_path: agents_md_path.to_string_lossy().into_owned(),
            git_push_script_path: push_script_path.to_string_lossy().into_owned(),
            record_skill_path: skill_path.to_string_lossy().into_owned(),
            seeded_items: if seed_defaults { 3 } else { 0 },
            git_initialized: lessons_dir.join(".git").exists(),
        });
    }

    for dir in [&items_dir, &scripts_dir, &skill_dir] {
        fs::create_dir_all(dir).map_err(|e| {
            HostError::permission_denied(format!(
                "Failed creating lessons directory '{}': {e}",
                dir.display()
            ))
        })?;
    }

    if !readme_path.is_file() {
        write_text_atomic(&readme_path, DEFAULT_ITEMS_README_MD)?;
    }
    write_text_atomic(&push_script_path, DEFAULT_GIT_PUSH_SAFE_PS1)?;
    write_text_atomic(&skill_path, DEFAULT_RECORD_LESSON_SKILL_MD)?;

    let gitignore_path = lessons_dir.join(".gitignore");
    if !gitignore_path.is_file() {
        let _ = write_text_atomic(&gitignore_path, "*.tmp\n*.bak\n");
    }

    let existing_entries = load_all_lesson_entries(lessons_dir);
    let mut seeded_count = 0usize;
    if seed_defaults && existing_entries.is_empty() {
        let today = today_ymd();
        for seed in default_seed_entries(lessons_dir, &today) {
            let item_path = items_dir.join(&seed.slug_filename);
            write_text_atomic(&item_path, &seed.raw_markdown)?;
            seeded_count += 1;
        }
    }

    let all_entries = load_all_lesson_entries(lessons_dir);
    if !agents_md_path.is_file() || seeded_count > 0 {
        let rendered_index = render_agents_index_markdown(lessons_dir, &all_entries);
        write_text_atomic(&agents_md_path, &rendered_index)?;
    }

    let mut git_initialized = lessons_dir.join(".git").exists();
    if init_git {
        if ensure_local_git_repo_and_commit(
            lessons_dir,
            "chore(lessons): initialize global agent lessons store",
        ) {
            git_initialized = true;
        }
    }

    Ok(LessonsInitReport {
        ok: true,
        dry_run: false,
        lessons_dir: lessons_dir.to_string_lossy().into_owned(),
        agents_md_path: agents_md_path.to_string_lossy().into_owned(),
        git_push_script_path: push_script_path.to_string_lossy().into_owned(),
        record_skill_path: skill_path.to_string_lossy().into_owned(),
        seeded_items: seeded_count,
        git_initialized,
    })
}

/// Mounts the thin Antigravity global plugin (`~/.gemini/config/plugins/agent-lessons/`)
/// pointing to canonical `~/.gcb/lessons/` via Directory Junction (`mklink /J`) / symlink / synced mirror.
pub fn mount_antigravity_lessons_plugin(
    lessons_dir: &Path,
    home_dir: &Path,
    dry_run: bool,
) -> HostResult<LessonsPluginMountReport> {
    let plugin_dir = home_dir
        .join(".gemini")
        .join("config")
        .join("plugins")
        .join("agent-lessons");
    let rules_dir = plugin_dir.join("rules");
    let plugin_json_path = plugin_dir.join("plugin.json");
    let rules_agents_path = rules_dir.join("AGENTS.md");
    let skills_link_path = plugin_dir.join("skills");

    if dry_run {
        return Ok(LessonsPluginMountReport {
            ok: true,
            dry_run: true,
            plugin_dir: plugin_dir.to_string_lossy().into_owned(),
            rules_link_mode: "dry_run".to_string(),
            skills_link_mode: "dry_run".to_string(),
        });
    }

    fs::create_dir_all(&rules_dir).map_err(|e| {
        HostError::permission_denied(format!(
            "Failed creating Antigravity plugin dir '{}': {e}",
            rules_dir.display()
        ))
    })?;

    let plugin_manifest = json!({
        "name": "agent-lessons",
        "version": env!("CARGO_PKG_VERSION"),
        "description": "Global Agent Lessons (cross-project error circuit breaker, verified fixes & scripts managed in ~/.gcb/lessons)",
        "canonicalLessonsDir": lessons_dir.to_string_lossy(),
        "enabled": true
    });
    let manifest_text =
        serde_json::to_string_pretty(&plugin_manifest).unwrap_or_else(|_| "{}".to_string());
    write_text_atomic(&plugin_json_path, &format!("{manifest_text}\n"))?;

    let src_agents = lessons_dir.join("AGENTS.md");
    let rules_link_mode = link_or_mirror_file(&src_agents, &rules_agents_path)?;

    let src_skills = lessons_dir.join("skills");
    let skills_link_mode = link_or_mirror_directory(&src_skills, &skills_link_path)?;

    Ok(LessonsPluginMountReport {
        ok: true,
        dry_run: false,
        plugin_dir: plugin_dir.to_string_lossy().into_owned(),
        rules_link_mode,
        skills_link_mode,
    })
}

fn link_or_mirror_file(src: &Path, dst: &Path) -> HostResult<String> {
    if dst.symlink_metadata().is_ok() {
        let _ = fs::remove_file(dst);
    }
    #[cfg(unix)]
    {
        if std::os::unix::fs::symlink(src, dst).is_ok() {
            return Ok("symlink".to_string());
        }
    }
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_file(src, dst).is_ok() {
            return Ok("symlink".to_string());
        }
    }
    if src.is_file() {
        let content = fs::read_to_string(src).map_err(|e| {
            HostError::permission_denied(format!("Failed reading '{}': {e}", src.display()))
        })?;
        write_text_atomic(dst, &content)?;
    }
    Ok("mirror_copy".to_string())
}

fn link_or_mirror_directory(src: &Path, dst: &Path) -> HostResult<String> {
    if let Ok(meta) = dst.symlink_metadata() {
        if meta.file_type().is_symlink() {
            let _ = fs::remove_dir(dst).or_else(|_| fs::remove_file(dst));
        } else if meta.is_dir() {
            // On Windows, a Directory Junction may report is_dir(); remove empty/reparse dir first before re-linking
            #[cfg(windows)]
            {
                let _ = fs::remove_dir(dst);
            }
            #[cfg(not(windows))]
            {
                let _ = fs::remove_dir_all(dst);
            }
        } else {
            let _ = fs::remove_file(dst);
        }
    }

    #[cfg(unix)]
    {
        if std::os::unix::fs::symlink(src, dst).is_ok() {
            return Ok("symlink".to_string());
        }
    }

    #[cfg(windows)]
    {
        if !dst.exists() {
            let status = Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &dst.to_string_lossy(),
                    &src.to_string_lossy(),
                ])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            if status.map(|s| s.success()).unwrap_or(false) {
                return Ok("junction".to_string());
            }
        } else {
            return Ok("junction_existing".to_string());
        }
    }

    // Fallback recursive copy for record-lesson/SKILL.md if neither symlink nor junction succeeded
    let dst_skill_dir = dst.join("record-lesson");
    fs::create_dir_all(&dst_skill_dir).map_err(|e| {
        HostError::permission_denied(format!(
            "Failed creating fallback skill dir '{}': {e}",
            dst_skill_dir.display()
        ))
    })?;
    let src_skill = src.join("record-lesson").join("SKILL.md");
    if src_skill.is_file() {
        let _ = fs::copy(&src_skill, dst_skill_dir.join("SKILL.md"));
    }
    Ok("mirror_copy".to_string())
}

/// Synchronizes mirrored `rules/AGENTS.md` in `~/.gemini/config/plugins/agent-lessons/` when it is a
/// regular file copy (e.g. on Windows machines without Developer Mode symlink privilege).
pub(super) fn sync_mounted_plugin_mirrors(lessons_dir: &Path, home_override: Option<&Path>) {
    let Some(home) = resolve_user_home(home_override) else {
        return;
    };
    let mirror_rules = home
        .join(".gemini")
        .join("config")
        .join("plugins")
        .join("agent-lessons")
        .join("rules")
        .join("AGENTS.md");
    let Ok(meta) = mirror_rules.symlink_metadata() else {
        return;
    };
    if meta.file_type().is_symlink() {
        return; // Symlink already resolves live to canonical AGENTS.md
    }
    if let Ok(content) = fs::read_to_string(lessons_dir.join("AGENTS.md")) {
        let _ = write_text_atomic(&mirror_rules, &content);
    }
}

pub(super) fn write_text_atomic(path: &Path, content: &str) -> HostResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            HostError::permission_denied(format!(
                "Cannot create parent directory '{}': {e}",
                parent.display()
            ))
        })?;
    }
    let tmp_path = path.with_extension(format!("tmp.{}", std::process::id()));
    fs::write(&tmp_path, content.as_bytes()).map_err(|e| {
        HostError::permission_denied(format!("Failed writing '{}': {e}", tmp_path.display()))
    })?;
    if let Err(_rename_err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(path);
        fs::rename(&tmp_path, path).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            HostError::permission_denied(format!("Failed replacing '{}': {e}", path.display()))
        })?;
    }
    Ok(())
}
