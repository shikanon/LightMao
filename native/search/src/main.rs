//! One read-only request per sandbox. stdin carries data, never CLI options.
use ast_grep_core::Pattern;
use ast_grep_language::{LanguageExt, SupportLang as Lang};
use grep_matcher::Matcher as _;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use nucleo_matcher::{
    Config, Matcher, Utf32Str,
    pattern::{AtomKind, CaseMatching, Normalization, Pattern as Fuzzy},
};
use rayon::prelude::*;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs::{File, Metadata},
    io::{self, Read},
    ops::Range,
    os::unix::fs::MetadataExt,
};

type Result<T> = std::result::Result<T, &'static str>;
const MIB: usize = 1 << 20;
const LIMIT: usize = 8;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cursor {
    path: String,
    offset: usize,
    file_sha256: String,
}

#[derive(Deserialize)]
struct Request {
    paths: Vec<String>,
    query: String,
    mode: Option<String>,
    flags: Option<String>,
    context: Option<usize>,
    cursor: Option<Cursor>,
}

fn rank(paths: &[String], query: &str) -> Value {
    let pattern = Fuzzy::new(
        query,
        CaseMatching::Ignore,
        Normalization::Smart,
        AtomKind::Fuzzy,
    );
    let mut matcher = Matcher::new(Config::DEFAULT.match_paths());
    let mut buf = Vec::new();
    let mut hits: Vec<_> = paths
        .iter()
        .enumerate()
        .filter_map(|(index, name)| {
            pattern
                .score(Utf32Str::new(name, &mut buf), &mut matcher)
                .map(|score| (std::cmp::Reverse(score), name.len(), index))
        })
        .collect();
    hits.sort_unstable();
    json!(hits.into_iter().map(|(_, _, i)| i).collect::<Vec<_>>())
}

// The host only sends paths from its filtered inventory. Resolve each component
// against the open project directory. Never follow a link between checks.
#[cfg(target_os = "macos")]
fn open(_root: &File, path: &str) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    if path
        .split('/')
        .any(|p| p.is_empty() || p.starts_with('.') || p.contains('\\'))
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    // Darwin can atomically reject symlinks in *all* components of one open.
    File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW_ANY | libc::O_NONBLOCK)
        .open(path)
}
#[cfg(not(target_os = "macos"))]
fn open(root: &File, path: &str) -> io::Result<File> {
    use std::{
        ffi::CString,
        os::unix::io::{AsRawFd, FromRawFd},
    };
    let mut parts = path.split('/').peekable();
    let mut current = None;
    while let Some(name) = parts.next() {
        if name.is_empty() || name.starts_with('.') || name.contains('\\') {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let dir = current.as_ref().unwrap_or(root);
        let flags = libc::O_RDONLY
            | libc::O_CLOEXEC
            | libc::O_NOFOLLOW
            | libc::O_NONBLOCK
            | if parts.peek().is_some() {
                libc::O_DIRECTORY
            } else {
                0
            };
        let part = CString::new(name)?;
        // SAFETY: dir and part outlive openat, and the new descriptor is
        // transferred exactly once to File, which closes it on all paths.
        let fd = unsafe { libc::openat(dir.as_raw_fd(), part.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        current = Some(unsafe { File::from_raw_fd(fd) });
    }
    current.ok_or_else(|| io::ErrorKind::InvalidInput.into())
}
fn same(a: &Metadata, b: &Metadata) -> bool {
    b.is_file()
        && b.nlink() == 1
        && a.dev() == b.dev()
        && a.ino() == b.ino()
        && a.len() == b.len()
        && a.ctime() == b.ctime()
        && a.ctime_nsec() == b.ctime_nsec()
        && a.mtime() == b.mtime()
        && a.mtime_nsec() == b.mtime_nsec()
}
fn language(path: &str) -> Option<Lang> {
    Some(
        match path.rsplit('.').next()?.to_ascii_lowercase().as_str() {
            "ts" | "cts" | "mts" => Lang::TypeScript,
            "tsx" => Lang::Tsx,
            "js" | "jsx" | "cjs" | "mjs" => Lang::JavaScript,
            "py" | "pyi" => Lang::Python,
            "go" => Lang::Go,
            "rs" => Lang::Rust,
            "java" => Lang::Java,
            "htm" | "html" => Lang::Html,
            "css" => Lang::Css,
            _ => return None,
        },
    )
}
fn compile(req: &Request) -> Result<RegexMatcher> {
    let flags = req.flags.as_deref().unwrap_or("");
    let regex = RegexMatcherBuilder::new()
        .fixed_strings(!flags.contains('r'))
        .case_insensitive(flags.contains('i'))
        .word(flags.contains('w'))
        .multi_line(true)
        .size_limit(MIB)
        .dfa_size_limit(MIB)
        .build(&req.query)
        .map_err(|_| "SEARCH_PATTERN_INVALID")?;
    if regex.is_match(b"").unwrap_or(true) {
        return Err("SEARCH_PATTERN_INVALID");
    }
    Ok(regex)
}
fn char_at(s: &str, units: usize) -> Result<usize> {
    let mut n = 0;
    for (i, c) in s.char_indices() {
        if n == units {
            return Ok(i);
        }
        n += c.len_utf16();
        if n > units {
            break;
        }
    }
    if n == units {
        Ok(s.len())
    } else {
        Err("SEARCH_CURSOR_STALE")
    }
}
fn snippet(text: &str, span: Range<usize>, context: Option<usize>) -> (usize, &str) {
    let bound = if context.is_some() { 180 } else { 80 };
    let (mut left, mut right) = (span.start, span.end);
    let (mut units, mut lines) = (0, 0);
    for (i, c) in text[..span.start].char_indices().rev() {
        if units >= bound || (c == '\n' && context == Some(lines)) {
            break;
        }
        if c == '\n' {
            lines += 1
        }
        units += c.len_utf16();
        left = i;
    }
    let mut taken = 0;
    lines = 0;
    for c in text[span.end..].chars() {
        taken += c.len_utf16();
        if taken > bound {
            break;
        }
        right += c.len_utf8();
        if c == '\n' {
            if context == Some(lines) {
                break;
            }
            lines += 1;
        }
    }
    (units, &text[left..right])
}
fn scan(req: Request) -> Result<Value> {
    let root = File::open(".").map_err(|_| "SEARCH_SOURCE_CHANGED")?;
    let mode = req.mode.as_deref().unwrap_or("");
    let grouped = matches!(mode, "files" | "count");
    let ast = mode == "ast";
    // A larger literal batch avoids paying a model turn per directory.
    // Parsing and regex work keep separate bounded CPU budgets.
    let max_files = if ast {
        1000
    } else if req.flags.is_some() {
        2000
    } else {
        10000
    };
    let max_bytes = if ast { 4 * MIB } else { 16 * MIB };
    let regex = if ast { None } else { Some(compile(&req)?) };
    let mut patterns = HashMap::new();
    let mut hits = Vec::new();
    let mut skipped = BTreeMap::<&str, usize>::new();
    let mut issues = Vec::new();
    let mut also = Vec::new();
    let mut checks = Vec::new();
    let mut versions = Sha256::new();
    let (mut bytes, mut files, mut preview) = (0, 0, 0);
    let (mut last, mut next, mut blocked) = (Value::Null, Value::Null, Value::Null);
    let mut stop = None;
    let mut buf = Vec::new();
    // Prefetch only descriptors. Content reads, budgets and result order
    // remain deterministic. Small lookups avoid thread-pool startup.
    let pool = if req.paths.len() >= 64 {
        Some(
            rayon::ThreadPoolBuilder::new()
                .num_threads(8)
                .build()
                .map_err(|_| "SEARCH_POOL_FAILED")?,
        )
    } else {
        None
    };
    let mut pending = Vec::new().into_iter();
    for (i, path) in req.paths.iter().enumerate() {
        if pending.len() == 0 {
            let batch = &req.paths[i..(i + 32).min(req.paths.len())];
            let handles: Vec<_> = if let Some(pool) = &pool {
                pool.install(|| batch.par_iter().map(|p| open(&root, p)).collect())
            } else {
                batch.iter().map(|p| open(&root, p)).collect()
            };
            pending = handles.into_iter();
        }
        let handle = pending.next().expect("nonempty batch");
        let resumed = i == 0 && req.cursor.is_some();
        let mut skip = |reason: &'static str| -> Result<()> {
            if resumed {
                return Err("SEARCH_CURSOR_STALE");
            }
            *skipped.entry(reason).or_default() += 1;
            if issues.len() < 4 {
                issues.push(json!({"path":path,"reason":reason}));
            }
            Ok(())
        };
        if hits.len() >= LIMIT {
            if grouped
                || !mode.is_empty()
                || req.cursor.is_some()
                || preview >= 16
                || also.len() >= 8
            {
                break;
            }
            preview += 1;
        }
        let lang = language(path);
        if ast && lang.is_none() {
            skip("unsupported_language")?;
            continue;
        }
        let Ok(file) = handle else {
            skip("unreadable_or_changed")?;
            continue;
        };
        let before = file.metadata().map_err(|_| "SEARCH_SOURCE_CHANGED")?;
        if !before.is_file() || before.nlink() != 1 {
            skip("non_regular")?;
            continue;
        }
        let len = before.len() as usize;
        if len > MIB {
            skip("file_too_large")?;
            continue;
        }
        if files >= max_files || bytes + len > max_bytes {
            if next.is_null() {
                stop = Some(if files >= max_files {
                    "file_budget"
                } else {
                    "byte_budget"
                });
                next = last.take();
            }
            break;
        }
        buf.clear();
        (&file)
            .take((len + 1) as u64)
            .read_to_end(&mut buf)
            .map_err(|_| "SEARCH_SOURCE_CHANGED")?;
        if len != buf.len()
            || !same(
                &before,
                &file.metadata().map_err(|_| "SEARCH_SOURCE_CHANGED")?,
            )
        {
            return Err("SEARCH_SOURCE_CHANGED");
        }
        checks.push((path, before));
        files += 1;
        bytes += len;
        let sha = format!("{:x}", Sha256::digest(&buf));
        versions.update(path.as_bytes());
        versions.update(sha.as_bytes());
        let Ok(text) = std::str::from_utf8(&buf) else {
            blocked = json!(sha);
            skip("invalid_utf8")?;
            continue;
        };
        if buf.contains(&0) {
            blocked = json!(sha);
            skip("binary")?;
            continue;
        }
        let from = if let Some(c) = req.cursor.as_ref().filter(|_| resumed) {
            if c.path != *path || c.file_sha256 != sha {
                return Err("SEARCH_CURSOR_STALE");
            }
            char_at(text, c.offset)?
        } else {
            0
        };
        let total = text.encode_utf16().count();
        last = json!({"path":path,"offset":total,"fileSha256":sha});
        let room = if grouped || preview > 0 {
            1
        } else {
            LIMIT - hits.len()
        };
        let mut spans = Vec::new();
        let mut count = 0;
        let mut lower = false;
        if let Some(re) = &regex {
            let mut at = from;
            while let Some(m) = re.find_at(&buf, at).map_err(|_| "SEARCH_PATTERN_INVALID")? {
                let range = m.start()..m.end();
                if range.is_empty()
                    || text
                        .get(range.clone())
                        .is_none_or(|s| s.encode_utf16().count() > 400)
                {
                    return Err("SEARCH_PATTERN_INVALID");
                }
                count += 1;
                if count <= room {
                    spans.push(range);
                }
                if mode != "count" && count == room {
                    break;
                }
                if req.flags.is_some() && count >= 1024 {
                    lower = true;
                    break;
                }
                at = m.end();
            }
        } else {
            let lang = lang.unwrap();
            if let std::collections::hash_map::Entry::Vacant(slot) = patterns.entry(lang) {
                slot.insert(Pattern::try_new(&req.query, lang).map_err(|_| "SEARCH_AST_INVALID")?);
            }
            let doc = lang.ast_grep(text);
            for found in doc.root().find_all(&patterns[&lang]) {
                let range = found.range();
                if range.start < from || range.is_empty() {
                    continue;
                }
                if text[range.clone()].encode_utf16().count() > 400 {
                    return Err("SEARCH_AST_TOO_LONG");
                }
                spans.push(range);
                if spans.len() >= room {
                    break;
                }
            }
        }
        if preview > 0 {
            if !spans.is_empty() {
                also.push(path)
            }
            continue;
        }
        for span in spans {
            let prefix = &text[..span.start];
            let offset = prefix.encode_utf16().count();
            let length = text[span.clone()].encode_utf16().count();
            let (lead, body) = snippet(text, span, req.context);
            let mut hit = json!({"path":path,"line":1+prefix.bytes().filter(|c|*c==b'\n').count(),
                "charOffset":offset,"matchLength":length,"snippetOffset":offset-lead,
                "snippetEnd":offset-lead+body.encode_utf16().count(),"snippet":body,
                "fileSha256":sha,"totalChars":total});
            if mode == "count" {
                hit["count"] = json!(count);
                if lower {
                    hit["lowerBound"] = json!(true)
                }
            }
            hits.push(hit);
            if hits.len() == LIMIT {
                stop = Some("match_limit");
                // AST nodes can nest. Resume past the start, not the entire call.
                let advance = if ast {
                    body.encode_utf16()
                        .nth(lead)
                        .map_or(1, |u| if (0xd800..=0xdbff).contains(&u) { 2 } else { 1 })
                } else {
                    length
                };
                next = json!({"path":path,"offset":if grouped{total}else{offset+advance},"fileSha256":sha});
            }
        }
    }
    for (path, before) in checks {
        // The host also validates the ancestor inventory after this scan.
        let after = std::fs::symlink_metadata(path).map_err(|_| "SEARCH_SOURCE_CHANGED")?;
        if !same(&before, &after) {
            return Err("SEARCH_SOURCE_CHANGED");
        }
    }
    Ok(
        json!({"matches":hits,"also":also,"skipped":skipped,"issues":issues,"files":files,"bytes":bytes,
        "version":format!("{:x}",versions.finalize()),"next":next,"stop":stop,"blocked":blocked}),
    )
}
fn main() {
    let input = serde_json::from_reader::<_, Request>(io::BufReader::new(
        io::stdin().lock().take(32 * MIB as u64),
    ));
    let reply = match input {
        Ok(req) if req.mode.as_deref() == Some("rank") => Ok(rank(&req.paths, &req.query)),
        Ok(req) => scan(req),
        Err(_) => Err("SEARCH_REQUEST_INVALID"),
    };
    match reply {
        Ok(value) => println!("{value}"),
        Err(code) => println!("{}", json!({"error":code})),
    }
}
