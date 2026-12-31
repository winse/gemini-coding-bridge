#!/usr/bin/env python3
r"""
Song-Ci Children's Picture-Book Post-Production Pipeline (`assemble_poem.py`).

Implements Section 05 of `docs/plans/GOOGLE_FLOW_ADAPTER_AND_MEDIA_PIPELINE_PLAN.md`:
1. Dual-track narration: Parent/child custom recording (`04_audio_sub/{shot_id}_custom.{wav,m4a,mp3,flac,ogg}`)
   takes priority, falling back to natural Mandarin child-voice TTS (`edge-tts` / OS TTS / optional offline guide WAV),
   with 0.25s leading and 0.45s trailing breath pauses.
2. Smooth audio-video duration alignment: Crossfades consecutive clips (`xfade=0.35s`), gently slows down
   (`0.90x..1.0x`) when narration slightly exceeds clip length, and applies tail clone-freeze (`tpad=stop_mode=clone`)
   beyond `0.90x` so there are zero harsh jump cuts and zero cumulative subtitle drift.
3. Native ambient soundscape preservation & ducking: Preserves Veo 3.1 ambient audio attenuated to `-16dB`
   with optional `sidechaincompress` ducking under narration + `0.6s` global audio/video fade-in & fade-out.
4. Eye-friendly dual-layer tone-marked Pinyin `.ass` subtitles: Reads ONLY pre-verified `pinyin_tokens` from
   `manifest.json` (never blind context-free auto-pinyin, preserving polyphonic words like "亡赖 wú lài", "卧剥莲蓬 bāo"),
   using mathematically centered per-character `\an5\pos(x, y)` coordinates so every tone-marked Pinyin syllable
   sits directly centered above its exact Chinese character.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import platform
import shutil
import struct
import subprocess
import sys
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

CANVAS_SIZES = {"16:9": (1920, 1080), "9:16": (1080, 1920)}
CUSTOM_AUDIO_EXTS = (".wav", ".m4a", ".mp3", ".flac", ".ogg")
PUNCTUATION_CHARS = set("，。！？；：、,.!?;:·—…“”‘’（）()《》〈〉 ")


@dataclass
class ShotPlan:
    shot_id: str
    line_cn: str
    pinyin_tokens: List[Dict[str, str]]
    clip_path: Path
    clip_exists: bool
    clip_duration_sec: float
    clip_has_audio: bool
    narration_source: str  # "custom" | "edge_tts" | "system_tts" | "silent_fallback" | "dry_run_estimate"
    narration_wav_path: Path
    narration_duration_sec: float  # includes lead + tail breath padding
    target_slot_sec: float         # timeline slot [start_sec, start_sec + target_slot_sec]
    required_visual_sec: float     # target_slot_sec + crossfade_sec (except last shot)
    speed_factor: float            # 0.90..1.00 (1.0 = original speed)
    clone_pad_sec: float           # >= 0.0 tail frame clone freeze when 0.90x slowdown isn't enough
    start_sec: float
    end_sec: float


def format_ass_time(seconds: float) -> str:
    clamped = max(0.0, seconds)
    total_cs = int(round(clamped * 100))
    cs = total_cs % 100
    total_s = total_cs // 100
    s = total_s % 60
    total_m = total_s // 60
    m = total_m % 60
    h = total_m // 60
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


def escape_ass_text(raw: str) -> str:
    return raw.replace("\\", r"\\").replace("{", r"\{").replace("}", r"\}")


def escape_ffmpeg_filter_path(path: Path) -> str:
    """Escapes a filesystem path for FFmpeg's `ass=filename='...'` filter across Windows & POSIX."""
    posix_str = path.resolve().as_posix()
    escaped = (
        posix_str.replace("\\", "/")
        .replace(":", r"\:")
        .replace("'", r"\'")
        .replace("[", r"\[")
        .replace("]", r"\]")
        .replace(",", r"\,")
        .replace(";", r"\;")
    )
    return escaped


def split_tokens_into_visual_rows(
    tokens: List[Dict[str, str]],
    max_chars_per_row: int = 14,
) -> List[List[Dict[str, str]]]:
    """Splits long poetic lines at natural clause punctuation when exceeding `max_chars_per_row`."""
    if len(tokens) <= max_chars_per_row:
        return [tokens]

    clauses: List[List[Dict[str, str]]] = []
    current: List[Dict[str, str]] = []
    clause_breaks = set("，。！？；、,.;!?")
    for tok in tokens:
        current.append(tok)
        if tok.get("char", "") in clause_breaks:
            clauses.append(current)
            current = []
    if current:
        clauses.append(current)

    rows: List[List[Dict[str, str]]] = []
    buf: List[Dict[str, str]] = []
    for cl in clauses:
        if buf and len(buf) + len(cl) > max_chars_per_row:
            rows.append(buf)
            buf = list(cl)
        else:
            buf.extend(cl)
    if buf:
        rows.append(buf)
    return rows if rows else [tokens]


def canvas_size(manifest: Dict[str, Any]) -> Tuple[int, int]:
    ratio = (manifest.get("defaults") or {}).get("aspect_ratio", "16:9")
    if ratio not in CANVAS_SIZES:
        raise ValueError(f"Unsupported defaults.aspect_ratio: {ratio}")
    return CANVAS_SIZES[ratio]


def generate_dual_layer_ass_subtitles(
    manifest: Dict[str, Any],
    shot_plans: List[ShotPlan],
    ass_path: Optional[Path],
) -> str:
    r"""
    Generates an ASS v4.00+ subtitle script where every tone-marked `py` token from `manifest.json`
    is vertically locked directly above its corresponding Hanzi character via `\an5\pos(x, y)`.
    """
    title = str(manifest.get("title", "")).strip()
    author = str(manifest.get("author", "")).strip()
    width, height = canvas_size(manifest)

    is_macos = platform.system() == "Darwin"
    is_windows = platform.system() == "Windows"
    pinyin_font = (
        "PingFang SC"
        if is_macos
        else ("Microsoft YaHei UI" if is_windows else "Noto Sans CJK SC")
    )
    hanzi_font = (
        "Kaiti SC"
        if is_macos
        else ("KaiTi" if is_windows else "Noto Serif CJK SC")
    )

    # ASS colors use `&HAABBGGRR`:
    # Warm ivory/cream white (`#FFFCEE` -> `&H00EEFCFF`) + soft deep brown outline (`#2A384C` -> `&H004C382A`)
    header = "\n".join(
        [
            "[Script Info]",
            f"Title: {title}",
            "ScriptType: v4.00+",
            "WrapStyle: 2",
            "ScaledBorderAndShadow: yes",
            f"PlayResX: {width}",
            f"PlayResY: {height}",
            "",
            "[V4+ Styles]",
            "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
            "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, "
            "Alignment, MarginL, MarginR, MarginV, Encoding",
            f"Style: Pinyin,{pinyin_font},36,&H00EAF8FF,&H00EAF8FF,&H0026384E,&H64141E2B,"
            "1,0,0,0,100,100,0,0,1,2.6,1.2,5,40,40,40,1",
            f"Style: Hanzi,{hanzi_font},68,&H00F4FCFF,&H00F4FCFF,&H00203044,&H78121B26,"
            "1,0,0,0,100,100,0,0,1,3.4,1.6,5,40,40,40,1",
            f"Style: TitleBadge,{hanzi_font},44,&H00EEFAFF,&H00EEFAFF,&H00243448,&H64121B26,"
            "1,0,0,0,100,100,2,0,1,2.8,1.2,7,56,56,48,1",
            "",
            "[Events]",
            "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
        ]
    )

    events: List[str] = []

    if title and shot_plans:
        badge_end = min(shot_plans[-1].end_sec, max(2.4, shot_plans[0].end_sec))
        badge_label = f"《{escape_ass_text(title)}》" + (
            f" · {escape_ass_text(author)}" if author else ""
        )
        events.append(
            f"Dialogue: 1,{format_ass_time(0.15)},{format_ass_time(badge_end)},TitleBadge,,0,0,0,,"
            r"{\fad(300,350)}" + badge_label
        )

    for sp in shot_plans:
        if not sp.pinyin_tokens:
            continue
        sub_start = format_ass_time(sp.start_sec + 0.08)
        sub_end = format_ass_time(max(sp.start_sec + 0.35, sp.end_sec - 0.10))

        row_limit = 7 if width < height else 14
        clauses = split_tokens_into_visual_rows(sp.pinyin_tokens, max_chars_per_row=row_limit)
        rows = [clause[i:i + row_limit] for clause in clauses for i in range(0, len(clause), row_limit)]
        total_rows = len(rows)
        base_bottom_hanzi_y = height - (102 if total_rows == 1 else 85)
        row_vertical_step = 128
        pinyin_offset_y = 54

        for row_idx, row_tokens in enumerate(rows):
            from_bottom = (total_rows - 1) - row_idx
            y_hanzi = base_bottom_hanzi_y - from_bottom * row_vertical_step
            y_pinyin = y_hanzi - pinyin_offset_y

            cell_widths: List[int] = []
            for tok in row_tokens:
                ch = str(tok.get("char", ""))
                py = str(tok.get("py", "")).strip()
                if ch in PUNCTUATION_CHARS and not py:
                    cell_widths.append(54)
                else:
                    py_px = max(92, int(len(py) * 21 + 26))
                    cell_widths.append(py_px)

            total_width = sum(cell_widths)
            max_row_width = width - 160
            if total_width > max_row_width and total_width > 0:
                scale = max_row_width / float(total_width)
                cell_widths = [max(32, int(round(w * scale))) for w in cell_widths]
                total_width = sum(cell_widths)
            cursor_x = (width - total_width) / 2.0

            for tok, w in zip(row_tokens, cell_widths):
                ch = str(tok.get("char", ""))
                py = str(tok.get("py", "")).strip()
                center_x = int(round(cursor_x + w / 2.0))
                cursor_x += w

                if not ch.strip():
                    continue

                events.append(
                    f"Dialogue: 2,{sub_start},{sub_end},Hanzi,,0,0,0,,"
                    f"{{\\fad(180,180)\\an5\\pos({center_x},{y_hanzi})}}{escape_ass_text(ch)}"
                )
                if py:
                    events.append(
                        f"Dialogue: 3,{sub_start},{sub_end},Pinyin,,0,0,0,,"
                        f"{{\\fad(180,180)\\an5\\pos({center_x},{y_pinyin})}}{escape_ass_text(py)}"
                    )

    full_ass = header + "\n" + "\n".join(events) + "\n"
    if ass_path is not None:
        ass_path.parent.mkdir(parents=True, exist_ok=True)
        ass_path.write_text(full_ass, encoding="utf-8-sig")
    return full_ass


def probe_media_info(path: Path, ffprobe_bin: Optional[str]) -> Tuple[float, bool]:
    """Returns `(duration_sec, has_audio_stream)` using `ffprobe` (or WAV stdlib fallback)."""
    if not path.is_file():
        return (0.0, False)

    if path.suffix.lower() == ".wav" and not ffprobe_bin:
        with wave.open(str(path), "rb") as wf:
            frames = wf.getnframes()
            rate = wf.getframerate() or 48000
            return (frames / float(rate), True)

    if not ffprobe_bin:
        return (0.0, False)

    proc = subprocess.run(
        [
            ffprobe_bin,
            "-v",
            "error",
            "-show_entries",
            "format=duration:stream=codec_type",
            "-of",
            "json",
            str(path),
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        return (0.0, False)

    try:
        parsed = json.loads(proc.stdout)
        dur = float(parsed.get("format", {}).get("duration", 0.0) or 0.0)
        streams = parsed.get("streams", []) or []
        has_audio = any(s.get("codec_type") == "audio" for s in streams)
        return (max(0.0, dur), has_audio)
    except (ValueError, TypeError, json.JSONDecodeError):
        return (0.0, False)


def write_silent_wav(target_wav: Path, duration_sec: float, sample_rate: int = 48000) -> float:
    target_wav.parent.mkdir(parents=True, exist_ok=True)
    num_frames = max(1, int(round(duration_sec * sample_rate)))
    silence_frame = struct.pack("<hh", 0, 0)
    with wave.open(str(target_wav), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        chunk = silence_frame * 4096
        remaining = num_frames
        while remaining > 0:
            step = min(4096, remaining)
            wf.writeframes(chunk[: step * 4])
            remaining -= step
    return num_frames / float(sample_rate)


def pad_and_normalize_audio_with_ffmpeg(
    ffmpeg_bin: str,
    raw_audio_path: Path,
    out_wav_path: Path,
    lead_sec: float,
    tail_sec: float,
) -> None:
    out_wav_path.parent.mkdir(parents=True, exist_ok=True)
    lead_ms = max(0, int(round(lead_sec * 1000)))
    af_chain = (
        f"aresample=48000,"
        f"aformat=sample_fmts=s16:channel_layouts=stereo,"
        f"adelay={lead_ms}|{lead_ms},"
        f"apad=pad_dur={tail_sec:.3f}"
    )
    proc = subprocess.run(
        [
            ffmpeg_bin,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(raw_audio_path),
            "-af",
            af_chain,
            "-ar",
            "48000",
            "-ac",
            "2",
            str(out_wav_path),
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"FFmpeg failed normalizing narration '{raw_audio_path}': {proc.stderr.strip()}"
        )


def try_synthesize_tts_raw(
    text_cn: str,
    raw_out_base: Path,
    voice: str,
) -> Tuple[Optional[Path], str]:
    """
    Attempts high-naturalness Mandarin TTS synthesis in priority order:
    1) `edge-tts` CLI or `python -m edge_tts` (`zh-CN-XiaoshuangNeural` child voice default)
    2) macOS `say` / Windows PowerShell `System.Speech.Synthesis.SpeechSynthesizer` / Linux `espeak-ng`
    """
    raw_out_base.parent.mkdir(parents=True, exist_ok=True)

    # 1. edge-tts
    mp3_target = raw_out_base.with_suffix(".mp3")
    edge_cli = shutil.which("edge-tts")
    edge_cmds: List[List[str]] = []
    if edge_cli:
        edge_cmds.append([edge_cli, "--voice", voice, "--text", text_cn, "--write-media", str(mp3_target)])
    edge_cmds.append([sys.executable, "-m", "edge_tts", "--voice", voice, "--text", text_cn, "--write-media", str(mp3_target)])

    for cmd in edge_cmds:
        try:
            res = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=45,
                check=False,
            )
            if res.returncode == 0 and mp3_target.is_file() and mp3_target.stat().st_size > 0:
                return (mp3_target, "edge_tts")
        except (OSError, subprocess.TimeoutExpired):
            continue

    # 2. Platform native TTS
    sys_name = platform.system()
    if sys_name == "Windows":
        wav_target = raw_out_base.with_suffix(".wav")
        escaped_text = text_cn.replace("\r", " ").replace("\n", " ").replace("'", "''")
        escaped_wav = str(wav_target.resolve()).replace("'", "''")
        ps_script = (
            "Add-Type -AssemblyName System.Speech; "
            "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
            "$zh = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -like 'zh-*' } | Select-Object -First 1; "
            "if ($zh) { $s.SelectVoice($zh.VoiceInfo.Name) }; "
            "$s.Rate = -1; "
            f"$s.SetOutputToWaveFile('{escaped_wav}'); "
            f"$s.Speak('{escaped_text}'); "
            "$s.Dispose();"
        )
        ps_bin = shutil.which("powershell") or shutil.which("pwsh")
        if ps_bin:
            res = subprocess.run(
                [ps_bin, "-NoProfile", "-NonInteractive", "-Command", ps_script],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=30,
                check=False,
            )
            if res.returncode == 0 and wav_target.is_file() and wav_target.stat().st_size > 0:
                return (wav_target, "system_tts")

    elif sys_name == "Darwin":
        aiff_target = raw_out_base.with_suffix(".aiff")
        say_bin = shutil.which("say")
        if say_bin:
            res = subprocess.run(
                [say_bin, "-v", "Tingting", "-o", str(aiff_target), text_cn],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=30,
                check=False,
            )
            if res.returncode == 0 and aiff_target.is_file() and aiff_target.stat().st_size > 0:
                return (aiff_target, "system_tts")

    else:
        espeak = shutil.which("espeak-ng") or shutil.which("espeak")
        if espeak:
            wav_target = raw_out_base.with_suffix(".wav")
            res = subprocess.run(
                [espeak, "-v", "cmn", "-s", "135", "-w", str(wav_target), text_cn],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=30,
                check=False,
            )
            if res.returncode == 0 and wav_target.is_file() and wav_target.stat().st_size > 0:
                return (wav_target, "system_tts")

    return (None, "unavailable")


def estimate_poem_line_duration(line_cn: str, target_duration_sec: float, lead_sec: float, tail_sec: float) -> float:
    hanzi_count = sum(1 for ch in line_cn if ch not in PUNCTUATION_CHARS)
    spoken = max(1.8, hanzi_count * 0.40)
    return max(target_duration_sec, spoken + lead_sec + tail_sec)


def find_custom_shot_recording(audio_sub_dir: Path, shot_id: str) -> Optional[Path]:
    for ext in CUSTOM_AUDIO_EXTS:
        cand = audio_sub_dir / f"{shot_id}_custom{ext}"
        if cand.is_file() and cand.stat().st_size > 0:
            return cand
    return None


def compute_visual_alignment(
    clip_duration_sec: float,
    required_visual_sec: float,
    min_slowdown_ratio: float = 0.90,
) -> Tuple[float, float]:
    """
    Computes `(speed_factor, clone_pad_sec)` to align `clip_duration_sec` to `required_visual_sec`:
    - If `clip >= required`: `speed_factor = 1.0`, `clone_pad_sec = 0.0` (trimmed cleanly to `required`).
    - If `0.90 <= clip / required < 1.0`: gentle slowdown `speed_factor = clip / required`, `clone_pad_sec = 0.0`.
    - If `clip / required < 0.90`: cap gentle slowdown at `0.90x` and clone-freeze final frame (`tpad`) for the remainder.
    """
    if clip_duration_sec <= 0.0 or clip_duration_sec >= required_visual_sec - 1e-4:
        return (1.0, 0.0)

    ratio = clip_duration_sec / required_visual_sec
    if ratio >= min_slowdown_ratio:
        return (ratio, 0.0)

    stretched = clip_duration_sec / min_slowdown_ratio
    pad = max(0.0, required_visual_sec - stretched)
    return (min_slowdown_ratio, pad)


def build_ffmpeg_command(
    ffmpeg_bin: str,
    shot_plans: List[ShotPlan],
    ass_path: Path,
    output_path: Path,
    crossfade_sec: float,
    bgm_duck_db: float,
    fade_io_sec: float = 0.60,
    canvas: Tuple[int, int] = CANVAS_SIZES["16:9"],
) -> List[str]:
    """
    Builds the deterministic FFmpeg filter_complex command combining:
    - Scaled 30fps video on the manifest canvas + trim / gentle slowdown / tpad clone-freeze + 0.35s `xfade`
    - Preserved Veo ambient audio crossfaded + `-16dB` baseline attenuation + `sidechaincompress` ducking
    - Concatenated parent/child or TTS narration track
    - Dual-layer tone-marked Pinyin `.ass` subtitle burn-in + `0.6s` global video/audio fade-in & fade-out.
    """
    n = len(shot_plans)
    width, height = canvas
    inputs: List[str] = []
    for sp in shot_plans:
        inputs.extend(["-i", str(sp.clip_path.resolve())])
    for sp in shot_plans:
        inputs.extend(["-i", str(sp.narration_wav_path.resolve())])

    filters: List[str] = []

    # 1. Per-shot visual normalization & duration alignment
    for idx, sp in enumerate(shot_plans):
        v_chain = [
            f"[{idx}:v]scale={width}:{height}:force_original_aspect_ratio=decrease:flags=lanczos+accurate_rnd+full_chroma_int",
            f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=#F5EFE6",
            "fps=30",
            "format=yuv420p",
            "setsar=1",
        ]
        if sp.speed_factor < 0.9999:
            pts_mult = 1.0 / sp.speed_factor
            v_chain.append(f"setpts={pts_mult:.5f}*(PTS-STARTPTS)")
        else:
            v_chain.append("setpts=PTS-STARTPTS")

        if sp.clone_pad_sec > 0.005:
            v_chain.append(f"tpad=stop_mode=clone:stop_duration={sp.clone_pad_sec:.4f}")

        v_chain.append(f"trim=0:{sp.required_visual_sec:.4f},setpts=PTS-STARTPTS[v{idx}]")
        filters.append(",".join(v_chain))

        # Per-shot ambient audio stream (preserve Veo soundscape, or synthesize silent stereo bed if absent)
        if sp.clip_has_audio:
            a_chain = [
                f"[{idx}:a]aresample=48000",
                "aformat=sample_fmts=fltp:channel_layouts=stereo",
            ]
            if sp.speed_factor < 0.9999:
                a_chain.append(f"atempo={sp.speed_factor:.5f}")
            a_chain.append(
                f"apad=pad_dur={max(0.5, sp.clone_pad_sec + 1.0):.3f},"
                f"atrim=0:{sp.required_visual_sec:.4f},asetpts=PTS-STARTPTS[amb{idx}]"
            )
            filters.append(",".join(a_chain))
        else:
            filters.append(
                f"aevalsrc=0:c=stereo:s=48000:d={sp.required_visual_sec:.4f}[amb{idx}]"
            )

    # 2. Chain `xfade` across `[v0]..[v{n-1}]` and `acrossfade` across `[amb0]..[amb{n-1}]`
    # When `crossfade_sec <= 0`, use direct `concat` because FFmpeg `xfade`/`acrossfade` reject duration=0.
    total_duration = shot_plans[-1].end_sec if shot_plans else 0.0
    if n == 1:
        last_v = "v0"
        last_amb = "amb0"
    elif crossfade_sec <= 1e-4:
        v_concat_inputs = "".join(f"[v{i}]" for i in range(n))
        amb_concat_inputs = "".join(f"[amb{i}]" for i in range(n))
        filters.append(f"{v_concat_inputs}concat=n={n}:v=1:a=0[vcat]")
        filters.append(f"{amb_concat_inputs}concat=n={n}:v=0:a=1[ambcat]")
        last_v = "vcat"
        last_amb = "ambcat"
    else:
        prev_v = "v0"
        prev_amb = "amb0"
        for i in range(1, n):
            nxt_v = f"vxf{i}"
            nxt_amb = f"ambxf{i}"
            # Because D_k = T_k + d for k < n-1, shot i begins at exact cumulative offset sp.start_sec!
            offset = shot_plans[i].start_sec
            filters.append(
                f"[{prev_v}][v{i}]xfade=transition=fade:duration={crossfade_sec:.3f}:offset={offset:.4f}[{nxt_v}]"
            )
            filters.append(
                f"[{prev_amb}][amb{i}]acrossfade=d={crossfade_sec:.3f}:c1=tri:c2=tri[{nxt_amb}]"
            )
            prev_v = nxt_v
            prev_amb = nxt_amb
        last_v = prev_v
        last_amb = prev_amb

    # 3. Concatenate aligned narration WAVs `[n:a]..[2n-1:a]`
    # Note: `sidechaincompress` requires packed `flt`/`dbl` sample format (not planar `fltp`) on many FFmpeg builds.
    narr_inputs = "".join(
        f"[{n + idx}:a]" for idx in range(n)
    )
    filters.append(
        f"{narr_inputs}concat=n={n}:v=0:a=1,"
        f"aresample=48000,aformat=sample_fmts=flt:sample_rates=48000:channel_layouts=stereo[narr_raw]"
    )
    filters.append("[narr_raw]asplit=2[narr_sc][narr_mix]")

    # 4. Ambient baseline attenuation (`-16dB`) + sidechain ducking under human/TTS voice + final mix & 0.6s fade
    # If all shots have clip_has_audio=False (e.g. --strip-clip-audio), keep narration 100% clean without Veo ambient audio.
    fade_out_start = max(0.0, total_duration - fade_io_sec)
    if any(sp.clip_has_audio for sp in shot_plans):
        filters.append(
            f"[{last_amb}]aresample=48000,aformat=sample_fmts=flt:sample_rates=48000:channel_layouts=stereo,"
            f"volume={bgm_duck_db:.1f}dB[amb_base]"
        )
        filters.append(
            "[amb_base][narr_sc]sidechaincompress=threshold=0.025:ratio=4:attack=35:release=320[amb_ducked]"
        )
        filters.append(
            f"[amb_ducked][narr_mix]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,"
            f"afade=t=in:st=0:d={fade_io_sec:.2f},"
            f"afade=t=out:st={fade_out_start:.4f}:d={fade_io_sec:.2f}[aout]"
        )
    else:
        filters.append(f"[{last_amb}]anullsink")
        filters.append("[narr_sc]anullsink")
        filters.append(
            f"[narr_mix]apad=whole_dur={total_duration:.4f},atrim=0:{total_duration:.4f},"
            f"afade=t=in:st=0:d={fade_io_sec:.2f},"
            f"afade=t=out:st={fade_out_start:.4f}:d={fade_io_sec:.2f}[aout]"
        )

    # 5. Burn dual-layer Pinyin `.ass` subtitles + 0.6s video fade-in/out.
    # Use the bare ASCII basename (`subtitles.ass`) with FFmpeg `cwd=ass_path.parent` so Windows libass
    # (which calls ANSI `fopen()` on Windows builds) never fails on Chinese project/Google Drive folder names.
    escaped_ass = (
        ass_path.name.replace("\\", "/")
        .replace(":", r"\:")
        .replace("'", r"\'")
        .replace("[", r"\[")
        .replace("]", r"\]")
        .replace(",", r"\,")
        .replace(";", r"\;")
    )
    filters.append(
        f"[{last_v}]ass=filename='{escaped_ass}',"
        f"fade=t=in:st=0:d={fade_io_sec:.2f},"
        f"fade=t=out:st={fade_out_start:.4f}:d={fade_io_sec:.2f}[vout]"
    )

    filter_complex = ";".join(filters)

    return [
        ffmpeg_bin,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        *inputs,
        "-filter_complex",
        filter_complex,
        "-map",
        "[vout]",
        "-map",
        "[aout]",
        "-c:v",
        "libx264",
        "-preset",
        os.environ.get("GCB_FLOW_POSTPROD_PRESET", "medium"),
        "-crf",
        os.environ.get("GCB_FLOW_POSTPROD_CRF", "15"),
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-movflags",
        "+faststart",
        str(output_path.resolve()),
    ]


def preflight(ffmpeg: Optional[str], ffprobe: Optional[str]) -> Dict[str, Any]:
    """Only probe local tools. A missing encoder must not prevent an offline preview."""
    def probe(*args: str) -> str:
        try:
            result = subprocess.run(args, capture_output=True, text=True, errors="replace",
                                    stdin=subprocess.DEVNULL, timeout=8, check=False)
            return result.stdout if result.returncode == 0 else ""
        except (OSError, subprocess.TimeoutExpired):
            return ""

    filters = probe(ffmpeg, "-hide_banner", "-filters") if ffmpeg else ""
    has_ass = any(row.split()[1:2] == ["ass"] for row in filters.splitlines())
    if platform.system() == "Windows":
        fonts = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"
        cjk = any((fonts / name).is_file() for name in ("simkai.ttf", "msyh.ttc", "simsun.ttc"))
    elif platform.system() == "Darwin":
        cjk = Path("/System/Library/Fonts/PingFang.ttc").is_file()
    else:
        cjk = bool(probe("fc-list", ":lang=zh", "family").strip())
    checks = {"ffmpeg": bool(filters), "ffprobe": bool(ffprobe and probe(ffprobe, "-version")),
              "assFilter": has_ass, "chineseFontDetected": cjk}
    remedies = []
    if not all((checks["ffmpeg"], checks["ffprobe"], has_ass)):
        remedies.append("Install FFmpeg with libass and ffprobe on PATH.")
    if not cjk:
        remedies.append("Verify Chinese glyphs or install a Chinese font such as Noto Sans CJK SC.")
    return {"python": platform.python_version(), **checks, "remedies": remedies}


def assemble_poem_project(
    project_dir: Path,
    manifest_path: Optional[Path] = None,
    output_path: Optional[Path] = None,
    tts_voice: str = "zh-CN-XiaoshuangNeural",
    bgm_duck_db: float = -16.0,
    crossfade_sec: float = 0.35,
    breath_lead_sec: float = 0.25,
    breath_tail_sec: float = 0.45,
    dry_run: bool = False,
    allow_silent_tts_fallback: bool = False,
    strip_clip_audio: bool = False,
) -> Dict[str, Any]:
    m_path = manifest_path or (project_dir / "manifest.json")
    if not m_path.is_file():
        raise FileNotFoundError(f"Manifest not found: {m_path}")

    manifest = json.loads(m_path.read_text(encoding="utf-8"))
    shots = manifest.get("shots") or []
    if not shots:
        raise ValueError("Manifest contains zero shots")

    title = str(manifest.get("title") or manifest.get("project_id") or "poem").strip()
    safe_title = "".join("_" if c in r'\/:*?"<>|' else c for c in title)

    width, height = canvas_size(manifest)
    clips_dir = project_dir / "03_clips"
    recordings_dir = project_dir / "04_audio_sub"
    # Host renders into a private staging directory. Source recordings are
    # always read from the project, including when work files are elsewhere.
    audio_sub_dir = Path(os.environ.get("GCB_FLOW_POSTPROD_WORKDIR") or recordings_dir)
    final_dir = project_dir / "05_final"

    resolved_output = output_path or (final_dir / f"{safe_title}_启蒙版.mp4")
    ass_path = audio_sub_dir / "subtitles.ass"
    if not dry_run:
        audio_sub_dir.mkdir(parents=True, exist_ok=True)
        resolved_output.parent.mkdir(parents=True, exist_ok=True)

    ffmpeg_bin = shutil.which("ffmpeg")
    ffprobe_bin = shutil.which("ffprobe")

    if not dry_run and not ffmpeg_bin:
        raise RuntimeError(
            "FFmpeg executable not found on PATH. Install FFmpeg to render 05_final MP4."
        )
    if not dry_run and not ffprobe_bin:
        raise RuntimeError("Install ffprobe alongside FFmpeg to verify audio and video streams.")

    shot_plans: List[ShotPlan] = []
    cursor_sec = 0.0
    total_shots = len(shots)

    for idx, shot in enumerate(shots):
        shot_id = str(shot["shot_id"]).strip()
        line_cn = str(shot.get("line_cn", "")).strip()
        pinyin_tokens = list(shot.get("pinyin_tokens") or [])
        target_dur = float(shot.get("target_duration_sec", 6.0) or 6.0)

        if line_cn and not pinyin_tokens:
            raise ValueError(
                f"Shot '{shot_id}' has line_cn='{line_cn}' without pre-verified pinyin_tokens in manifest.json"
            )

        hd_clip_path = project_dir / "03_clips_hd" / f"{shot_id}.mp4"
        clip_path = hd_clip_path if (hd_clip_path.is_file() and hd_clip_path.stat().st_size > 0) else (clips_dir / f"{shot_id}.mp4")
        clip_exists = clip_path.is_file() and clip_path.stat().st_size > 0
        if not dry_run and not clip_exists:
            raise FileNotFoundError(f"Missing rendered clip for shot '{shot_id}': {clip_path}")

        clip_dur, clip_has_audio = (
            probe_media_info(clip_path, ffprobe_bin) if clip_exists else (target_dur, True)
        )
        if clip_dur <= 0.0:
            clip_dur = target_dur

        narration_wav = audio_sub_dir / f"{shot_id}_narration.wav"
        custom_audio = find_custom_shot_recording(recordings_dir, shot_id)

        if dry_run:
            narration_source = "custom" if custom_audio else "dry_run_estimate"
            if custom_audio and ffprobe_bin:
                raw_dur, _ = probe_media_info(custom_audio, ffprobe_bin)
                narr_dur = (raw_dur if raw_dur > 0 else target_dur - 0.7) + breath_lead_sec + breath_tail_sec
            else:
                narr_dur = estimate_poem_line_duration(
                    line_cn, target_dur, breath_lead_sec, breath_tail_sec
                )
        else:
            assert ffmpeg_bin is not None
            if custom_audio:
                pad_and_normalize_audio_with_ffmpeg(
                    ffmpeg_bin, custom_audio, narration_wav, breath_lead_sec, breath_tail_sec
                )
                narration_source = "custom"
            elif line_cn:
                raw_tts_path, tts_engine = try_synthesize_tts_raw(
                    line_cn, audio_sub_dir / f"{shot_id}_tts_raw", tts_voice
                )
                if raw_tts_path is not None:
                    pad_and_normalize_audio_with_ffmpeg(
                        ffmpeg_bin, raw_tts_path, narration_wav, breath_lead_sec, breath_tail_sec
                    )
                    narration_source = tts_engine
                elif allow_silent_tts_fallback:
                    est = estimate_poem_line_duration(
                        line_cn, target_dur, breath_lead_sec, breath_tail_sec
                    )
                    write_silent_wav(narration_wav, est)
                    narration_source = "silent_fallback"
                else:
                    raise RuntimeError(
                        f"No custom audio '{shot_id}_custom.wav' found and no Mandarin TTS engine "
                        f"(`edge-tts` or system TTS) available for shot '{shot_id}'."
                    )
            else:
                write_silent_wav(narration_wav, target_dur)
                narration_source = "silent_fallback"

            probed_narr_dur, _ = probe_media_info(narration_wav, ffprobe_bin)
            narr_dur = probed_narr_dur if probed_narr_dur > 0 else target_dur

        # Ensure slot duration is at least narration duration (and pad narration WAV tail if video min floor > narr_dur)
        slot_sec = max(narr_dur, 1.5)
        if not dry_run and slot_sec > narr_dur + 0.02 and ffmpeg_bin:
            extra_pad = slot_sec - narr_dur
            padded_tmp = audio_sub_dir / f"{shot_id}_narration_aligned.wav"
            pad_and_normalize_audio_with_ffmpeg(ffmpeg_bin, narration_wav, padded_tmp, 0.0, extra_pad)
            padded_tmp.replace(narration_wav)

        is_last = idx == total_shots - 1
        eff_xfade = 0.0 if (is_last or total_shots == 1 or crossfade_sec <= 1e-4) else crossfade_sec
        required_visual_sec = slot_sec + eff_xfade
        speed_factor, clone_pad_sec = compute_visual_alignment(clip_dur, required_visual_sec)

        start_sec = cursor_sec
        end_sec = start_sec + slot_sec
        cursor_sec = end_sec

        shot_plans.append(
            ShotPlan(
                shot_id=shot_id,
                line_cn=line_cn,
                pinyin_tokens=pinyin_tokens,
                clip_path=clip_path,
                clip_exists=clip_exists,
                clip_duration_sec=round(clip_dur, 4),
                clip_has_audio=False if (strip_clip_audio or os.environ.get("GCB_FLOW_STRIP_CLIP_AUDIO", "0") == "1") else clip_has_audio,
                narration_source=narration_source,
                narration_wav_path=narration_wav,
                narration_duration_sec=round(narr_dur, 4),
                target_slot_sec=round(slot_sec, 4),
                required_visual_sec=round(required_visual_sec, 4),
                speed_factor=round(speed_factor, 5),
                clone_pad_sec=round(clone_pad_sec, 4),
                start_sec=round(start_sec, 4),
                end_sec=round(end_sec, 4),
            )
        )

    ass_text = generate_dual_layer_ass_subtitles(manifest, shot_plans, None if dry_run else ass_path)

    ffmpeg_cmd = build_ffmpeg_command(
        ffmpeg_bin or "ffmpeg",
        shot_plans,
        ass_path,
        resolved_output,
        crossfade_sec=crossfade_sec,
        bgm_duck_db=bgm_duck_db,
        canvas=(width, height),
    )

    if not dry_run:
        proc = subprocess.run(
            ffmpeg_cmd,
            cwd=str(ass_path.parent.resolve()),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"FFmpeg assembly failed:\n{proc.stderr.strip()}")

    return {
        "ok": True,
        "dryRun": dry_run,
        "preflight": preflight(ffmpeg_bin, ffprobe_bin),
        "projectId": manifest.get("project_id"),
        "title": title,
        "width": width,
        "height": height,
        "assSubtitlePath": None if dry_run else str(ass_path),
        "assSubtitleContent": ass_text if dry_run else None,
        "outputPath": str(resolved_output),
        "totalDurationSec": round(cursor_sec, 3),
        "bgmDuckDb": bgm_duck_db,
        "crossfadeSec": crossfade_sec,
        "shots": [
            {
                "shotId": sp.shot_id,
                "lineCn": sp.line_cn,
                "narrationSource": sp.narration_source,
                "clipDurationSec": sp.clip_duration_sec,
                "slotDurationSec": sp.target_slot_sec,
                "speedFactor": sp.speed_factor,
                "clonePadSec": sp.clone_pad_sec,
                "startSec": sp.start_sec,
                "endSec": sp.end_sec,
            }
            for sp in shot_plans
        ],
        "ffmpegCommand": ffmpeg_cmd if dry_run else ffmpeg_cmd[:6] + ["..."],
    }


def parse_cli_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Assemble Google Flow Veo 3.1 clips into a tone-marked Pinyin Song-Ci picture-book MP4."
    )
    parser.add_argument("--project-dir", required=True, type=Path, help="FlowStudio project directory")
    parser.add_argument("--manifest", type=Path, default=None, help="Optional explicit manifest.json path")
    parser.add_argument("--output", type=Path, default=None, help="Optional explicit output MP4 path")
    parser.add_argument(
        "--tts-voice",
        default="zh-CN-XiaoshuangNeural",
        help="Mandarin child/warm TTS voice name (default: zh-CN-XiaoshuangNeural)",
    )
    parser.add_argument(
        "--bgm-duck-db",
        type=float,
        default=-16.0,
        help="Baseline dB attenuation applied to Veo ambient audio (default: -16.0)",
    )
    parser.add_argument(
        "--crossfade-sec",
        type=float,
        default=0.35,
        help="Crossfade duration between consecutive shots in seconds (default: 0.35)",
    )
    parser.add_argument("--breath-lead-sec", type=float, default=0.25)
    parser.add_argument("--breath-tail-sec", type=float, default=0.45)
    parser.add_argument("--dry-run", action="store_true", help="Preview ASS and alignment as JSON without changing project files")
    parser.add_argument(
        "--allow-silent-tts-fallback",
        action="store_true",
        help="Allow silent guide audio when neither custom audio nor TTS engine is installed",
    )
    parser.add_argument("--strip-clip-audio", action="store_true", help="Completely mute/strip Veo native clip audio tracks (narration only)")
    parser.add_argument("--json-report", action="store_true", help="Emit single-line JSON summary report on stdout")
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_cli_args(argv)
    try:
        report = assemble_poem_project(
            project_dir=args.project_dir.resolve(),
            manifest_path=args.manifest.resolve() if args.manifest else None,
            output_path=args.output.resolve() if args.output else None,
            tts_voice=args.tts_voice,
            bgm_duck_db=args.bgm_duck_db,
            crossfade_sec=args.crossfade_sec,
            breath_lead_sec=args.breath_lead_sec,
            breath_tail_sec=args.breath_tail_sec,
            dry_run=args.dry_run,
            allow_silent_tts_fallback=args.allow_silent_tts_fallback,
            strip_clip_audio=args.strip_clip_audio,
        )
        if args.json_report:
            print(json.dumps(report, ensure_ascii=False))
        else:
            print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0
    except Exception as exc:  # noqa: BLE001
        err_payload = {"ok": False, "error": str(exc)}
        print(json.dumps(err_payload, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
