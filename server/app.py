"""极轻 B 站音频下载服务。

只做一件事：yt-dlp 下载最佳音频 → ffmpeg 转 128k 单声道 mp3 → 交给前端。
音高识别、MIDI 块切分、麦克风跟唱全部在浏览器完成，因此这里
不需要 librosa / onnxruntime / 任何模型，Render 免费层也毫无压力。
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from urllib.parse import urlparse

import yt_dlp
from flask import Flask, jsonify, request, send_file

app = Flask(__name__)

CACHE_DIR = os.path.join(tempfile.gettempdir(), "sing_along_audio")
os.makedirs(CACHE_DIR, exist_ok=True)

JOB_TTL = 3600
JOB_ID_RE = re.compile(r"^[0-9a-f]{12}$")
MAX_DURATION = 20 * 60
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

JOBS: dict[str, dict] = {}
JOBS_LOCK = threading.Lock()


class DownloadError(Exception):
    """可对外展示的错误。"""


def validate_url(raw_url: str) -> str:
    if not isinstance(raw_url, str) or len(raw_url) > 2048:
        raise DownloadError("链接无效或过长。")
    parsed = urlparse(raw_url.strip())
    host = (parsed.hostname or "").lower()
    allowed = host == "bilibili.com" or host.endswith(".bilibili.com") or host == "b23.tv"
    if parsed.scheme not in ("http", "https") or not allowed:
        raise DownloadError("仅支持 bilibili.com 或 b23.tv 链接。")
    if parsed.username or parsed.password:
        raise DownloadError("链接格式不合法。")
    return raw_url.strip()


def to_netscape_cookies(raw: str) -> str:
    """把粘贴的 SESSDATA（或整段 Cookie）转成 Netscape cookies.txt。"""
    text = (raw or "").strip()
    if not text:
        return ""
    if "\t" in text or text.startswith("#"):
        return text if text.lstrip().startswith("#") else "# Netscape HTTP Cookie File\n" + text
    if "=" not in text:
        text = "SESSDATA=" + text
    lines = ["# Netscape HTTP Cookie File"]
    for part in text.split(";"):
        part = part.strip()
        if "=" not in part:
            continue
        name, value = (s.strip() for s in part.split("=", 1))
        if name:
            lines.append(f".bilibili.com\tTRUE\t/\tFALSE\t0\t{name}\t{value}")
    return "\n".join(lines) + "\n"


def audio_path(job_id: str) -> str:
    return os.path.join(CACHE_DIR, f"{job_id}.mp3")


def _update(job_id: str, **fields) -> None:
    with JOBS_LOCK:
        if job_id in JOBS:
            JOBS[job_id].update(fields, updatedAt=time.time())


def _prune() -> None:
    now = time.time()
    with JOBS_LOCK:
        stale = [k for k, v in JOBS.items()
                 if v["status"] in ("done", "error") and now - v["updatedAt"] > JOB_TTL]
        for k in stale:
            JOBS.pop(k, None)
    for k in stale:
        try:
            os.remove(audio_path(k))
        except OSError:
            pass


def _run_job(job_id: str, url: str, cookies: str) -> None:
    workdir = tempfile.mkdtemp(prefix="singalong_")
    try:
        _update(job_id, progress=4, message="正在解析视频信息…")

        def hook(d):
            if d.get("status") == "downloading":
                total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                got = d.get("downloaded_bytes") or 0
                if total:
                    _update(job_id, progress=round(6 + min(got / total, 1.0) * 70, 1),
                            message=f"正在下载音频… {int(got / total * 100)}%")

        opts = {
            "format": "bestaudio/best",
            "noplaylist": True,
            "outtmpl": os.path.join(workdir, "source.%(ext)s"),
            "quiet": True,
            "no_warnings": True,
            "restrictfilenames": True,
            "socket_timeout": 30,
            "retries": 5,
            "extractor_retries": 3,
            "fragment_retries": 5,
            "concurrent_fragment_downloads": 4,
            "http_chunk_size": 4 * 1024 * 1024,
            "max_filesize": 200 * 1024 * 1024,
            "progress_hooks": [hook],
            "http_headers": {"User-Agent": USER_AGENT, "Referer": "https://www.bilibili.com/"},
        }
        if cookies.strip():
            cookie_path = os.path.join(workdir, "cookies.txt")
            with open(cookie_path, "w", encoding="utf-8") as f:
                f.write(to_netscape_cookies(cookies))
            opts["cookiefile"] = cookie_path

        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
        if info.get("_type") == "playlist":
            info = (info.get("entries") or [None])[0] or info

        duration = info.get("duration") or 0
        if duration and duration > MAX_DURATION:
            raise DownloadError("视频超过 20 分钟，暂不支持。")

        src = None
        for item in info.get("requested_downloads") or []:
            if item.get("filepath") and os.path.isfile(item["filepath"]):
                src = item["filepath"]
                break
        if not src:
            for name in os.listdir(workdir):
                if name.startswith("source.") and not name.endswith((".part", ".ytdl")):
                    src = os.path.join(workdir, name)
                    break
        if not src or not os.path.isfile(src):
            raise DownloadError("未能获取音频，可能视频需要登录或已失效。")

        _update(job_id, progress=80, message="正在转码音频…")
        dst = audio_path(job_id)
        result = subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-i", src, "-vn", "-ac", "1",
             "-codec:a", "libmp3lame", "-b:a", "128k", dst],
            capture_output=True, text=True,
        )
        if result.returncode != 0 or not os.path.isfile(dst):
            raise DownloadError(f"音频转码失败：{result.stderr.strip()[:200] or 'FFmpeg 错误'}")

        _update(job_id, status="done", progress=100, message="下载完成",
                title=info.get("title") or "未命名音频",
                duration=round(float(duration), 1),
                size=os.path.getsize(dst))
    except DownloadError as exc:
        _update(job_id, status="error", error=str(exc), message=str(exc), progress=100)
    except Exception as exc:  # noqa: BLE001
        app.logger.exception("下载任务失败")
        _update(job_id, status="error", error=f"下载失败：{exc}", message="下载失败", progress=100)
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


@app.before_request
def handle_preflight():
    if request.method == "OPTIONS":
        return ("", 204)


@app.after_request
def add_cors(response):
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type, Range"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    response.headers["Access-Control-Max-Age"] = "86400"
    return response


@app.get("/api/health")
def health():
    return jsonify({"status": "ok", "service": "sing-along-fetch", "engine": "browser"})


@app.post("/api/fetch")
def create_job():
    payload = request.get_json(silent=True) or {}
    try:
        url = validate_url(payload.get("url", ""))
    except DownloadError as exc:
        return jsonify({"error": str(exc)}), 400
    cookies = payload.get("cookies") or ""
    if not isinstance(cookies, str):
        cookies = ""
    _prune()
    job_id = uuid.uuid4().hex[:12]
    with JOBS_LOCK:
        JOBS[job_id] = {"status": "running", "progress": 1, "message": "任务已创建…",
                        "createdAt": time.time(), "updatedAt": time.time()}
    threading.Thread(target=_run_job, args=(job_id, url, cookies), daemon=True).start()
    return jsonify({"jobId": job_id})


@app.get("/api/job/<job_id>")
def get_job(job_id: str):
    with JOBS_LOCK:
        job = dict(JOBS[job_id]) if job_id in JOBS else None
    if job is None:
        return jsonify({"error": "任务不存在或已过期。"}), 404
    job.pop("createdAt", None)
    job.pop("updatedAt", None)
    return jsonify(job)


@app.get("/api/audio/<job_id>")
def get_audio(job_id: str):
    if not JOB_ID_RE.fullmatch(job_id):
        return jsonify({"error": "无效的任务 ID。"}), 400
    path = audio_path(job_id)
    if not os.path.isfile(path):
        return jsonify({"error": "音频不存在或已过期。"}), 404
    return send_file(path, mimetype="audio/mpeg", conditional=True, max_age=0)


if __name__ == "__main__":
    # 发布平台通过 PORT 指定监听端口（本地默认 8000）。
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "8000")), threaded=True)
