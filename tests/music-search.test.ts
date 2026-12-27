import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import test from 'node:test';
import { marketPackage } from '../packages/skills/marketplace.ts';

const python = process.platform === 'win32' ? 'python' : 'python3';
const available = spawnSync(python, ['-I', '-B', '-c', 'import sys;sys.exit(sys.version_info[:2] < (3,9))']);
const options = { skip: available.status === 0 ? false : 'requires Python 3.9+' };

function run(check: string) {
  const pack = marketPackage('music-search', '1.0.0')!;
  const script = pack.files.find(file => file.path === 'scripts/music_search.py');
  assert.ok(script);
  const setup = `
import sys, types, errno, ssl, socket, subprocess, tempfile, json, urllib.error
from pathlib import Path
from unittest.mock import patch
m = types.ModuleType("market")
exec(compile(sys.stdin.buffer.read(), "music_search.py", "exec"), m.__dict__)
def failure(fn):
    try:
        fn()
    except m.Failure as e:
        assert e.info["next"] and e.info["operation"] and e.info["stage"]
        return e.info
    raise AssertionError("expected diagnostic")
`;
  execFileSync(python, ['-I', '-B', '-c', setup + check], {
    input: Buffer.from(script.base64, 'base64'), timeout: 10_000,
  });
}

test('Music Search diagnoses local permissions, network failures and exit errors without leaking logs', options, () => {
  run(`
def start():
    with m.service("not-started"):
        raise AssertionError("unreachable")
with patch.object(socket.socket, "bind", side_effect=PermissionError(errno.EPERM, "operation not permitted")):
    e = failure(start)
    assert e["code"] == "EPERM" and e["stage"] == "loopback_bind" and not e["retryable"]
    assert "127.0.0.1" in e["operation"] and e["errno"] == errno.EPERM
for error, code, retry in [
    (OSError(errno.EADDRINUSE,"busy"), "EADDRINUSE", True),
    (urllib.error.HTTPError("https://invalid/?token=private", 429, "throttled", {}, None), "HTTP_ERROR", True),
    (urllib.error.URLError(ssl.SSLError("private")), "TLS_ERROR", False),
    (socket.gaierror("private"), "DNS_ERROR", True),
    (TimeoutError(), "TIMEOUT", True),
    (urllib.error.URLError(OSError("Tunnel connection failed: 403")), "PROXY_DENIED", False),
    (subprocess.CalledProcessError(2, ["private"], stderr=b"private: permission denied"), "EACCES", False),
]:
    info = m.diagnose(error, "catalog_request", "test").info
    assert info["code"] == code and info["retryable"] == retry
    assert "private" not in json.dumps(info)
    if code == "HTTP_ERROR": assert info["http_status"] == 429
    if code == "EACCES": assert info["exit_code"] == 2
`);
});

test('Music Search keeps original failures on fallback, respects source choice and rejects malformed results', options, () => {
  run(`
args = types.SimpleNamespace(mode="search", keywords=["Test"], sources=None, country="HK", limit=1)
def directory(url, local, timeout):
    assert not local and url.startswith("https://itunes.apple.com/search?") and "country=HK" in url
    return json.dumps({"results":[dict(trackName="Test", artistName="X", trackId=3,previewUrl="private")]})
with patch.object(m, "executable", side_effect=m.Failure("dependency","music-dl","TOOL_UNAVAILABLE","missing","check")), patch.object(m,"get",side_effect=directory) as requests:
    result = m.catalog(args)
    assert result["status"] == "partial" and result["fallback"] == "apple"
    assert result["results"][0]["items"][0]["title"] == "Test" and "private" not in json.dumps(result)
    assert result["errors"][0]["code"] == "TOOL_UNAVAILABLE"
    args.sources="qq"
    assert failure(lambda: m.catalog(args))["stage"] == "dependency"
    assert requests.call_count == 1
with patch.object(m, "get", return_value='{"error":"not a catalog"}'):
    assert failure(lambda: m.query("http://localhost/", "qq", "Test", args))["code"] == "INVALID_RESPONSE"
`);
});

test('Music Search requires a unique version, full decode and a verified copy, preserving existing files', options, () => {
  run(`
with tempfile.TemporaryDirectory() as tmp, patch.object(m,"executable",return_value="stub"), patch.object(m,"probe",return_value=dict(title="T",artist="A",seconds=1)):
    base = Path(tmp)
    root = base / "library"
    root.mkdir()
    src, extra, dest = root / "one.mp3", root / "two.mp3", base / "out.mp3"
    args = types.SimpleNamespace(path=str(root), title="T", artist="A", out=str(dest))
    src.write_bytes(b"fixture")
    extra.write_bytes(b"another")
    assert m.library(args)["status"] == "select_version" and not dest.exists()
    extra.unlink()
    dest.write_bytes(b"existing")
    assert failure(lambda: m.library(args))["code"] == "FILE_CONFLICT" and dest.read_bytes() == b"existing"
    dest.unlink()
    with patch.object(subprocess,"run",side_effect=subprocess.CalledProcessError(1, ["test"])):
        assert failure(lambda: m.library(args))["stage"] == "decode" and not dest.exists()
    with patch.object(subprocess,"run"):
        verified = m.library(args)
        assert verified["status"] == "verified" and verified["sha256"] == m.checksum(src) == m.checksum(dest)
        assert m.library(args)["status"] == "reused"
        with patch.dict(m.os.environ, LIGHTMAO_PROJECT_ROOT=str(base)):
            args.path, args.out = "library", "output/test.mp3"
            anchored = m.library(args)
            assert anchored["output"] == str((base / args.out).resolve(strict=True))
            assert anchored["sha256"] == m.checksum(src)
`);
});
