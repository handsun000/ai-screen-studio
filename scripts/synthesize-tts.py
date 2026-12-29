"""
Synthesize Korean Neural TTS audio clips for a scenario's narration.json using edge-tts.

- Generates MP3 files in data/<slug>/audio/tts-<sha1_12>.mp3 (content-addressed, immutable) at the exact user-selected speaking rate
  (NEVER artificially speeds up the voice when a script is long!)
- Copies MP3 files to public/narration/<slug>/tts-<sha1_12>.mp3 for Remotion staticFile()
- Measures exact MP3 duration via ffprobe and computes frame-accurate video timeRegions
  (automatic hold for long scripts + manual extraHoldMs stretch/shrink) so narration,
  video frames, camera zoom, and cursor movements stay 100% synchronized.
- Syncs updated narration metadata and timeRegions into data/<slug>/narration.json and data/<slug>/edit-plan.json

Usage:
    python scripts/synthesize-tts.py <slug> [--voice ko-KR-SunHiNeural] [--rate +5%] [--pitch +0Hz]
"""

import asyncio
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import edge_tts

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
PUBLIC_DIR = ROOT_DIR / "public"
LEGACY_CUE_RE = re.compile(r"^cue-(\d+)\.mp3$", re.IGNORECASE)


def build_tts_hash_filename(tts_sig: str, is_inserted: bool = False) -> str:
    sig_hash = hashlib.sha1(tts_sig.encode("utf-8")).hexdigest()[:12]
    return f"ins_tts-{sig_hash}.mp3" if is_inserted else f"tts-{sig_hash}.mp3"


def get_audio_duration_ms(mp3_path: Path) -> int:
    try:
        res = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                str(mp3_path),
            ],
            capture_output=True,
            text=True,
            timeout=10,
        )
        val = float((res.stdout or "").strip())
        if val > 0:
            return round(val * 1000)
    except Exception:
        pass
    return 2000


def copy_file_safe_windows(src: Path, dst: Path, prefer_hardlink: bool = False):
    if not src.exists():
        return
    try:
        if dst.exists() and os.path.samefile(src, dst):
            return
    except OSError:
        pass

    old_dst = dst.with_suffix(dst.suffix + ".old")
    if dst.exists():
        try:
            dst.unlink()
        except OSError:
            try:
                if old_dst.exists():
                    old_dst.unlink()
                dst.rename(old_dst)
            except OSError:
                pass

    if prefer_hardlink:
        try:
            os.link(src, dst)
            if old_dst.exists():
                try:
                    old_dst.unlink()
                except OSError:
                    pass
            return
        except OSError:
            pass

    try:
        shutil.copy2(src, dst)
    except OSError:
        pass

    if old_dst.exists():
        try:
            old_dst.unlink()
        except OSError:
            pass


async def synthesize_single_cue(text: str, voice: str, rate: str, pitch: str, out_path: Path):
    tmp_path = out_path.with_suffix(".tmp.mp3")
    communicate = edge_tts.Communicate(text=text, voice=voice, rate=rate, pitch=pitch)
    await communicate.save(str(tmp_path))
    copy_file_safe_windows(tmp_path, out_path, prefer_hardlink=False)
    try:
        tmp_path.unlink()
    except OSError:
        pass


def compute_time_regions_and_sync_cues(cues: list[dict], raw_total_ms: int, fps: int = 60, intro_baked_ms: int = 0) -> tuple[list[dict], int, int]:
    raw_total_ms = max(1000, int(round(raw_total_ms)))
    raw_total_frames = max(1, int(round((raw_total_ms / 1000.0) * fps)))

    if not cues:
        default_regions = [
            {
                "videoStartFrame": 0,
                "videoEndFrame": raw_total_frames,
                "compStartFrame": 0,
                "compEndFrame": raw_total_frames,
                "speed": 1.0,
            }
        ]
        return default_regions, raw_total_frames, raw_total_frames

    # 1. Ensure each cue has a raw video anchor (videoStartMs)
    for cue in cues:
        v_start = cue.get("videoStartMs")
        if v_start is None:
            v_start = cue.get("startMs", 0)
        cue["videoStartMs"] = max(0, min(raw_total_ms - 150, int(round(v_start))))
        cue["extraHoldMs"] = int(round(cue.get("extraHoldMs") or 0))

    cues.sort(key=lambda c: c.get("videoStartMs", 0))
    min_v = 0
    for idx, cue in enumerate(cues):
        cue["id"] = idx + 1
        if cue["videoStartMs"] < min_v:
            cue["videoStartMs"] = min(raw_total_ms - 100, min_v)
        min_v = cue["videoStartMs"] + 100

    def ms_to_raw_f(ms: int) -> int:
        return max(0, min(raw_total_frames, int(round((ms / 1000.0) * fps))))

    time_regions: list[dict] = []
    comp_cursor_f = 0

    first_v_f = ms_to_raw_f(cues[0]["videoStartMs"])
    if first_v_f > 0:
        time_regions.append(
            {
                "videoStartFrame": 0,
                "videoEndFrame": first_v_f,
                "compStartFrame": 0,
                "compEndFrame": first_v_f,
                "speed": 1.0,
            }
        )
        comp_cursor_f = first_v_f

    n_cues = len(cues)
    for i, cue in enumerate(cues):
        v_start_ms = cue["videoStartMs"]
        v_end_ms = cues[i + 1]["videoStartMs"] if (i + 1 < n_cues) else max(v_start_ms + 200, raw_total_ms)
        v_end_ms = max(v_start_ms + 100, v_end_ms)
        cue["videoEndMs"] = v_end_ms

        raw_gap_ms = max(100, v_end_ms - v_start_ms)
        audio_dur_ms = int(round(cue.get("audioDurationMs") or 0))
        speech_pad_ms = 260 if (i == n_cues - 1) else 180
        min_speech_window_ms = (audio_dur_ms + speech_pad_ms) if audio_dur_ms > 0 else 400

        is_baked_intro_cue = (
            (i == 0 or (bool(cue.get("isIntro")) and v_start_ms < max(1000, intro_baked_ms - 200)))
            and (
                intro_baked_ms > 0
                or (bool(cue.get("isIntro")) and raw_gap_ms >= max(3800, audio_dur_ms + 200))
            )
        )

        auto_hold_ms = 0 if is_baked_intro_cue else max(0, min_speech_window_ms - raw_gap_ms)
        extra_hold_ms = 0 if is_baked_intro_cue else int(round(cue.get("extraHoldMs") or 0))

        base_window_ms = raw_gap_ms if is_baked_intro_cue else max(raw_gap_ms, min_speech_window_ms)
        min_allowed_window_ms = (
            raw_gap_ms
            if is_baked_intro_cue
            else max(min_speech_window_ms, max(300, int(round(raw_gap_ms * 0.25))))
        )
        comp_gap_ms = raw_gap_ms if is_baked_intro_cue else max(min_allowed_window_ms, base_window_ms + extra_hold_ms)
        effective_delta_ms = comp_gap_ms - raw_gap_ms

        cue["autoHoldMs"] = auto_hold_ms
        cue["extraHoldMs"] = extra_hold_ms
        cue["effectiveDeltaMs"] = effective_delta_ms
        cue["playbackRate"] = 1.0

        v_start_f = ms_to_raw_f(v_start_ms)
        v_end_f = raw_total_frames if (i == n_cues - 1) else ms_to_raw_f(v_end_ms)
        if v_end_f <= v_start_f:
            v_end_f = min(raw_total_frames, v_start_f + 1)

        raw_frames = max(1, v_end_f - v_start_f)
        comp_frames = raw_frames if is_baked_intro_cue else max(1, int(round((comp_gap_ms / 1000.0) * fps)))
        delta_frames = comp_frames - raw_frames

        cue["startMs"] = int(round((comp_cursor_f / float(fps)) * 1000.0))
        cue_dur_for_sub = audio_dur_ms if audio_dur_ms > 0 else min(comp_gap_ms, 2500)
        cue["endMs"] = cue["startMs"] + cue_dur_for_sub
        cue["compStartMs"] = cue["startMs"]
        cue["compEndMs"] = cue["endMs"]

        if abs(delta_frames) <= 1:
            speed = round(float(raw_frames) / float(comp_frames), 5)
            time_regions.append(
                {
                    "videoStartFrame": v_start_f,
                    "videoEndFrame": v_end_f,
                    "compStartFrame": comp_cursor_f,
                    "compEndFrame": comp_cursor_f + comp_frames,
                    "speed": speed,
                    "cueId": cue["id"],
                }
            )
        elif delta_frames > 1:
            is_intro = bool(cue.get("isIntro") or (i == 0 and v_start_ms <= 600))
            hold_raw_f = (
                1
                if is_intro
                else min(max(2, int(round(0.08 * fps))), max(1, raw_frames // 4))
            )
            if is_intro:
                hold_v_start = v_start_f
                hold_v_end = min(v_end_f, v_start_f + hold_raw_f)
            else:
                tail_glide_f = min(int(round(0.45 * fps)), max(0, raw_frames - hold_raw_f - 2))
                hold_v_end = v_end_f - tail_glide_f
                hold_v_start = max(v_start_f, hold_v_end - hold_raw_f)

            pre_raw_f = hold_v_start - v_start_f
            act_hold_raw_f = max(1, hold_v_end - hold_v_start)
            post_raw_f = v_end_f - hold_v_end
            hold_comp_f = act_hold_raw_f + delta_frames
            c_cur = comp_cursor_f

            if pre_raw_f > 0:
                time_regions.append(
                    {
                        "videoStartFrame": v_start_f,
                        "videoEndFrame": hold_v_start,
                        "compStartFrame": c_cur,
                        "compEndFrame": c_cur + pre_raw_f,
                        "speed": 1.0,
                        "cueId": cue["id"],
                    }
                )
                c_cur += pre_raw_f

            time_regions.append(
                {
                    "videoStartFrame": hold_v_start,
                    "videoEndFrame": hold_v_end,
                    "compStartFrame": c_cur,
                    "compEndFrame": c_cur + hold_comp_f,
                    "speed": round(float(act_hold_raw_f) / float(hold_comp_f), 5),
                    "cueId": cue["id"],
                }
            )
            c_cur += hold_comp_f

            if post_raw_f > 0:
                time_regions.append(
                    {
                        "videoStartFrame": hold_v_end,
                        "videoEndFrame": v_end_f,
                        "compStartFrame": c_cur,
                        "compEndFrame": c_cur + post_raw_f,
                        "speed": 1.0,
                        "cueId": cue["id"],
                    }
                )
                c_cur += post_raw_f
        else:
            speed = round(float(raw_frames) / float(comp_frames), 5)
            time_regions.append(
                {
                    "videoStartFrame": v_start_f,
                    "videoEndFrame": v_end_f,
                    "compStartFrame": comp_cursor_f,
                    "compEndFrame": comp_cursor_f + comp_frames,
                    "speed": speed,
                    "cueId": cue["id"],
                }
            )

        comp_cursor_f += comp_frames

    total_comp_frames = max(1, comp_cursor_f)
    return time_regions, total_comp_frames, raw_total_frames


async def process_narration(
    slug: str,
    override_voice: str | None = None,
    override_rate: str | None = None,
    override_pitch: str | None = None,
    tts_only: bool = False,
):
    scenario_dir = DATA_DIR / slug
    narration_path = scenario_dir / "narration.json"
    if not narration_path.exists():
        print(f"[TTS] narration.json not found for '{slug}'")
        return False

    with open(narration_path, encoding="utf-8") as f:
        narration = json.load(f)

    voice = override_voice or narration.get("voice") or "ko-KR-SunHiNeural"
    base_rate = override_rate or narration.get("rate") or "+5%"
    base_pitch = override_pitch or narration.get("pitch") or "+0Hz"

    narration["voice"] = voice
    narration["rate"] = base_rate
    narration["pitch"] = base_pitch

    cues = narration.get("cues") or []
    audio_dir = scenario_dir / "audio"
    public_audio_dir = PUBLIC_DIR / "narration" / slug
    audio_dir.mkdir(parents=True, exist_ok=True)
    public_audio_dir.mkdir(parents=True, exist_ok=True)

    # Sort cues by videoStartMs (or startMs if videoStartMs is not set yet)
    for cue in cues:
        if cue.get("videoStartMs") is None:
            cue["videoStartMs"] = cue.get("startMs", 0)
    cues.sort(key=lambda c: c.get("videoStartMs", 0))
    for idx, cue in enumerate(cues):
        cue["id"] = idx + 1

    # Synthesize cues at the exact user-selected base_rate & base_pitch (never artificially sped up!)
    # Content-addressed filenames (tts-<sha1_12>.mp3) prevent slot-shift collisions across insert/cut/undo edits.
    legacy_slot_shifted_from_id: int | None = None
    for cue in cues:
        text = (cue.get("text") or "").strip()
        if not text:
            continue
        prev_audio = str(cue.get("audioFile") or "")
        if not prev_audio:
            continue
        prev_base = Path(prev_audio).name
        m_leg = LEGACY_CUE_RE.match(prev_base)
        if not m_leg:
            continue
        prev_path = audio_dir / prev_base
        cue_id = int(cue["id"])
        is_shifted = (
            int(m_leg.group(1)) != cue_id
            or not prev_path.exists()
            or prev_path.stat().st_size <= 100
            or (
                bool(cue.get("audioDurationMs"))
                and abs(get_audio_duration_ms(prev_path) - int(cue["audioDurationMs"])) > 150
            )
        )
        if is_shifted:
            if legacy_slot_shifted_from_id is None or cue_id < legacy_slot_shifted_from_id:
                legacy_slot_shifted_from_id = cue_id

    tasks = []
    queued_paths: set[Path] = set()
    cue_paths: list[tuple[dict, Path, bool]] = []
    for cue in cues:
        text = (cue.get("text") or "").strip()
        if not text:
            continue
        prev_audio = str(cue.get("audioFile") or "")
        prev_base = Path(prev_audio).name if prev_audio else ""
        is_inserted = prev_base.startswith("ins_")
        tts_sig = f"{voice}|{base_rate}|{base_pitch}|{text}"
        mp3_name = build_tts_hash_filename(tts_sig, is_inserted=is_inserted)
        mp3_path = audio_dir / mp3_name
        rel_public = f"narration/{slug}/{mp3_name}"

        if mp3_path.exists() and mp3_path.stat().st_size > 100:
            needs_probe = (
                not bool(cue.get("audioDurationMs"))
                or cue.get("audioFile") != rel_public
                or cue.get("_ttsSig") != tts_sig
            )
        else:
            prev_path = (audio_dir / prev_base) if prev_base else None
            m_prev = LEGACY_CUE_RE.match(prev_base) if prev_base else None
            can_migrate = (
                prev_path is not None
                and prev_path.exists()
                and prev_path.stat().st_size > 100
                and cue.get("_ttsSig") == tts_sig
                and bool(cue.get("audioDurationMs"))
                and (
                    m_prev is None
                    or (
                        (legacy_slot_shifted_from_id is None or int(cue["id"]) < legacy_slot_shifted_from_id)
                        and int(m_prev.group(1)) == int(cue["id"])
                    )
                )
                and abs(get_audio_duration_ms(prev_path) - int(cue["audioDurationMs"])) <= 150
            )
            if can_migrate and prev_path is not None:
                copy_file_safe_windows(prev_path, mp3_path, prefer_hardlink=False)
                needs_probe = True
            else:
                if mp3_path not in queued_paths:
                    tasks.append(synthesize_single_cue(text, voice, base_rate, base_pitch, mp3_path))
                    queued_paths.add(mp3_path)
                needs_probe = True

        cue["_ttsSig"] = tts_sig
        cue_paths.append((cue, mp3_path, needs_probe))

    if tasks:
        await asyncio.gather(*tasks)

    for cue, mp3_path, needs_probe in cue_paths:
        dur_ms = get_audio_duration_ms(mp3_path) if needs_probe or not cue.get("audioDurationMs") else int(cue["audioDurationMs"])
        cue["audioDurationMs"] = dur_ms
        cue["playbackRate"] = 1.0
        rel_public = f"narration/{slug}/{mp3_path.name}"
        pub_target = public_audio_dir / mp3_path.name
        if needs_probe or not pub_target.exists():
            copy_file_safe_windows(mp3_path, pub_target, prefer_hardlink=True)
        cue["audioFile"] = rel_public

    if tts_only:
        with open(narration_path, "w", encoding="utf-8") as f:
            json.dump(narration, f, indent=2, ensure_ascii=False)
        print(
            f"[TTS] Synthesized {len(cue_paths)} cues for '{slug}' "
            f"(tts-only mode: voice={voice}, rate={base_rate}, pitch={base_pitch})"
        )
        return True

    # Determine raw video duration from moments.json or edit-plan.json
    raw_total_ms = 15000
    fps = 60
    moments_path = scenario_dir / "moments.json"
    edit_plan_path = scenario_dir / "edit-plan.json"
    edit_plan = None

    if edit_plan_path.exists():
        try:
            with open(edit_plan_path, encoding="utf-8") as ef:
                edit_plan = json.load(ef)
            fps = int(edit_plan.get("fps") or 60)
            raw_frames = edit_plan.get("rawDurationFrames") or edit_plan.get("totalDurationFrames")
            if raw_frames:
                raw_total_ms = int(round((float(raw_frames) / float(fps)) * 1000.0))
        except Exception:
            pass

    if moments_path.exists():
        try:
            with open(moments_path, encoding="utf-8") as mf:
                m_data = json.load(mf)
            m_dur = (m_data.get("metadata") or {}).get("totalDurationMs")
            if m_dur and int(m_dur) > 0:
                raw_total_ms = int(m_dur)
        except Exception:
            pass

    intro_baked_ms = int(narration.get("bakedIntroDurationMs") or 0) if narration.get("introBakedIntoVideo") else 0
    time_regions, total_comp_frames, raw_total_frames = compute_time_regions_and_sync_cues(
        cues, raw_total_ms, fps, intro_baked_ms
    )

    with open(narration_path, "w", encoding="utf-8") as f:
        json.dump(narration, f, indent=2, ensure_ascii=False)

    # Also embed synced narration & timeRegions into edit-plan.json so Remotion gets updated timeline immediately
    if edit_plan is not None:
        try:
            edit_plan["rawDurationFrames"] = raw_total_frames
            edit_plan["totalDurationFrames"] = total_comp_frames
            edit_plan["timeRegions"] = time_regions
            edit_plan["narration"] = narration
            with open(edit_plan_path, "w", encoding="utf-8") as ef:
                json.dump(edit_plan, ef, indent=2, ensure_ascii=False)
        except Exception as e:
            print(f"[TTS] Warning updating edit-plan.json: {e}")

    stretch_sec = (total_comp_frames - raw_total_frames) / float(fps)
    print(
        f"[TTS] Synthesized {len(cue_paths)} cues for '{slug}' "
        f"(voice={voice}, rate={base_rate}, pitch={base_pitch}, "
        f"raw={raw_total_frames / fps:.1f}s -> synced={total_comp_frames / fps:.1f}s, delta={stretch_sec:+.1f}s)"
    )
    return True


def main():
    if len(sys.argv) < 2:
        print("Usage: python scripts/synthesize-tts.py <slug> [--voice ko-KR-SunHiNeural] [--rate +5%] [--pitch +0Hz]")
        sys.exit(1)

    slug = sys.argv[1].strip()
    voice = None
    rate = None
    pitch = None
    tts_only = "--tts-only" in sys.argv
    for i, arg in enumerate(sys.argv):
        if arg == "--voice" and i + 1 < len(sys.argv):
            voice = sys.argv[i + 1]
        elif arg == "--rate" and i + 1 < len(sys.argv):
            rate = sys.argv[i + 1]
        elif arg == "--pitch" and i + 1 < len(sys.argv):
            pitch = sys.argv[i + 1]

    ok = asyncio.run(process_narration(slug, voice, rate, pitch, tts_only=tts_only))
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
