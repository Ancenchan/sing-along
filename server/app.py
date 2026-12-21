"""极轻 B 站音频下载服务。

只做一件事：解析 B 站链接 → 取音频流 → ffmpeg 转 128k 单声道 mp3 → 交给前端。
音高识别、MIDI 块切分、麦克风跟唱全部在浏览器完成，因此这里
不需要 librosa / onnxruntime / 任何模型，免费层也毫无压力。

下载优先走 B 站公开 API（比抓网页稳，不易触发风控），失败再退回 yt-dlp。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from urllib.parse import parse_qs, urlparse

import yt_dlp
from flask import Flask, jsonify, request, send_file

app = Flask(__name__)

CACHE_DIR = os.path.join(tempfile.gettempdir(), "sing_along_audio")
os.makedirs(CACHE_DIR, exist_ok=True)

JOB_TTL = 3600
JOB_ID_RE = re.compile(r"^[0-9a-f]{12}$")
MAX_DURATION = 20 * 60
REFERER = "https://www.bilibili.com/"
# 网页/API 请求用极简 UA 躲风控；CDN 音频流反而要求浏览器 UA，两者分开。
API_UA = "curl/8.5.0"
BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)
BVID_RE = re.compile(r"BV[0-9A-Za-z]{10}")
AV_RE = re.compile(r"av(\d+)", re.I)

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


def cookie_header(raw: str) -> str:
    text = (raw or "").strip()
    if not text:
        return ""
    if "=" in text:
        return text
    return "SESSDATA=" + text


def to_netscape_cookies(raw: str) -> str:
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


def _curl(args: list[str], timeout: int = 30) -> str:
    res = subprocess.run(
        ["curl", "-s", "--compressed", "-L", "--max-time", str(timeout),
         "-A", API_UA, "-e", REFERER, *args],
        capture_output=True, text=True,
    )
    if res.returncode != 0:
        raise DownloadError(f"网络请求失败：{res.stderr.strip()[:150] or 'curl 错误'}")
    return res.stdout


def _curl_json(url: str, cookies: str = "") -> dict:
    args = []
    if cookies:
        args += ["-b", cookie_header(cookies)]
    text = _curl([*args, url])
    try:
        return json.loads(text)
    except (ValueError, TypeError):
        raise DownloadError("B 站接口返回异常，可能触发风控，请稍后重试或填写 SESSDATA。")


def resolve_video(raw_url: str) -> tuple[str, int]:
    """返回 (查询串 bvid=xxx / aid=xxx, 分 P 页码)。"""
    url = raw_url
    if "b23.tv" in (urlparse(url).hostname or "").lower():
        effective = _curl(["-o", "/dev/null", "-w", "%{url_effective}", url], timeout=20).strip()
        if effective.startswith("http"):
            url = effective
    m = BVID_RE.search(url) or BVID_RE.search(parse_qs(urlparse(url).query).get("bvid", [""])[0])
    if m:
        query = "bvid=" + m.group(0)
    else:
        a = AV_RE.search(url)
        if not a:
            raise DownloadError("没能从链接里识别出 BV / av 号。")
        query = "aid=" + a.group(1)
    try:
        page = int(parse_qs(urlparse(url).query).get("p", ["1"])[0])
    except ValueError:
        page = 1
    return query, max(1, page)


def _download_stream(urls: list[str], dst: str, job_id: str, est_size: int) -> None:
    last_err = ""
    for u in urls:
        cmd = ["curl", "-s", "-L", "--fail", "--max-time", "900",
               "-A", BROWSER_UA, "-e", REFERER, "-o", dst, u]
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        while proc.poll() is None:
            size = os.path.getsize(dst) if os.path.isfile(dst) else 0
            pct = min(size / est_size, 0.99) if est_size else 0
            _update(job_id, progress=round(6 + pct * 68, 1),
                    message=f"正在下载音频… {int(pct * 100)}%")
            time.sleep(0.8)
        if proc.returncode == 0 and os.path.isfile(dst) and os.path.getsize(dst) > 10000:
            return
        last_err = (proc.stderr.read().decode("utf-8", "ignore") if proc.stderr else "")[:150]
        try:
            os.remove(dst)
        except OSError:
            pass
    raise DownloadError(f"音频流下载失败（可能受风控或需要 SESSDATA）：{last_err}")


def download_via_api(url: str, cookies: str, workdir: str, job_id: str) -> tuple[str, str, float]:
    """走 B 站公开 API 拿音频流，返回 (本地源文件, 标题, 时长)。"""
    query, page = resolve_video(url)
    _update(job_id, progress=4, message="正在解析视频信息…")
    view = _curl_json(f"https://api.bilibili.com/x/web-interface/view?{query}", cookies)
    if view.get("code") != 0 or not (view.get("data") or {}).get("cid"):
        raise DownloadError(f"视频信息获取失败：{view.get('message') or '接口异常'}")
    data = view["data"]
    title = data.get("title") or "未命名音频"
    duration = float(data.get("duration") or 0)
    if duration > MAX_DURATION:
        raise DownloadError("视频超过 20 分钟，暂不支持。")
    pages = data.get("pages") or []
    cid = (pages[page - 1].get("cid") if len(pages) >= page else None) or data["cid"]

    _update(job_id, progress=6, message="正在获取音频流…")
    play = _curl_json(
        f"https://api.bilibili.com/x/player/playurl?{query}&cid={cid}&fnval=16&fnver=0&fourk=1",
        cookies,
    )
    if play.get("code") != 0:
        raise DownloadError(f"播放地址获取失败：{play.get('message') or '接口异常'}")
    pd = play.get("data") or {}
    urls: list[str] = []
    bandwidth = 0
    audios = (pd.get("dash") or {}).get("audio") or []
    if audios:
        best = max(audios, key=lambda a: a.get("bandwidth") or 0)
        bandwidth = best.get("bandwidth") or 0
        urls = [best.get("baseUrl") or ""] + list(best.get("backupUrl") or [])
    elif pd.get("durl"):
        urls = [pd["durl"][0].get("url") or ""]
    urls = [u for u in urls if u.startswith("http")]
    if not urls:
        raise DownloadError("该视频没有可提取的音轨，可能需要登录（SESSDATA）或为付费内容。")

    src = os.path.join(workdir, "source.m4s")
    est_size = int(bandwidth / 8 * duration) if bandwidth else int(duration * 12000)
    _download_stream(urls, src, job_id, est_size)
    return src, title, duration


def download_via_ytdlp(url: str, cookies: str, workdir: str, job_id: str) -> tuple[str, str, float]:
    """备用通道：yt-dlp。"""
    _update(job_id, progress=4, message="正在用备用通道解析…")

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
        "retries": 3,
        "extractor_retries": 2,
        "progress_hooks": [hook],
        "http_headers": {"User-Agent": BROWSER_UA, "Referer": REFERER},
        # 部分托管环境自带代理 CA，Python 默认证书链不含它，关闭校验即可正常下载。
        "nocheckcertificate": True,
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
    duration = float(info.get("duration") or 0)
    if duration > MAX_DURATION:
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
    return src, info.get("title") or "未命名音频", duration


def _run_job(job_id: str, url: str, cookies: str) -> None:
    workdir = tempfile.mkdtemp(prefix="singalong_")
    try:
        try:
            src, title, duration = download_via_api(url, cookies, workdir, job_id)
        except DownloadError as api_err:
            app.logger.warning("API 通道失败，退回 yt-dlp: %s", api_err)
            src, title, duration = download_via_ytdlp(url, cookies, workdir, job_id)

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
                title=title, duration=round(float(duration), 1), size=os.path.getsize(dst))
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
