"""Music Search for LightMao. Metadata only online. Local media is never uploaded."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, ExitStack
import errno
import hashlib
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

DEFAULT = ["netease", "qq", "kuwo"]
ROOT = Path.home() / ".local/share/go-music-dl"


class Failure(Exception):
    def __init__(self, stage, operation, code, message, hint, **extra):
        self.info = dict(
            stage=stage, operation=operation, code=code, message=message, next=hint, retryable=False
        )
        self.info.update(extra)
        super().__init__(code)


def process_failure(stage, operation, exit_code, diagnostics):
    # Subprocess logs can contain private filenames, credentials and request URLs.
    # Keep the exit status and classify known causes without echoing raw stderr.
    text = (diagnostics or b"")[-8192:].decode("utf-8", "replace").lower()
    known = [
        (
            "address already in use|only one usage of each socket",
            "EADDRINUSE",
            "端口冲突",
            "重新分配空闲端口。",
        ),
        (
            "permission denied|access is denied|operation not permitted|拒绝访问",
            "EACCES",
            "进程访问被拒绝",
            "核对本机程序权限、目录和监听策略。",
        ),
        ("no space left|disk full", "ENOSPC", "磁盘空间不足", "检查可用空间。"),
        (
            "unknown flag|unrecognized option",
            "UNSUPPORTED_OPTION",
            "本机程序版本不兼容",
            "核对程序版本和参数。",
        ),
        (
            "invalid data found|error while decoding",
            "INVALID_MEDIA",
            "无法识别或解码音频",
            "核对源文件格式和完整性。",
        ),
    ]
    for pattern, code, message, hint in known:
        if re.search(pattern, text):
            return Failure(
                stage,
                operation,
                code,
                message,
                hint,
                exit_code=exit_code,
                retryable=code == "EADDRINUSE",
            )
    return Failure(
        stage,
        operation,
        "SERVICE_EXIT" if stage == "service_ready" else "PROCESS_EXIT",
        "本机程序异常退出",
        "核对程序版本、输入和本机运行环境。",
        exit_code=exit_code,
    )


def diagnose(e, stage, operation):
    if isinstance(e, Failure):
        return e
    if isinstance(e, urllib.error.HTTPError):
        return Failure(
            stage,
            operation,
            "HTTP_ERROR",
            "目录服务返回 HTTP 错误",
            "核对来源和状态码，限流时稍后再查。",
            http_status=e.code,
            retryable=e.code in (408, 429, 502, 503, 504),
        )
    if isinstance(e, urllib.error.URLError):
        e = e.reason
    if isinstance(e, OSError) and "Tunnel connection failed:" in str(e):
        return Failure(
            stage, operation, "PROXY_DENIED", "代理未建立连接", "检查代理或网络策略，未取得平台响应。"
        )
    if isinstance(e, (socket.timeout, TimeoutError, subprocess.TimeoutExpired)):
        return Failure(
            stage,
            operation,
            "TIMEOUT",
            "等待操作超时",
            "检查服务或进程状态。",
            retryable=stage == "catalog_request",
        )
    if isinstance(e, ssl.SSLError):
        return Failure(
            stage, operation, "TLS_ERROR", "TLS 握手或证书验证失败", "核对系统时间、可信证书和网络代理。"
        )
    if isinstance(e, socket.gaierror):
        return Failure(
            stage, operation, "DNS_ERROR", "域名解析失败", "核对网络和 DNS 设置。", retryable=True
        )
    if isinstance(e, subprocess.CalledProcessError):
        return process_failure(stage, operation, e.returncode, e.stderr)
    if isinstance(e, OSError):
        winerror = getattr(e, "winerror", None)
        code = {10048: "EADDRINUSE", 10013: "EACCES", 5: "EACCES"}.get(
            winerror, errno.errorcode.get(e.errno, "OS_ERROR")
        )
        hint = {
            "loopback_bind": "本机临时端口申请失败，尚未访问平台。核对本地监听策略。",
            "service_start": "核对 music-dl 所在路径和执行权限。",
            "service_ready": "核对本机回环连接及临时服务健康状态。",
            "catalog_request": "检查当前网络、代理和来源状态。",
            "copy": "检查目标目录写入权限、可用空间和同名文件。",
            "library_scan": "检查授权目录是否存在且可读。",
        }.get(stage, "核对本机文件及程序访问权限。")
        if code == "EADDRINUSE":
            hint = "本机端口已占用，重新分配空闲端口，无需提权。"
        elif code == "ENOSPC":
            hint = "磁盘空间不足，请检查目标卷及临时目录的可用空间。"
        return Failure(
            stage,
            operation,
            code,
            e.strerror or code,
            hint,
            errno=e.errno,
            winerror=winerror,
            retryable=code in ("EADDRINUSE", "ECONNRESET", "ETIMEDOUT"),
        )
    return Failure(
        stage,
        operation,
        "INVALID_RESPONSE",
        type(e).__name__,
        "核对输入和本机工具版本，不能将解析失败视为无匹配。",
    )


@contextmanager
def at(stage, operation):
    try:
        yield
    except Failure:
        raise
    except Exception as error:
        raise diagnose(error, stage, operation) from error


def executable(name, optional=False):
    key = name.upper().replace("-", "_") + ("_BIN" if name == "music-dl" else "")
    path = os.getenv(key) or shutil.which(name)
    with at("dependency", name):
        if not path and name == "music-dl":
            path = Path.home() / ".local/bin" / ("music-dl.exe" if os.name == "nt" else "music-dl")
        if not path and (ROOT / "media-tools.json").is_file():
            path = json.loads((ROOT / "media-tools.json").read_text(encoding="utf8")).get(name)
        if path:
            path = Path(path).expanduser()
            if path.is_absolute() and path.is_file() and os.access(path, os.X_OK):
                return str(path.resolve())
    if optional and not os.getenv(key):
        return None
    raise Failure(
        "dependency",
        name,
        "TOOL_UNAVAILABLE",
        "找不到可执行的 " + name,
        "核对安装和 PATH，或设置 " + key + " 指向程序绝对路径。",
    )


class Page(HTMLParser):
    def __init__(self, provider):
        super().__init__()
        self.provider, self.items, self.charts = provider, [], []

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        classes = (a.get("class") or "").split()
        if tag == "li" and "song-card" in classes and a.get("data-source") == self.provider:
            if not a.get("data-id") or not a.get("data-name"):
                raise ValueError("song-card")
            self.items.append(
                dict(
                    id=a["data-id"],
                    title=a["data-name"],
                    artist=a.get("data-artist"),
                    album=a.get("data-album"),
                    seconds=(
                        int(a["data-duration"]) if (a.get("data-duration") or "").isdigit() else None
                    ),
                )
            )
        if tag == "a" and "toplist-card" in classes:
            url = urllib.parse.urlsplit(a.get("href") or "")
            values = dict(urllib.parse.parse_qsl(url.query))
            if (
                url.path == "/music/toplist_songs"
                and not url.netloc
                and values.get("source") == self.provider
            ):
                self.charts.append(
                    dict(id=values["toplist_id"], name=values.get("toplist_name") or values.get("name"))
                )


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def get(url, local, timeout):
    handlers = [NoRedirect()]
    if local:
        handlers.append(urllib.request.ProxyHandler({}))
    with urllib.request.build_opener(*handlers).open(url, timeout=timeout) as response:
        data = response.read(8 * 1024 * 1024 + 1)
        if len(data) > 8 * 1024 * 1024:
            raise ValueError("response size")
        return data.decode("utf8")


@contextmanager
def service(binary):
    with tempfile.TemporaryDirectory(prefix="music-search-") as work, tempfile.TemporaryFile() as log:
        with at("loopback_bind", "socket.bind(127.0.0.1:0)"):
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
        url = "http://127.0.0.1:" + str(port) + "/music/"
        env = dict(
            os.environ,
            MUSIC_DL_CONFIG_DB=str(Path(work) / "data/settings.db"),
            MUSIC_DL_COOKIE_FILE=str(Path(work) / "data/cookies.json"),
        )
        with at("service_start", "music-dl web"):
            proc = subprocess.Popen(
                [binary, "web", "--desktop", "--no-browser", "--port", str(port)],
                cwd=work,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=log,
            )
        try:
            with at("service_ready", "GET /music/healthz"):
                deadline = time.monotonic() + 10
                while True:
                    if proc.poll() is not None:
                        log.seek(max(0, log.tell() - 8192))
                        raise process_failure(
                            "service_ready", "music-dl web", proc.returncode, log.read(8192)
                        )
                    try:
                        health = json.loads(get(url + "healthz", True, 0.6))
                        if health.get("app") == "go-music-dl" and health.get("status") == "ok":
                            break
                        raise ValueError("healthz")
                    except (ConnectionRefusedError, urllib.error.URLError, socket.timeout) as e:
                        if (
                            isinstance(e, urllib.error.HTTPError)
                            or isinstance(getattr(e, "reason", e), PermissionError)
                            or time.monotonic() >= deadline
                        ):
                            raise
                        time.sleep(0.12)
            yield url
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


def query(base, source, keyword, args):
    if source == "apple":
        params = dict(term=keyword, country=args.country, entity="song", media="music", limit=args.limit)
        with at("catalog_request", "itunes.apple.com/search"):
            rows = json.loads(
                get("https://itunes.apple.com/search?" + urllib.parse.urlencode(params), False, 10)
            )["results"]
            return [
                dict(
                    title=r["trackName"],
                    artist=r["artistName"],
                    album=r.get("collectionName"),
                    id=str(r["trackId"]),
                    seconds=r["trackTimeMillis"] / 1000 if r.get("trackTimeMillis") else None,
                )
                for r in rows[: args.limit]
            ]
    path = {"search": "search", "charts": "toplists", "hot": "toplist_songs"}[args.mode]
    params = dict(sources=source, page_size=100, page=1)
    if args.mode == "search":
        params.update(q=keyword, type="song")
    elif args.mode == "hot":
        params.update(source=source, toplist_id=args.chart_id)
    with at("catalog_request", "local /music/" + path):
        page = Page(source)
        html = get(base + path + "?" + urllib.parse.urlencode(params), True, 12)
        if not html.lstrip().startswith("<"):
            raise ValueError("expected catalog HTML")
        page.feed(html)
        page.close()
        if not page.items and (
            "song-card" in html or 'data-total-count="' in html and 'data-total-count="0"' not in html
        ):
            raise ValueError("unexpected catalog layout")
        return (page.charts if args.mode == "charts" else page.items)[: args.limit]


def catalog(args):
    sources = list(dict.fromkeys(args.sources.split(","))) if args.sources else DEFAULT
    if not set(sources).issubset(
        set(DEFAULT + ["kugou", "migu"] + (["apple"] if args.mode == "search" else []))
    ):
        raise Failure(
            "input",
            "sources",
            "BAD_SOURCE",
            "当前操作不支持此来源",
            "使用 references/catalog.md 列出的来源。",
        )
    fallback = not args.sources and args.mode == "search"
    results, errors = [], []
    used_fallback = False
    keywords = getattr(args, "keywords", [""])

    def run(source, keyword):
        metadata = dict(source=source, query=keyword)
        if source == "apple":
            metadata["country"] = args.country
        if args.mode == "hot":
            metadata["chart_id"] = args.chart_id
        try:
            songs = query(url, source, keyword, args)
            if not songs:
                raise Failure(
                    "catalog_request",
                    source,
                    "EMPTY_OR_UNAVAILABLE",
                    "目录没有返回候选",
                    "核对关键词或改查其他来源，不能据此断定歌曲不存在。",
                )
            return dict(**metadata, items=songs)
        except Failure as e:
            return dict(**metadata, **e.info)

    # A local adapter failure and an empty catalog are different outcomes.
    # Keep the original diagnosis even if a second metadata source succeeds.
    with ExitStack() as stack:
        url = None
        if sources != ["apple"]:
            try:
                binary = executable("music-dl")
                url = stack.enter_context(service(binary))
            except Failure as error:
                if not fallback and "apple" not in sources:
                    raise
                errors.append(dict(source="music-dl", **error.info))
                sources = [s for s in sources if s == "apple"]
        with ThreadPoolExecutor(max_workers=4) as pool:
            for keyword in keywords:
                rows = list(pool.map(lambda source: run(source, keyword), sources))
                if fallback and not any("items" in r for r in rows):
                    used_fallback = True
                    rows.append(run("apple", keyword))
                for row in rows:
                    (errors if "code" in row else results).append(row)
    return dict(
        status=("partial" if errors else "ok") if results else "failed",
        fallback="apple" if used_fallback else None,
        results=results,
        errors=errors,
    )


def checksum(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def probe(ffprobe, path):
    with at("probe", "ffprobe"):
        raw = subprocess.check_output(
            [
                ffprobe,
                "-v",
                "error",
                "-protocol_whitelist",
                "file",
                "-show_entries",
                "format=duration:format_tags=title,artist,album:stream=codec_type,codec_name",
                "-of",
                "json",
                str(path),
            ],
            timeout=30,
            stderr=subprocess.PIPE,
        )
        info = json.loads(raw)
        track = next(s for s in info["streams"] if s["codec_type"] == "audio")
        tags = {k.lower(): v for k, v in info["format"].get("tags", {}).items()}
        return dict(
            title=tags.get("title", ""),
            artist=tags.get("artist", ""),
            album=tags.get("album", ""),
            seconds=round(float(info["format"]["duration"]), 3),
            codec=track["codec_name"],
        )


def normalized(text):
    return unicodedata.normalize("NFC", text).strip().casefold()


def audio_files(base):
    if base.is_file():
        yield base
        return

    def on_error(error):
        raise error

    for root, dirs, files in os.walk(base, onerror=on_error):
        dirs[:] = [d for d in dirs if not d.startswith(".") and not (Path(root) / d).is_symlink()]
        for name in files:
            p = Path(root) / name
            if p.suffix.lower() in (".mp3", ".wav", ".m4a", ".flac", ".aac", ".ogg", ".opus", ".aiff"):
                if not p.is_symlink() and p.is_file() and p.resolve().is_relative_to(base):
                    yield p


def project_path(value):
    # A caller may have changed cwd to a tool directory. The parent shell
    # supplies the project anchor independently from the skill package path.
    path = Path(value).expanduser()
    if path.is_absolute():
        return path
    return Path(os.environ.get("LIGHTMAO_PROJECT_ROOT") or Path.cwd()) / path


def library(args):
    matches = []
    skipped = 0
    first_error = None
    with at("library_scan", "resolve"):
        base = project_path(args.path).resolve(strict=True)
    ffprobe = executable("ffprobe")
    with at("library_scan", "read_tags"):
        for p in audio_files(base):
            try:
                info = probe(ffprobe, p)
            except Failure as e:
                if e.info["code"] in ("ENOENT", "EPERM", "EACCES"):
                    raise
                skipped += 1
                first_error = first_error or e.info
                continue
            if not info["title"] or not info["artist"]:
                skipped += 1
                continue
            if normalized(info["title"]) == normalized(args.title) and normalized(
                info["artist"]
            ) == normalized(args.artist):
                matches.append(dict(file=str(p), **info))
    if not matches:
        raise Failure(
            "library_scan",
            "match_tags",
            "NO_MATCH",
            "没有找到符合条件的标签",
            "核对目录、曲名、歌手及跳过的文件。",
            skipped=skipped,
            first_error=first_error,
        )
    if len(matches) > 1 or not args.out:
        return dict(
            status="select_version" if len(matches) > 1 else "found",
            count=len(matches),
            candidates=matches[:12],
            skipped=skipped,
            first_error=first_error,
        )
    info = matches[0]
    src = Path(info["file"])
    with at("copy", "check_destination"):
        out = project_path(args.out)
        if out.is_symlink() or src.suffix.lower() != out.suffix.lower():
            raise Failure(
                "copy",
                "destination",
                "BAD_TARGET",
                "目标路径或格式不支持",
                "指定同扩展名的普通文件，避免使用符号链接。",
            )
        if info["seconds"] <= 0:
            raise Failure("probe", "duration", "EMPTY_AUDIO", "无有效时长", "核对源文件。")
        before = checksum(src)
        reused = out.exists()
        if reused and (not out.is_file() or checksum(out) != before):
            raise Failure(
                "copy",
                "destination",
                "FILE_CONFLICT",
                "同名文件已保留",
                "请指定新文件名，原文件未覆盖。",
            )
    ffmpeg = executable("ffmpeg")
    with at("decode", "ffmpeg"):
        subprocess.run(
            [
                ffmpeg,
                "-nostdin",
                "-v",
                "error",
                "-xerror",
                "-protocol_whitelist",
                "file",
                "-i",
                str(src),
                "-map",
                "0:a:0",
                "-f",
                "null",
                "-",
            ],
            check=True,
            stderr=subprocess.PIPE,
            timeout=max(60, int(info["seconds"]) + 20),
        )
    if not reused:
        with at("copy", "exclusive_create"):
            out.parent.mkdir(exist_ok=True, parents=True)
            with src.open("rb") as f, out.open("xb") as target:
                shutil.copyfileobj(f, target)
    with at("verify", "sha256"):
        if checksum(out) != before or checksum(src) != before:
            raise Failure(
                "verify",
                "sha256",
                "CHANGED",
                "源文件或目标文件发生变化",
                "请检查文件，未确认交付，不要覆盖。",
            )
        return dict(
            status="reused" if reused else "verified",
            song=info,
            output=str(out.resolve(strict=True)),
            sha256=before,
            full_decode_passed=True,
            bytes=out.stat().st_size,
            skipped=skipped,
            first_error=first_error,
        )


class Parser(argparse.ArgumentParser):
    def error(self, message):
        print(
            json.dumps(
                dict(
                    status="failed",
                    stage="input",
                    operation="arguments",
                    code="BAD_ARGUMENTS",
                    message=message[:240],
                    retryable=False,
                    next="核对参数、来源及输入路径。",
                ),
                ensure_ascii=False,
            )
        )
        sys.exit(2)


def main():
    parser = Parser()
    commands = parser.add_subparsers(dest="mode", required=True)
    for mode in ["search", "charts", "hot"]:
        p = commands.add_parser(mode)
        if mode == "search":
            p.add_argument("keywords", nargs="+")
            p.add_argument("--country", default="HK", type=str.upper)
        if mode == "hot":
            p.add_argument("--chart-id", required=True)
        p.add_argument("--sources", required=mode == "hot")
        p.add_argument("--limit", type=int, default=3, choices=range(1, 21))
    p = commands.add_parser("library")
    p.add_argument("path")
    p.add_argument("--title", required=True)
    p.add_argument("--artist", required=True)
    p.add_argument("--out")
    args = parser.parse_args()
    if args.mode == "search" and not (
        len(args.country) == 2 and args.country.isalpha() and args.country.isascii()
    ):
        parser.error("目录地区需要两位字母代码")
    if args.mode == "hot" and "," in args.sources:
        parser.error("选择同一来源的榜单 ID")
    if args.mode == "search" and (len(args.keywords) > 8 or not all(s.strip() for s in args.keywords)):
        parser.error("一次查询 1 到 8 个非空关键词")
    try:
        with at("library_scan" if args.mode == "library" else "catalog", "run"):
            result = library(args) if args.mode == "library" else catalog(args)
    except Failure as error:
        result = dict(status="failed", **error.info)
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    return 2 if result["status"] == "failed" else 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
