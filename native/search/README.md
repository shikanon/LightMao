# LightMao native search

The project tools keep their existing names and permission checks. The host launches fixed binaries in a read-only sandbox. Commands do not come from model input.

| Tool | Implementation |
| --- | --- |
| `list_files` with glob | fd enumerates files, then the host applies project path policy and glob rules. |
| `list_files` with query | Nucleo ranks the filtered fd inventory. The native helper returns indices into the host's list. |
| `search_project` with text or flags | The host selects paths. The helper opens and verifies files, matches with ripgrep's grep-regex and grep-matcher crates, and returns UTF-16 ranges and SHA-256. |
| `search_project` with mode `ast` | ast-grep parses the selected language. Use a language-specific glob, for example `{"query":"fetch($$$ARGS)","mode":"ast","glob":"src/**/*.ts"}`. |
| `search_project` with mode `symbol` | Existing TypeScript syntax navigation for a single JS/TS file. |

AST mode supports JavaScript, TypeScript, TSX, Python, Rust, Go, Java, CSS and HTML. The current AST selector matches syntax. It cannot resolve a method to an implementation across modules. A result containing a match longer than 400 UTF-16 units asks for a narrower pattern. For large files beyond 1 MiB, use an explicit path with literal search and the existing streaming reader.

## Building and testing

Use stable Rust 1.90 or newer, a native C compiler for the tree-sitter grammars, and the repository's Node and pnpm versions. Run `pnpm build` and `pnpm test:core`. The build uses the locked manifest in this directory and a pinned fd-find release. It stages the binaries and notices under `dist/runtime/search`. A compiled client does not need Cargo or global search commands.

Set `LIGHTMAO_NATIVE_SEARCH=1` during local builds to require Cargo. Without Cargo, a local development build uses the portable workers. The macOS desktop packaging check requires both binaries. Windows keeps the existing permission-restricted Node workers. To compare engines after a native build, run the agent with `LIGHTMAO_NATIVE_SEARCH=0` at runtime. This disables the native route and removes AST mode from the tool schema. Setting that variable at build time produces a portable build.

The directory search limits are 50,000 file names for fd and 65,536 entries for the content inventory. The content worker reads up to 16 MiB across 10,000 files for literal requests, up to 2,000 files for flags, and up to 4 MiB across 1,000 files for syntax. A cursor resumes the same query and checks the source version. When enumeration itself is incomplete, narrow the scope. Never treat a partial scan as evidence of absence.
