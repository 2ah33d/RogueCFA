import os
import re
import time
import threading
import datetime
import subprocess
import requests
import modal

# Define lightweight Debian image with FFmpeg, requests, and streamlink installed (CPU-only, $0.086/hr)
app_image = (
    modal.Image.debian_slim()
    .apt_install("ffmpeg")
    .pip_install("requests", "streamlink")
)

app = modal.App("roguefa-live-capture")

PRIMARY_STREAM_URL = os.environ.get("BNN_LIVE_STREAM_URL") or "https://playerservices.streamtheworld.com/api/livestream-redirect/TV_BNN_ADP.m3u8"
FALLBACK_STREAM_URLS = [
    "https://playerservices.streamtheworld.com/api/livestream-redirect/TV_BNN_ADP.aac",
    "https://playerservices.streamtheworld.com/api/livestream-redirect/TV_BNNAAC.aac",
    "https://playerservices.streamtheworld.com/api/livestream-redirect/TV_BNNAAC.m3u8",
]

# Groq Free Tier (on_demand) enforces a hard 1,800 audio-seconds/hour (ASPH) ceiling per Whisper model.
# We cap every part at <= 1,560s (26.0 mins) — guaranteeing >= 240s (4 full minutes) of safety margin below 1,800s.
GROQ_PART_MAX_SECONDS = 1560
GROQ_AUDIO_FILTER = "silenceremove=stop_periods=-1:stop_duration=0.55:stop_threshold=-35dB,atempo=1.15"


def resolve_and_verify_stream(url: str) -> str:
    """Follow HTTP 302 redirects to find and verify the active live edge server node (e.g. 18153, 29313)."""
    try:
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            "Referer": "https://www.bnnbloomberg.ca/"
        }
        res = requests.get(url, headers=headers, allow_redirects=True, timeout=12)
        if res.status_code == 200 and res.url:
            print(f"Resolved & verified live stream: {url} -> {res.url} (Status: {res.status_code})")
            return res.url
        else:
            print(f"Candidate {url} resolved to dead/forbidden node {res.url} (HTTP {res.status_code}). Skipping.")
            return None
    except Exception as err:
        print(f"Warning: Stream resolution failed for {url}: {err}")
    return None


def probe_audio_duration_secs(filepath: str) -> float:
    """Return exact duration in seconds of a media file using ffprobe."""
    try:
        out = subprocess.check_output(
            [
                "ffprobe", "-v", "error",
                "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1",
                filepath,
            ],
            timeout=15,
            text=True,
        ).strip()
        return round(float(out), 1)
    except Exception:
        return 0.0


def compress_part_for_groq(
    input_path: str,
    output_path: str,
    max_secs: int = GROQ_PART_MAX_SECONDS,
    seek_start: float = 0.0,
    input_duration: float = 0.0,
) -> tuple[float, float]:
    """
    Compress an audio segment to 48kbps mono AAC with dead-air removal + gentle 1.12x tempo
    and a strict hard clamp at max_secs (1,560s) so Groq's 1,800s ASPH limit is never approached.
    Returns (file_size_mb, duration_secs).
    """
    cmd = ["ffmpeg", "-y", "-err_detect", "ignore_err"]
    if seek_start > 0:
        cmd += ["-ss", f"{seek_start:.1f}"]
    if input_duration > 0:
        cmd += ["-t", f"{input_duration:.1f}"]
    cmd += [
        "-i", input_path,
        "-af", GROQ_AUDIO_FILTER,
        "-t", str(max_secs),
        "-vn",
        "-c:a", "aac",
        "-b:a", "48k",
        "-ac", "1",
        output_path,
    ]
    subprocess.run(cmd, check=True)
    size_mb = round(os.path.getsize(output_path) / (1024 * 1024), 2)
    dur_secs = probe_audio_duration_secs(output_path)
    margin = round(1800.0 - dur_secs, 1) if dur_secs > 0 else 1800 - max_secs
    print(f"Prepared Groq audio part '{output_path}': {size_mb:.2f} MB, {dur_secs:.1f}s (safety margin: +{margin:.1f}s under 1800s ASPH limit)")
    return size_mb, dur_secs


def upload_to_supabase_storage(filepath: str, dest_filename: str, supabase_url: str, supabase_key: str, bucket_name: str = "marketcall-audio") -> str:
    """Upload an audio file to Supabase Storage with retry and return its public URL."""
    storage_upload_url = f"{supabase_url.rstrip('/')}/storage/v1/object/{bucket_name}/{dest_filename}"
    last_err = None
    for attempt in range(1, 4):
        try:
            with open(filepath, "rb") as f:
                upload_res = requests.post(
                    storage_upload_url,
                    headers={
                        "Authorization": f"Bearer {supabase_key}",
                        "Content-Type": "audio/mp4",
                        "x-upsert": "true",
                    },
                    data=f,
                    timeout=120,
                )
            if upload_res.status_code in (200, 201):
                public_url = f"{supabase_url.rstrip('/')}/storage/v1/object/public/{bucket_name}/{dest_filename}"
                print(f"Uploaded '{dest_filename}' -> {public_url}")
                return public_url
            last_err = f"HTTP {upload_res.status_code}: {upload_res.text}"
        except Exception as exc:
            last_err = str(exc)
        time.sleep(2)
    raise RuntimeError(f"Failed to upload '{dest_filename}' to Supabase Storage: {last_err}")


def post_vercel_webhook(webhook_url: str, api_secret: str, payload: dict, timeout_secs: int = 90) -> bool:
    """POST capture/part notification to Vercel /api/ingest with retries."""
    for attempt in range(1, 4):
        try:
            response = requests.post(
                webhook_url,
                json=payload,
                headers={"Authorization": f"Bearer {api_secret}"},
                timeout=timeout_secs,
            )
            response.raise_for_status()
            print(f"Vercel webhook (part={payload.get('part', 'full')}) responded HTTP {response.status_code}")
            return True
        except Exception as err:
            print(f"Webhook attempt {attempt} (part={payload.get('part', 'full')}) failed: {err}")
            time.sleep(3)
    return False


def parse_rss_item_title_date(title: str) -> str:
    """Strictly parse (Month DD, YYYY) from BNN RSS episode title -> YYYY-MM-DD, or return None."""
    if not title:
        return None
    title_date_m = re.search(r'\(([A-Za-z]+\.?\s+\d{1,2},\s+\d{4})\)', title)
    if title_date_m:
        raw_title_date = title_date_m.group(1).replace('.', '')
        for fmt in ("%B %d, %Y", "%b %d, %Y"):
            try:
                return datetime.datetime.strptime(raw_title_date, fmt).strftime("%Y-%m-%d")
            except Exception:
                pass
    iso_m = re.search(r'\b(202\d-\d{2}-\d{2})\b', title)
    if iso_m:
        return iso_m.group(1)
    return None


def get_easter_sunday(year: int) -> datetime.date:
    """Calculate Easter Sunday for a given year using Meeus/Jones/Butcher algorithm."""
    a = year % 19
    b = year // 100
    c = year % 100
    d = b // 4
    e = b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i = c // 4
    k = c % 4
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month = (h + l - 7 * m + 114) // 31
    day = ((h + l - 7 * m + 114) % 31) + 1
    return datetime.date(year, month, day)


def get_nth_weekday_of_month(year: int, month: int, weekday: int, n: int) -> datetime.date:
    """Find nth weekday of a month (weekday: 0=Mon, 1=Tue... 6=Sun)."""
    d = datetime.date(year, month, 1)
    count = 0
    while d.month == month:
        if d.weekday() == weekday:
            count += 1
            if count == n:
                return d
        d += datetime.timedelta(days=1)
    return None


def is_canadian_market_holiday(date_str: str) -> bool:
    """Check if date is a statutory Canadian TSX exchange holiday (BNN produces no live Market Call)."""
    try:
        d = datetime.date.fromisoformat(date_str)
    except Exception:
        return False
    if d.weekday() in (5, 6):
        return True
    year = d.year
    holidays = set()
    holidays.add(datetime.date(year, 1, 1))  # New Year's Day
    family_day = get_nth_weekday_of_month(year, 2, 0, 3)  # 3rd Mon in Feb
    if family_day:
        holidays.add(family_day)
    easter = get_easter_sunday(year)
    holidays.add(easter - datetime.timedelta(days=2))  # Good Friday
    v_day = datetime.date(year, 5, 24)
    while v_day.weekday() != 0:
        v_day -= datetime.timedelta(days=1)
    holidays.add(v_day)  # Victoria Day
    holidays.add(datetime.date(year, 7, 1))  # Canada Day
    civic_day = get_nth_weekday_of_month(year, 8, 0, 1)  # Civic Holiday (1st Mon in Aug)
    if civic_day:
        holidays.add(civic_day)
    labour_day = get_nth_weekday_of_month(year, 9, 0, 1)  # Labour Day (1st Mon in Sep)
    if labour_day:
        holidays.add(labour_day)
    thanksgiving = get_nth_weekday_of_month(year, 10, 0, 2)  # Thanksgiving (2nd Mon in Oct)
    if thanksgiving:
        holidays.add(thanksgiving)
    xmas = datetime.date(year, 12, 25)
    xmas_wd = xmas.weekday()  # 0=Mon ... 4=Fri, 5=Sat, 6=Sun
    if xmas_wd == 4:  # Friday -> Boxing Day (Sat Dec 26) observed Monday Dec 28
        holidays.add(xmas)
        holidays.add(datetime.date(year, 12, 28))
    elif xmas_wd == 5:  # Saturday -> Christmas & Boxing Day observed Mon Dec 27 & Tue Dec 28
        holidays.add(datetime.date(year, 12, 27))
        holidays.add(datetime.date(year, 12, 28))
    elif xmas_wd == 6:  # Sunday -> Christmas & Boxing Day observed Mon Dec 26 & Tue Dec 27
        holidays.add(datetime.date(year, 12, 26))
        holidays.add(datetime.date(year, 12, 27))
    else:
        holidays.add(xmas)
        holidays.add(datetime.date(year, 12, 26))
    return d in holidays


@app.function(
    image=app_image,
    # Runs Mon-Fri at 11:59 AM ET (captures 12:00 PM - 12:59:12 PM ET live broadcast with parallel mid-show Part 1 transcription)
    schedule=modal.Cron("59 11 * * 1-5", timezone="America/New_York"),
    timeout=3900,  # 65 minutes max execution time
    secrets=[modal.Secret.from_name("roguecfa-secrets")],
    nonpreemptible=True,  # Dedicated instance prevents cloud eviction mid-broadcast
    retries=0,            # Never blindly retry/restart live capture after broadcast ends
)
def run_live_capture(duration_secs: int = 3560, target_date: str = None, skip_rss: bool = True, is_test: bool = False):
    webhook_url = os.environ.get("VERCEL_WEBHOOK_URL", "https://roguefa.vercel.app/api/ingest")
    supabase_url = os.environ.get("SUPABASE_URL", "")
    supabase_key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or os.environ.get("SUPABASE_KEY", "")
    api_secret = os.environ.get("API_SECRET") or os.environ.get("CRON_SECRET")

    if not api_secret:
        raise RuntimeError("Neither API_SECRET nor CRON_SECRET is set in modal.Secret('roguecfa-secrets')")
    if not supabase_url or not supabase_key:
        raise RuntimeError("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in modal.Secret('roguecfa-secrets')")

    eastern_tz = None
    now_et = None
    try:
        import zoneinfo
        eastern_tz = zoneinfo.ZoneInfo("America/New_York")
        now_et = datetime.datetime.now(eastern_tz)
    except Exception:
        pass

    if target_date and re.match(r"^\d{4}-\d{2}-\d{2}$", target_date):
        today_str = target_date
    else:
        if now_et is not None:
            today_dt = now_et.date()
            if now_et.hour < 11:
                today_dt -= datetime.timedelta(days=1)
            if today_dt.weekday() == 5:  # Saturday -> Friday
                today_dt -= datetime.timedelta(days=1)
            elif today_dt.weekday() == 6:  # Sunday -> Friday
                today_dt -= datetime.timedelta(days=2)
            today_str = today_dt.strftime("%Y-%m-%d")
        else:
            today_str = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=5)).strftime("%Y-%m-%d")

    # Canadian Exchange / TSX Market Holiday Guard
    if not is_test and is_canadian_market_holiday(today_str):
        print(f"Skipping live capture: {today_str} is a Canadian exchange holiday (TSX closed).")
        return {
            "status": "skipped_holiday",
            "date": today_str,
            "message": f"TSX exchange holiday: {today_str} produces no live Market Call programming"
        }

    # Trim pre-noon 11:59 AM commercial break: wait until 11:59:54 AM ET before opening Streamlink
    if not is_test and now_et is not None and now_et.hour == 11 and now_et.minute == 59 and now_et.second < 54:
        wait_pre = 54 - now_et.second
        print(f"Waiting {wait_pre}s until 11:59:54 ET to skip pre-noon commercials...")
        time.sleep(wait_pre)
        now_et = datetime.datetime.now(eastern_tz)

    # Broadcast Ceiling Guard:
    # BNN Market Call's final Top Picks & sign-off conclude by ~12:58:15 PM ET, followed by commercials until 1:00 PM ET.
    # Ending Streamlink at 12:59:12 PM ET captures 100% of the show and leaves 48s before 1:00 PM ET so Part 2 Whisper
    # + Claude Haiku 5.5 synthesis completes right around 1:00:00 PM ET (11:00:00 AM MST).
    capture_duration = duration_secs
    if not is_test and now_et is not None:
        hard_ceiling_et = now_et.replace(hour=13, minute=1, second=0, microsecond=0)
        if int((hard_ceiling_et - now_et).total_seconds()) <= 0:
            raise RuntimeError(
                f"Market Call broadcast for {today_str} has already ended at 1:00 PM ET "
                f"(current time: {now_et.strftime('%H:%M:%S')} ET). Aborting live capture."
            )

        preferred_end_et = now_et.replace(hour=12, minute=59, second=12, microsecond=0)
        seconds_until_end = int((preferred_end_et - now_et).total_seconds())
        if seconds_until_end < 900:
            seconds_until_hard = int((hard_ceiling_et - now_et).total_seconds())
            if seconds_until_hard < 900:
                raise RuntimeError(
                    f"Insufficient broadcast time remaining ({seconds_until_hard}s left before 1:01 PM ET). Aborting."
                )
            seconds_until_end = seconds_until_hard
            preferred_end_et = hard_ceiling_et

        capture_duration = min(duration_secs, seconds_until_end)
        print(f"Wall-clock guard: Current ET is {now_et.strftime('%H:%M:%S')}. "
              f"Clamping capture duration to {capture_duration}s (ends at {preferred_end_et.strftime('%H:%M:%S')} ET).")
    elif is_test:
        print(f"Test mode active: Capturing exactly {capture_duration}s (wall-clock ceiling bypassed).")

    prefix = "test-" if is_test else ""
    raw_filename = f"test_raw_{today_str}.aac" if is_test else "raw_marketcall.aac"
    compressed_filename = f"{prefix}marketcall-{today_str}.m4a"
    part1_filename = f"{prefix}marketcall-{today_str}-part1.m4a"
    part2_filename = f"{prefix}marketcall-{today_str}-part2.m4a"

    print(f"=== Beginning Modal CPU Parallel Live Capture for date: {today_str} (skip_rss={skip_rss}, is_test={is_test}) ===")

    capture_success = False
    part1_state = {
        "dispatched": False,
        "byte_offset": 0,
        "public_url": None,
        "size_mb": 0.0,
        "duration_secs": 0.0,
        "thread": None,
    }

    def _part1_worker(byte_cutoff: int):
        """Background worker: snapshots Part 1 while Streamlink keeps recording Part 2 uninterrupted."""
        try:
            raw_part1_path = f"raw_part1_{today_str}.aac"
            with open(raw_filename, "rb") as src, open(raw_part1_path, "wb") as dst:
                remaining_bytes = byte_cutoff
                while remaining_bytes > 0:
                    chunk = src.read(min(1024 * 1024, remaining_bytes))
                    if not chunk:
                        break
                    dst.write(chunk)
                    remaining_bytes -= len(chunk)

            p1_mb, p1_dur = compress_part_for_groq(raw_part1_path, part1_filename, max_secs=GROQ_PART_MAX_SECONDS)
            p1_url = upload_to_supabase_storage(part1_filename, part1_filename, supabase_url, supabase_key)
            part1_state["public_url"] = p1_url
            part1_state["size_mb"] = p1_mb
            part1_state["duration_secs"] = p1_dur

            if not is_test:
                print(f"[Parallel Mid-Broadcast] Dispatching Part 1 ({p1_dur:.1f}s) to Vercel /api/ingest for immediate Whisper transcription...")
                post_vercel_webhook(
                    webhook_url,
                    api_secret,
                    {
                        "show": "Market Call",
                        "episodeDate": today_str,
                        "part": 1,
                        "audioUrl": p1_url,
                        "audioSizeMb": p1_mb,
                        "audioDurationSec": p1_dur,
                        "source": "modal_live_audio_part1",
                    },
                    timeout_secs=120,
                )
        except Exception as p1_err:
            print(f"[Parallel Mid-Broadcast] Warning: Part 1 background processing failed (will recover at end of show): {p1_err}")

    # Optional Primary RSS download (only when skip_rss=False)
    if not skip_rss:
        try:
            rss_url = "https://www.omnycontent.com/d/playlist/4809bc8a-e41a-405c-93da-a8cf011df2f4/fcfd42e4-d5c6-4b4a-8c62-ae32016f1b9a/4ecaf48c-23a4-4f5e-84b3-ae3201711923/podcast.rss"
            rss_res = requests.get(rss_url, timeout=15)
            items = re.findall(r'<item>([\s\S]*?)</item>', rss_res.text)
            selected_audio_url = None
            selected_title = None

            for item in items:
                title_m = re.search(r'<title>([^<]+)</title>', item)
                enc_m = re.search(r'<enclosure[^>]+url=["\']([^"\']+)["\']', item)
                if enc_m:
                    url = enc_m.group(1).replace("&amp;", "&")
                    title = title_m.group(1) if title_m else ""
                    parsed_title_date = parse_rss_item_title_date(title)
                    if today_str:
                        if parsed_title_date == today_str:
                            selected_audio_url = url
                            selected_title = title
                            break
                    else:
                        selected_audio_url = url
                        selected_title = title
                        break

            if selected_audio_url:
                print(f"Downloading BNN Market Call audio from RSS feed ({selected_title}): {selected_audio_url}")
                dl_res = requests.get(selected_audio_url, timeout=120)
                with open(raw_filename, "wb") as f:
                    f.write(dl_res.content)
                capture_success = True
        except Exception as rss_err:
            print(f"Primary RSS audio download skipped/failed: {rss_err}. Proceeding to live stream capture...")

    # Live Stream Capture via Streamlink (with mid-broadcast parallel Part 1 snapshot at ~12:28:30 PM ET)
    _capture_start = time.monotonic()
    MODAL_TIMEOUT = 3900
    SAFETY_MARGIN = 180

    # Determine when to cut Part 1 (~28.5 minutes into 1-hour broadcast, or midpoint for >= 120s tests)
    enable_parallel_split = capture_duration >= 120
    part1_trigger_elapsed = 1710 if (not is_test and capture_duration >= 2400) else (capture_duration // 2)

    if not capture_success:
        candidate_urls = [PRIMARY_STREAM_URL] + [u for u in FALLBACK_STREAM_URLS if u != PRIMARY_STREAM_URL]
        min_bytes_expected = 50_000 if is_test else 1_000_000

        for candidate_url in candidate_urls:
            if capture_success:
                break

            resolved_url = resolve_and_verify_stream(candidate_url)
            if not resolved_url:
                print(f"Skipping candidate {candidate_url} — edge node verification failed.")
                continue

            print(f"Attempting capture with stream candidate: {candidate_url} (resolved to {resolved_url})")

            if ".m3u8" in resolved_url:
                target_stream_url = resolved_url if resolved_url.startswith("hls://") else f"hls://{resolved_url}"
                print(f"Starting continuous Streamlink capture ({target_stream_url}) for {capture_duration}s "
                      f"(parallel Part 1 trigger at +{part1_trigger_elapsed}s)...")
                streamlink_cmd = [
                    "streamlink",
                    "--http-header", "Referer=https://www.bnnbloomberg.ca/",
                    "--http-header", "User-Agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
                    target_stream_url,
                    "best",
                    "-o", raw_filename,
                ]
                proc = None
                try:
                    proc = subprocess.Popen(streamlink_cmd)
                    stream_t0 = time.monotonic()

                    while proc.poll() is None:
                        elapsed_stream = time.monotonic() - stream_t0

                        # Mid-broadcast Parallel Part 1 Snapshot (~12:28:30 PM ET)
                        if (
                            enable_parallel_split
                            and not part1_state["dispatched"]
                            and elapsed_stream >= part1_trigger_elapsed
                            and os.path.isfile(raw_filename)
                        ):
                            cur_size = os.path.getsize(raw_filename)
                            if cur_size > (min_bytes_expected // 2):
                                part1_state["dispatched"] = True
                                part1_state["byte_offset"] = cur_size
                                print(f"[Parallel Mid-Broadcast] Reached {elapsed_stream:.0f}s ({cur_size / (1024*1024):.1f} MB). "
                                      f"Snapshotting Part 1 while Streamlink continues recording Part 2...")
                                t = threading.Thread(target=_part1_worker, args=(cur_size,), daemon=True)
                                part1_state["thread"] = t
                                t.start()

                        if elapsed_stream >= capture_duration:
                            print(f"Target capture duration ({capture_duration}s) reached. Stopping Streamlink cleanly...")
                            proc.terminate()
                            try:
                                proc.wait(timeout=5)
                            except subprocess.TimeoutExpired:
                                proc.kill()
                            break

                        time.sleep(2)

                    if os.path.isfile(raw_filename) and os.path.getsize(raw_filename) > min_bytes_expected:
                        file_mb = os.path.getsize(raw_filename) / (1024 * 1024)
                        print(f"Streamlink capture completed ({file_mb:.1f} MB).")
                        capture_success = True
                    else:
                        print("Streamlink exited early with insufficient output. Falling back to direct FFmpeg...")
                except Exception as streamlink_err:
                    print(f"Streamlink capture error ({streamlink_err}). Attempting direct FFmpeg capture fallback...")
                    if proc and proc.poll() is None:
                        proc.kill()

            # Direct FFmpeg capture fallback
            if not capture_success:
                seconds_left_in_broadcast = 3600
                if not is_test and eastern_tz is not None:
                    now_fallback_et = datetime.datetime.now(eastern_tz)
                    target_end_fallback_et = now_fallback_et.replace(hour=12, minute=59, second=30, microsecond=0)
                    seconds_left_in_broadcast = int((target_end_fallback_et - now_fallback_et).total_seconds())
                    if seconds_left_in_broadcast < 180:
                        raise RuntimeError(
                            f"Market Call broadcast has concluded ({now_fallback_et.strftime('%H:%M:%S')} ET). Aborting FFmpeg fallback."
                        )

                elapsed = time.monotonic() - _capture_start
                remaining = MODAL_TIMEOUT - elapsed - SAFETY_MARGIN
                if remaining < 60:
                    raise RuntimeError(f"Not enough time remaining for FFmpeg fallback ({remaining:.0f}s left).")
                ffmpeg_duration = min(int(remaining), capture_duration, seconds_left_in_broadcast)
                print(f"Attempting direct FFmpeg capture ({ffmpeg_duration}s budget, target={resolved_url})...")
                try:
                    ffmpeg_cmd = [
                        "ffmpeg", "-y",
                        "-headers", "Referer: https://www.bnnbloomberg.ca/\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36\r\n",
                        "-i", resolved_url,
                        "-t", str(ffmpeg_duration),
                        "-vn", "-c:a", "aac", "-f", "adts", raw_filename,
                    ]
                    subprocess.run(ffmpeg_cmd, timeout=ffmpeg_duration + 30, check=True)
                    if os.path.isfile(raw_filename) and os.path.getsize(raw_filename) > min_bytes_expected:
                        file_mb = os.path.getsize(raw_filename) / (1024 * 1024)
                        print(f"FFmpeg capture succeeded ({file_mb:.1f} MB).")
                        capture_success = True
                except Exception as ffmpeg_err:
                    print(f"FFmpeg capture attempt failed for {resolved_url}: {ffmpeg_err}")

        if not capture_success:
            raise RuntimeError("All Streamlink and direct FFmpeg live capture candidates failed.")

    # Ensure Part 1 background thread has finished (if it ran mid-broadcast, it completed ~30 minutes ago)
    if part1_state["thread"] is not None:
        part1_state["thread"].join(timeout=180)

    # Prepare Part 2 (and Part 1 if mid-broadcast split didn't run or failed)
    part2_public_url = None
    part2_mb = 0.0
    part2_dur = 0.0

    total_raw_bytes = os.path.getsize(raw_filename)
    if part1_state["public_url"] and part1_state["byte_offset"] > 0 and total_raw_bytes > part1_state["byte_offset"]:
        # Extract Part 2 with a 48 KB (~3 second) overlap before part1_byte_offset so zero syllables are clipped
        overlap_start = max(0, part1_state["byte_offset"] - 48_000)
        raw_part2_path = f"raw_part2_{today_str}.aac"
        with open(raw_filename, "rb") as src, open(raw_part2_path, "wb") as dst:
            src.seek(overlap_start)
            while True:
                chunk = src.read(1024 * 1024)
                if not chunk:
                    break
                dst.write(chunk)

        part2_mb, part2_dur = compress_part_for_groq(raw_part2_path, part2_filename, max_secs=GROQ_PART_MAX_SECONDS)
        part2_public_url = upload_to_supabase_storage(part2_filename, part2_filename, supabase_url, supabase_key)
    else:
        # Fallback: split the completed raw recording into two equal halves via FFmpeg time seek
        raw_total_dur = probe_audio_duration_secs(raw_filename) or float(capture_duration)
        if raw_total_dur > GROQ_PART_MAX_SECONDS:
            half_dur = raw_total_dur / 2.0
            p1_mb, p1_dur = compress_part_for_groq(
                raw_filename, part1_filename, max_secs=GROQ_PART_MAX_SECONDS, seek_start=0.0, input_duration=half_dur + 2.0
            )
            part1_state["public_url"] = upload_to_supabase_storage(part1_filename, part1_filename, supabase_url, supabase_key)
            part1_state["size_mb"] = p1_mb
            part1_state["duration_secs"] = p1_dur

            part2_mb, part2_dur = compress_part_for_groq(
                raw_filename, part2_filename, max_secs=GROQ_PART_MAX_SECONDS, seek_start=max(0.0, half_dur - 2.0)
            )
            part2_public_url = upload_to_supabase_storage(part2_filename, part2_filename, supabase_url, supabase_key)
        else:
            # Short test capture (< 26 mins): single part suffices
            p1_mb, p1_dur = compress_part_for_groq(raw_filename, part1_filename, max_secs=GROQ_PART_MAX_SECONDS)
            part1_state["public_url"] = upload_to_supabase_storage(part1_filename, part1_filename, supabase_url, supabase_key)
            part1_state["size_mb"] = p1_mb
            part1_state["duration_secs"] = p1_dur

    # IMMEDIATELY trigger Vercel final digest synthesis BEFORE archiving the full 1-hour file
    # so Part 2 Whisper (whisper-large-v3) + Claude Haiku 5.5 synthesis finishes by ~1:00 PM ET (11:00 AM MST)!
    public_archive_url = f"{supabase_url.rstrip('/')}/storage/v1/object/public/marketcall-audio/{compressed_filename}"
    if not is_test:
        print("POSTing immediate Part 2 / end-of-show webhook to Vercel API for pre-1:00 PM ET completion...")
        post_vercel_webhook(
            webhook_url,
            api_secret,
            {
                "show": "Market Call",
                "episodeDate": today_str,
                "part": 2 if part2_public_url else 0,
                "audioUrl": part2_public_url or part1_state["public_url"] or public_archive_url,
                "part1AudioUrl": part1_state["public_url"],
                "part2AudioUrl": part2_public_url,
                "archiveAudioUrl": public_archive_url,
                "audioSizeMb": round(part1_state["size_mb"] + part2_mb, 2),
                "audioDurationSec": round(part1_state["duration_secs"] + part2_dur, 1),
                "source": "modal_live_audio",
            },
            timeout_secs=90,
        )

    # Archive full compressed 1-hour episode (48kbps mono AAC) in Supabase Storage for 7-day rolling retention
    print("Archiving full 1-hour compressed audio (48kbps mono AAC) to Supabase Storage...")
    compress_cmd = [
        "ffmpeg", "-y", "-err_detect", "ignore_err",
        "-i", raw_filename,
        "-vn", "-c:a", "aac", "-b:a", "48k", "-ac", "1",
        compressed_filename,
    ]
    subprocess.run(compress_cmd, check=True)
    file_size_mb = round(os.path.getsize(compressed_filename) / (1024 * 1024), 2)
    public_audio_url = upload_to_supabase_storage(compressed_filename, compressed_filename, supabase_url, supabase_key)
    print(f"Full archive upload complete ({file_size_mb:.2f} MB): {public_audio_url}")

    # Prune Supabase Storage audio files (including -part1 and -part2) older than 7 calendar days
    bucket_name = "marketcall-audio"
    try:
        list_url = f"{supabase_url.rstrip('/')}/storage/v1/object/list/{bucket_name}"
        list_res = requests.post(
            list_url,
            headers={
                "Authorization": f"Bearer {supabase_key}",
                "Content-Type": "application/json",
            },
            json={"prefix": "", "limit": 200},
            timeout=15,
        )
        if list_res.ok:
            objects = list_res.json()
            cutoff_date = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=7)).strftime("%Y-%m-%d")
            to_delete = []
            for obj in objects:
                name = obj.get("name", "")
                m = re.search(r"^marketcall-(\d{4}-\d{2}-\d{2})(?:-part[12])?\.m4a$", name)
                if m and m.group(1) < cutoff_date:
                    to_delete.append(name)

            if to_delete:
                print(f"Pruning {len(to_delete)} old audio files older than {cutoff_date}: {to_delete}")
                delete_url = f"{supabase_url.rstrip('/')}/storage/v1/object/{bucket_name}"
                requests.delete(
                    delete_url,
                    headers={
                        "Authorization": f"Bearer {supabase_key}",
                        "Content-Type": "application/json",
                    },
                    json={"prefixes": to_delete},
                    timeout=15,
                )
    except Exception as prune_err:
        print(f"Warning: Audio pruning failed (non-critical): {prune_err}")

    if is_test:
        print("=== TEST MODE COMPLETE ===")
        return {
            "status": "success",
            "is_test": True,
            "filename": compressed_filename,
            "duration_secs": capture_duration,
            "file_size_mb": file_size_mb,
            "part1_url": part1_state["public_url"],
            "part1_duration_secs": part1_state["duration_secs"],
            "part2_url": part2_public_url,
            "part2_duration_secs": part2_dur,
            "public_audio_url": public_audio_url,
        }

    return {
        "status": "success",
        "date": today_str,
        "part1_duration_secs": part1_state["duration_secs"],
        "part2_duration_secs": part2_dur,
        "public_audio_url": public_audio_url,
    }


@app.function(
    image=app_image,
    timeout=900,
    secrets=[modal.Secret.from_name("roguecfa-secrets")],
)
def split_stored_audio(target_dates: list[str] = None, trigger_webhook: bool = False):
    """
    Split existing full-hour marketcall-YYYY-MM-DD.m4a files in Supabase Storage into
    Groq-safe (< 1,560s) -part1.m4a and -part2.m4a files using FFmpeg silenceremove + atempo=1.12.
    """
    supabase_url = os.environ.get("SUPABASE_URL", "")
    supabase_key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or os.environ.get("SUPABASE_KEY", "")
    webhook_url = os.environ.get("VERCEL_WEBHOOK_URL", "https://roguefa.vercel.app/api/ingest")
    api_secret = os.environ.get("API_SECRET") or os.environ.get("CRON_SECRET")
    bucket_name = "marketcall-audio"

    if not target_dates:
        list_res = requests.post(
            f"{supabase_url.rstrip('/')}/storage/v1/object/list/{bucket_name}",
            headers={"Authorization": f"Bearer {supabase_key}", "Content-Type": "application/json"},
            json={"prefix": "", "limit": 200},
            timeout=15,
        )
        objects = list_res.json() if list_res.ok else []
        existing_names = {o.get("name", "") for o in objects}
        target_dates = []
        for name in sorted(existing_names):
            m = re.match(r"^marketcall-(\d{4}-\d{2}-\d{2})\.m4a$", name)
            if m:
                d = m.group(1)
                if f"marketcall-{d}-part1.m4a" not in existing_names or f"marketcall-{d}-part2.m4a" not in existing_names:
                    target_dates.append(d)

    results = []
    for date_str in target_dates:
        src_name = f"marketcall-{date_str}.m4a"
        dl_url = f"{supabase_url.rstrip('/')}/storage/v1/object/public/{bucket_name}/{src_name}"
        print(f"Downloading {dl_url}...")
        dl_res = requests.get(dl_url, timeout=120)
        if not dl_res.ok:
            print(f"Skipping {date_str}: HTTP {dl_res.status_code}")
            continue

        local_src = f"src_{date_str}.m4a"
        with open(local_src, "wb") as f:
            f.write(dl_res.content)

        total_dur = probe_audio_duration_secs(local_src) or 3660.0
        # Trim pre-noon ~50s commercials and post-12:59 ~80s commercials before midpoint split
        trim_start = 50.0 if total_dur > 3500 else 0.0
        usable_dur = max(600.0, total_dur - trim_start - (80.0 if total_dur > 3500 else 0.0))
        half_dur = usable_dur / 2.0

        p1_name = f"marketcall-{date_str}-part1.m4a"
        p2_name = f"marketcall-{date_str}-part2.m4a"

        p1_mb, p1_dur = compress_part_for_groq(
            local_src, p1_name, max_secs=GROQ_PART_MAX_SECONDS, seek_start=trim_start, input_duration=half_dur + 2.0
        )
        p1_url = upload_to_supabase_storage(p1_name, p1_name, supabase_url, supabase_key)

        p2_mb, p2_dur = compress_part_for_groq(
            local_src, p2_name, max_secs=GROQ_PART_MAX_SECONDS, seek_start=trim_start + half_dur - 2.0, input_duration=half_dur + 15.0
        )
        p2_url = upload_to_supabase_storage(p2_name, p2_name, supabase_url, supabase_key)

        if trigger_webhook and api_secret:
            post_vercel_webhook(
                webhook_url,
                api_secret,
                {
                    "show": "Market Call",
                    "episodeDate": date_str,
                    "part": 2,
                    "audioUrl": p2_url,
                    "part1AudioUrl": p1_url,
                    "part2AudioUrl": p2_url,
                    "audioSizeMb": round(p1_mb + p2_mb, 2),
                    "audioDurationSec": round(p1_dur + p2_dur, 1),
                    "source": "modal_split_backfill",
                },
            )

        results.append({
            "date": date_str,
            "part1_secs": p1_dur,
            "part2_secs": p2_dur,
            "part1_url": p1_url,
            "part2_url": p2_url,
        })
    return results


@app.function(
    image=app_image,
    # Runs Mon-Fri at 1:30 PM, 2:30 PM, 3:30 PM, 4:30 PM, 5:30 PM, 6:30 PM ET after live broadcast finishes
    schedule=modal.Cron("30 13,14,15,16,17,18 * * 1-5", timezone="America/New_York"),
    timeout=300,
    secrets=[modal.Secret.from_name("roguecfa-secrets")]
)
def check_and_purge_rss():
    supabase_url = os.environ.get("SUPABASE_URL", "")
    supabase_key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or os.environ.get("SUPABASE_KEY", "")
    webhook_url = os.environ.get("VERCEL_WEBHOOK_URL", "https://roguefa.vercel.app/api/ingest")
    api_secret = os.environ.get("API_SECRET") or os.environ.get("CRON_SECRET")
    bucket_name = "marketcall-audio"

    if not supabase_url or not supabase_key:
        print("Missing Supabase credentials, skipping check_and_purge_rss.")
        return

    # 1. List files in marketcall-audio bucket
    list_url = f"{supabase_url.rstrip('/')}/storage/v1/object/list/{bucket_name}"
    try:
        list_res = requests.post(
            list_url,
            headers={
                "Authorization": f"Bearer {supabase_key}",
                "Content-Type": "application/json",
            },
            json={"prefix": "", "limit": 200},
            timeout=15
        )
        if not list_res.ok:
            print(f"Failed to list Supabase bucket: {list_res.status_code}")
            return
        objects = list_res.json()
    except Exception as e:
        print(f"Error checking Supabase storage: {e}")
        return

    if not objects:
        return

    # 2. Auto-heal any failed/missing live digest in the 7-day rolling storage window (1 per hourly tick to respect Groq's 1,800s ASPH limit)
    recent_cutoff = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=7)).strftime("%Y-%m-%d")
    full_archives = [
        m.group(1)
        for obj in objects
        if (m := re.match(r"^marketcall-(\d{4}-\d{2}-\d{2})\.m4a$", obj.get("name", "")))
    ]
    for date_str in sorted(set(full_archives), reverse=True):
        if date_str < recent_cutoff or not api_secret:
            continue
        try:
            check_url = f"{supabase_url.rstrip('/')}/rest/v1/digest_jobs?episode_date=eq.{date_str}&status=eq.complete&select=id&limit=1"
            chk_res = requests.get(
                check_url,
                headers={"Authorization": f"Bearer {supabase_key}", "apikey": supabase_key},
                timeout=10,
            )
            if chk_res.ok and not chk_res.json():
                print(f"[Auto-Heal] No completed digest found for recent broadcast {date_str}; re-triggering Vercel /api/ingest...")
                p2_url = f"{supabase_url.rstrip('/')}/storage/v1/object/public/{bucket_name}/marketcall-{date_str}-part2.m4a"
                p1_url = f"{supabase_url.rstrip('/')}/storage/v1/object/public/{bucket_name}/marketcall-{date_str}-part1.m4a"
                post_vercel_webhook(
                    webhook_url,
                    api_secret,
                    {
                        "show": "Market Call",
                        "episodeDate": date_str,
                        "part": 2,
                        "audioUrl": p2_url,
                        "part1AudioUrl": p1_url,
                        "part2AudioUrl": p2_url,
                        "source": "modal_auto_heal",
                    },
                )
                break  # Heal at most 1 episode per hourly tick to stay well under Groq's 1,800s ASPH limit
        except Exception as heal_err:
            print(f"[Auto-Heal] Check warning for {date_str}: {heal_err}")

    # 3. Fetch OmnyStudio RSS feed and swap audioUrl ONCE per episode (no hourly repeat patching/log spam)
    rss_url = "https://www.omnycontent.com/d/playlist/4809bc8a-e41a-405c-93da-a8cf011df2f4/fcfd42e4-d5c6-4b4a-8c62-ae32016f1b9a/4ecaf48c-23a4-4f5e-84b3-ae3201711923/podcast.rss"
    try:
        rss_res = requests.get(rss_url, timeout=15)
        items = re.findall(r'<item>([\s\S]*?)</item>', rss_res.text)
    except Exception as rss_err:
        print(f"Failed to fetch RSS feed: {rss_err}")
        return

    for file_date in sorted(set(full_archives)):
        rss_mp3_url = None
        rss_title = None

        for item in items:
            title_m = re.search(r'<title>([^<]+)</title>', item)
            enc_m = re.search(r'<enclosure[^>]+url=["\']([^"\']+)["\']', item)
            if enc_m:
                url = enc_m.group(1).replace("&amp;", "&")
                title = title_m.group(1) if title_m else ""
                parsed_date = parse_rss_item_title_date(title)
                if parsed_date == file_date:
                    rss_mp3_url = url
                    rss_title = title
                    break

        if rss_mp3_url:
            for job_prefix in ["audio-", "live-"]:
                job_id = f"{job_prefix}{file_date}"
                get_url = f"{supabase_url.rstrip('/')}/rest/v1/digest_jobs?id=eq.{job_id}"
                get_res = requests.get(
                    get_url,
                    headers={"Authorization": f"Bearer {supabase_key}", "apikey": supabase_key},
                    timeout=10,
                )
                if get_res.ok and get_res.json():
                    row = get_res.json()[0]
                    res_obj = row.get("result") or {}
                    # Idempotency check: skip if already swapped to this exact RSS MP3
                    if res_obj.get("source") == "rss_podcast_swapped" and res_obj.get("audioUrl") == rss_mp3_url:
                        continue

                    res_obj["audioUrl"] = rss_mp3_url
                    res_obj["source"] = "rss_podcast_swapped"
                    res_obj["swappedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()

                    patch_url = f"{supabase_url.rstrip('/')}/rest/v1/digest_jobs?id=eq.{job_id}"
                    requests.patch(
                        patch_url,
                        headers={
                            "Authorization": f"Bearer {supabase_key}",
                            "apikey": supabase_key,
                            "Content-Type": "application/json",
                            "Prefer": "return=minimal",
                        },
                        json={"result": res_obj, "updated_at": datetime.datetime.now(datetime.timezone.utc).isoformat()},
                        timeout=10,
                    )
                    print(f"Swapped digest_jobs row '{job_id}' audioUrl to official RSS MP3 ({rss_title}).")


@app.function(
    image=app_image,
    timeout=36000,  # 10 hours max for paced multi-episode cloud backfill (1 episode every 65 mins)
    secrets=[modal.Secret.from_name("roguecfa-secrets")],
)
def run_paced_cloud_backfill(target_dates: list[str], spacing_secs: int = 3900):
    """
    Autonomous cloud backfill worker: processes missing historical episodes sequentially with a 65-minute
    spacing between Groq Whisper episodes so Groq's rolling 60-minute 1,800s ASPH window resets cleanly
    without any manual user management.
    """
    supabase_url = os.environ.get("SUPABASE_URL", "")
    supabase_key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or os.environ.get("SUPABASE_KEY", "")
    webhook_url = os.environ.get("VERCEL_WEBHOOK_URL", "https://roguefa.vercel.app/api/ingest")
    process_url = webhook_url.replace("/api/ingest", "/api/marketcall-process")
    api_secret = os.environ.get("API_SECRET") or os.environ.get("CRON_SECRET")

    completed = []
    for idx, date_str in enumerate(target_dates):
        print(f"[Cloud Backfill {idx + 1}/{len(target_dates)}] Processing episode {date_str} via {process_url}...")
        try:
            res = requests.post(
                process_url,
                headers={
                    "Authorization": f"Bearer {api_secret}",
                    "Content-Type": "application/json",
                },
                json={
                    "episodeDate": date_str,
                    "jobId": f"live-{date_str}",
                    "force": True,
                    "bypassTranscriptCache": True,
                },
                timeout=295,
            )
            data = res.json() if res.headers.get("content-type", "").startswith("application/json") else {}
            status = data.get("status")
            guest = ((data.get("result") or {}).get("digest") or {}).get("guest")
            print(f"[Cloud Backfill] {date_str} -> HTTP {res.status_code}, status={status}, guest={guest}, err={data.get('error')}")
            completed.append({"date": date_str, "status": status, "guest": guest, "error": data.get("error")})
        except Exception as exc:
            print(f"[Cloud Backfill] Exception on {date_str}: {exc}")
            completed.append({"date": date_str, "status": "exception", "error": str(exc)})

        if idx < len(target_dates) - 1:
            print(f"[Cloud Backfill] Sleeping {spacing_secs}s (65m) so Groq's rolling 60m ASPH window resets with a +5m safety buffer...")
            time.sleep(spacing_secs)

    return completed


@app.local_entrypoint()
def main(duration: int = 600, test: bool = True):
    print(f"Triggering live capture test on Modal (duration={duration}s, is_test={test})...")
    res = run_live_capture.remote(duration_secs=duration, is_test=test)
    print("\n================ CAPTURE RESULT ================")
    print(f"Status: {res.get('status')}")
    print(f"Filename: {res.get('filename')}")
    print(f"Duration: {res.get('duration_secs')}s")
    print(f"File Size: {res.get('file_size_mb')} MB")
    print(f"Part 1 Duration: {res.get('part1_duration_secs')}s | URL: {res.get('part1_url')}")
    print(f"Part 2 Duration: {res.get('part2_duration_secs')}s | URL: {res.get('part2_url')}")
    print(f"Archive Audio URL: {res.get('public_audio_url')}")
    print("================================================\n")
