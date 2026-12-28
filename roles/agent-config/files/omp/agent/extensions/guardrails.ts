import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { existsSync, globSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { parseEnv } from "node:util";

// ─── Hard-blocked path patterns ────────────────────────────────────────────
// Always denied outright, no prompt. Reserved for material that should
// never be visible to the agent under any circumstance (private keys,
// cloud credentials, anything named "secrets").
// Supports:
//   - Absolute glob patterns  (e.g. ~/.ssh/*)
//   - Double-star globs       (e.g. **/.env)
// One entry per data extension rather than a "secrets.*" brace glob, because
// globToRegex (below) supports only **, *, and ? — no brace sets. This keeps
// real secret stores blocked without also blocking secrets.md, secrets.tf,
// or secrets.yml.example.
// Add or remove entries here to adjust the policy.
const HARD_BLOCKED_PATTERNS: string[] = [
  "~/.ssh/*",
  "~/.aws/credentials",
  "~/.gnupg/*",
  "**/secrets.json",
  "**/secrets.yml",
  "**/secrets.yaml",
  "**/secrets.env",
  "**/secrets.txt",
  "**/secrets.enc",
  "**/secrets.age",
  "**/secrets.gpg",
  "**/chrome-profile/**",
  // Shared test-user credentials (Playwright --secrets file, TOTP seed).
  "**/.ai-secrets",
];

// ─── Always-allowed paths ──────────────────────────────────────────────────
// Checked before the hard-block and dotenv tiers. Entries here hold
// PATTERNS ONLY, never literal secrets, so the agent may read them.
// Written against the repo path because matchPattern() resolves the
// ~/.omp symlink to roles/agent-config/files/omp.
const ALLOW_PATTERNS: string[] = ["**/roles/agent-config/files/omp/agent/secrets.yml"];

// ─── Dotenv files ──────────────────────────────────────────────────────────
// Reads are ALLOWED without a prompt. Secret VALUES are masked by the
// tool_result redactor below, so keys stay visible and a non-secret entry
// costs nothing. Templates are listed separately only to document intent:
// both tiers get the same read treatment and the same value masking, because
// only `*.example` has a first-party source confirming non-secret status
// (github/gitignore Node.gitignore re-includes `!.env.example`), while
// `.sample`, `.template`, `.dist`, `.schema`, and `.defaults` are community
// convention and can hold a real key by accident.
const DOTENV_TEMPLATE_PATTERNS: string[] = [
  "**/.env.example",
  "**/.env.example.*",
  "**/.env.*.example",
  "**/.env.sample",
  "**/.env.*.sample",
  "**/.env.template",
  "**/.env.*.template",
  "**/.env.dist",
  "**/.env.schema",
  "**/.env.defaults",
];

// Live dotenv files. `**/.env.*` also covers .env.local, .env.production,
// and .env.development.local. `**/*.env` covers files such as prod.env.
const DOTENV_LIVE_PATTERNS: string[] = ["**/.env", "**/.env.*", "**/.envrc", "**/*.env"];

// ─── Helpers ──────────────────────────────────────────────────────────────────

function expandHome(p: string): string {
  return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

/** Convert a glob pattern into a RegExp. Handles **, *, and ? metacharacters. */
function globToRegex(pattern: string): RegExp {
  const expanded = expandHome(pattern);
  const escaped = expanded
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")       // escape regex specials (not * or ?)
    .replace(/\*\*\//g, "__DOUBLE_STAR_SLASH__") // **/ → zero or more path segments (protect before *)
    .replace(/\*\*/g, "__DOUBLE_STAR__")         // trailing/bare ** → anything (protect before *)
    .replace(/\*/g, "[^/]*")                     // remaining * → match within one segment
    .replace(/\?/g, "[^/]")                      // glob ? → single non-slash char — MUST run
    // before the placeholder restores below, which introduce their own
    // literal "?" as regex syntax ("(?:.+/)?"); doing this after would
    // corrupt that syntax by treating it as a glob wildcard too.
    .replace(/__DOUBLE_STAR_SLASH__/g, "(?:.+/)?")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/**
 * Strip a trailing read/grep-tool selector (":50", ":50-200", ":50+150",
 * ":raw", ":2-4:raw", ":raw:2-4", ":conflicts", …) from a path so matching
 * happens against the real file path, not the selector text — otherwise
 * `.env:raw` fails to resolve and slips past every glob below.
 */
function stripSelector(path: string): string {
  const SELECTOR = /(?::(?:raw|conflicts|\d+(?:[-+]\d*)?(?:,\d+(?:[-+]\d*)?)*)){1,2}$/i;
  return path.replace(SELECTOR, "");
}

// Internal URL schemes that address harness resources, not the filesystem.
// They cannot name a dotenv or secret file, and resolve() would mangle them
// into a bogus absolute path (omp://secrets.md → <cwd>/omp:/secrets.md).
// `vault://`, `ssh://`, and `file://` are deliberately absent: those DO
// reach real files and must stay classified.
const NON_FS_SCHEME_RE = /^(?:omp|skill|rule|memory|history|agent|artifact|security|issue|pr|mcp|local|xd):\/\//i;

/** Strip `ssh://host` so the remote path still classifies; leave others alone. */
function normalizeForMatch(path: string): string | null {
  if (NON_FS_SCHEME_RE.test(path)) return null;
  const ssh = /^ssh:\/\/[^/]*(\/.*)$/i.exec(path);
  return ssh ? ssh[1]! : path;
}

const COMPILED_BLOCKED = HARD_BLOCKED_PATTERNS.map((p) => ({
  pattern: p,
  regex: globToRegex(p),
}));
const COMPILED_ALLOW = ALLOW_PATTERNS.map((p) => ({
  pattern: p,
  regex: globToRegex(p),
}));
const COMPILED_DOTENV_TEMPLATE = DOTENV_TEMPLATE_PATTERNS.map((p) => ({
  pattern: p,
  regex: globToRegex(p),
}));
const COMPILED_DOTENV_LIVE = DOTENV_LIVE_PATTERNS.map((p) => ({
  pattern: p,
  regex: globToRegex(p),
}));

/** Absolute path with `~` expanded and symlinks resolved. A path that does not exist yet is only made absolute. */
function canonicalPath(path: string): string {
  const expanded = expandHome(path);
  try {
    return realpathSync(expanded);
  } catch {
    return resolve(expanded);
  }
}

/**
 * Single choke point for every path-classifying tier below. Normalizes
 * internal URLs and ssh:// prefixes first (returning "no match" for a
 * harness-resource scheme), then resolves symlinks with realpathSync so a
 * symlink pointing into a blocked dir is also caught. Falls back to plain
 * resolve() if the path doesn't exist yet.
 */
function matchPattern(filePath: string, compiled: { pattern: string; regex: RegExp }[]): string | null {
  const normalized = normalizeForMatch(filePath);
  if (normalized === null) return null;
  const abs = canonicalPath(normalized);
  for (const { pattern, regex } of compiled) {
    if (regex.test(abs)) return pattern;
  }
  return null;
}

/** Hard-blocked: denied outright, no prompt. */
function isHardBlocked(filePath: string): string | null {
  return matchPattern(filePath, COMPILED_BLOCKED);
}

/** Always-allowed: bypasses the hard-block tier. Checked before it. */
function isAlwaysAllowed(filePath: string): string | null {
  return matchPattern(filePath, COMPILED_ALLOW);
}

/** True if the path is a dotenv file (live or template) — read tier applies. */
function isDotenvPath(filePath: string): boolean {
  return matchPattern(filePath, COMPILED_DOTENV_TEMPLATE) !== null || matchPattern(filePath, COMPILED_DOTENV_LIVE) !== null;
}

/**
 * Extract every non-flag token from a shell command string, one top-level
 * segment (split on unquoted ; | || & && newlines) at a time, quote-aware.
 *
 * NOTE: bash coverage is best-effort only. Shell features like variable
 * expansion (`F=~/.ssh/id_rsa; cat $F`), process substitution, `find`,
 * heredocs, or `cd` into a blocked directory can all bypass this check.
 * Treat it as a speed-bump against accidental access, not a security
 * boundary.
 *
 * Deliberately does NOT filter by leading path character (`/`, `~`, `./`) —
 * `cat .env` or `grep secret secrets.txt` reference sensitive files with a
 * bare relative name, and dropping the filter costs nothing (an unrelated
 * token just fails to match and adds no prompt). It DOES mean a
 * hard-blocked basename glob (the secrets.* entries) can trigger on prose
 * that merely mentions the name (e.g. `echo secrets.txt`) — accepted
 * tradeoff: missing a real bare-name read is worse than an occasional
 * over-eager block on a hard-blocked pattern.
 */
function pathsInCommand(command: string): string[] {
  const out: string[] = [];
  for (const segment of splitTopLevelSegments(command)) {
    for (const tok of tokenize(segment)) {
      if (tok && !tok.startsWith("-")) out.push(tok);
    }
  }
  return out;
}

/**
 * Quote-aware split of a shell command line into top-level segments on
 * unquoted ; | || & && and newlines. Parenthesized command substitutions
 * ($( ... )) are treated as opaque (not split into) so an operator inside
 * one doesn't fracture the outer segment.
 */
function splitTopLevelSegments(command: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      cur += c;
      if (c === quote && command[i - 1] !== "\\") quote = null;
      continue;
    }
    if (c === "\\" && i + 1 < command.length) {
      // Unquoted backslash escapes the next char literally — it is never an
      // operator, quote-opener, or command-substitution starter even if the
      // escaped char would otherwise be one (e.g. "echo \; env" is ONE
      // command; \; is a literal semicolon argument to echo, not a separator).
      cur += c + command[i + 1];
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if (c === "$" && command[i + 1] === "(") {
      parenDepth++;
      cur += c;
      continue;
    }
    if (parenDepth > 0) {
      if (c === "(") parenDepth++;
      else if (c === ")") parenDepth--;
      cur += c;
      continue;
    }
    if (c === ";" || c === "|" || c === "&" || c === "\n") {
      let j = i;
      while (j < command.length && "|&;\n".includes(command[j])) j++;
      segments.push(cur);
      cur = "";
      i = j - 1;
      continue;
    }
    cur += c;
  }
  segments.push(cur);
  return segments.map((s) => s.trim()).filter(Boolean);
}

/** Quote-aware whitespace tokenizer; strips (but does not interpret) quotes. */
function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let has = false;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (quote) {
      if (c === quote && segment[i - 1] !== "\\") {
        quote = null;
      } else {
        cur += c;
      }
      has = true;
      continue;
    }
    if (c === "\\" && i + 1 < segment.length) {
      // Unquoted backslash escapes the next char literally (not a token
      // separator, quote-opener, etc.), mirroring splitTopLevelSegments —
      // EXCEPT backslash-newline ("line continuation"), which the real
      // shell elides entirely (no literal char is inserted): "e\<NL>nv"
      // executes "env", not "e<NL>nv".
      if (segment[i + 1] === "\n") {
        i++;
        continue;
      }
      cur += segment[i + 1];
      has = true;
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      has = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (has) tokens.push(cur);
      cur = "";
      has = false;
      continue;
    }
    cur += c;
    has = true;
  }
  if (has) tokens.push(cur);
  return tokens;
}

// ─── Browser auth-artifact protection (NESO headless-login profile) ───────
// The persistent Chrome profile configured via the playwright MCP server's
// `--user-data-dir` (see mcp.json) holds a captured, already-authenticated
// NESO/Entra ID SSO session (cookies, localStorage, IndexedDB) for the
// workbench-fe headless browser. Its CONTENTS are covered by the
// "**/chrome-profile/**" entry in HARD_BLOCKED_PATTERNS above for direct
// read/grep/bash references — but that check only inspects the path
// STRING an operation names, not files a tool visits while recursing
// (e.g. `grep pattern .` from a cwd containing the profile still walks
// into it and returns matches). Two further channels can also smuggle the
// same secret out without ever "reading a file" by name:
//
//   1. Any tool that accepts the profile path as DATA (not as "the thing to
//      read") could be pointed at it — e.g. the native `browser` tool's
//      `open.app.path` + `app.args: ["--user-data-dir=<profile>"]` would
//      spawn an independent, fully authenticated Chrome instance the agent
//      then drives with arbitrary JS via `run`. `eval` (py/js) could also be
//      handed the path as a string to open/read/zip/upload it directly.
//   2. A browser-automation tool that can execute arbitrary JS *inside an
//      already-open authenticated tab* (document.cookie, localStorage,
//      sessionStorage, indexedDB) reads the live secret without the profile
//      PATH ever appearing anywhere in the call — see BLOCKED_MCP_TOOL_NAMES
//      below, which denies those specific tool names outright rather than
//      trying to pattern-match arbitrary JS (trivially obfuscatable via
//      property-access tricks like `document['coo'+'kie']`).
//
// (1) is closed by referencesProtectedArtifact() — a blunt, tool-agnostic
// literal-substring scan applied to every tool_call's input before any
// tool-specific logic runs. The protected value is DISCOVERED from the
// project's own `.omp/mcp.json` (the playwright server's `--user-data-dir`,
// with `${HOME}`/`${PWD}`/`~` expanded to real paths) rather than hardcoded
// to one fixed location, so relocating the profile in mcp.json keeps it
// protected with no matching edit needed here. Because mcp.json stores the
// UNexpanded template text (e.g. `${PWD}/.neso-auth/chrome-profile`), the
// scan never matches mcp.json's own text, so reading/editing mcp.json to
// relocate the profile is unaffected. Read once at extension load, not per
// tool call. If mcp.json is missing, has no playwright server, or fails to
// parse, this falls back to the historical default
// `~/.neso-auth/chrome-profile`.
function expandEnvTemplate(p: string): string {
  return expandHome(p)
    .replace(/\$\{HOME\}/g, homedir())
    .replace(/\$\{PWD\}/g, process.cwd());
}

function discoverConfiguredProfilePath(): string {
  const fallback = expandEnvTemplate("~/.neso-auth/chrome-profile");
  try {
    const raw = readFileSync(join(process.cwd(), ".omp", "mcp.json"), "utf8");
    const config = JSON.parse(raw) as { mcpServers?: Record<string, { args?: string[] }> };
    const args = config.mcpServers?.playwright?.args ?? [];
    const flag = args.find((a) => a.startsWith("--user-data-dir="));
    if (!flag) return fallback;
    return expandEnvTemplate(flag.slice("--user-data-dir=".length));
  } catch {
    return fallback;
  }
}

const PROTECTED_ARTIFACT_PATHS: string[] = [discoverConfiguredProfilePath()];

/** True if any string anywhere in a tool input contains the needle. */
function inputContainsLiteral(input: unknown, needle: string): boolean {
  let text: string;
  try {
    text = JSON.stringify(input) ?? "";
  } catch {
    text = String(input);
  }
  return text.includes(needle);
}

// ─── Shared test credentials (.ai-secrets) ──────────────────────────────────
// `.ai-secrets` feeds the Playwright MCP `--secrets` flag and holds the TOTP
// seed. read/grep/bash are hard-blocked through HARD_BLOCKED_PATTERNS; every
// other tool that names the file needs approval (see the tool_call handler).
const SECRET_FILE_LITERAL = ".ai-secrets";

// `.omp/playwright/totp.mjs` reads the TOTP seed. A change to it could print
// the seed, so write, edit, and any bash command that names it (other than the
// exact run command) need approval.
const TOTP_CLI_SUFFIX = "/.omp/playwright/totp.mjs";
const TOTP_RUN_COMMAND_RE = /^node\s+(\S*\/)?\.omp\/playwright\/totp\.mjs$/;
const TOTP_TAMPER_TITLE = "Modify the TOTP CLI?";
const TOTP_TAMPER_DETAIL = "totp.mjs reads the TOTP seed. A change could print it.";
const TOTP_TAMPER_LABEL = "modify totp.mjs";

/** True if the path (selector stripped, symlinks resolved) is the TOTP CLI. */
function isTotpCli(p: string): boolean {
  const clean = stripSelector(p);
  let real: string;
  try {
    real = realpathSync(clean);
  } catch {
    real = resolve(clean);
  }
  return real.endsWith(TOTP_CLI_SUFFIX);
}

/** True if any string in the input holds a run of 5 or more asterisks. */
function inputContainsMaskRun(input: unknown): boolean {
  let text: string;
  try {
    text = JSON.stringify(input) ?? "";
  } catch {
    text = String(input);
  }
  return /\*{5,}/.test(text);
}

/**
 * True (returning the matched path) if the protected profile path appears
 * ANYWHERE in a tool call's input, regardless of which field or tool.
 *
 * KNOWN BYPASSES (documented, not fixed): only matches the literal resolved
 * path string. A path rebuilt via concatenation, an unexpanded template, or
 * a symlink alias is invisible to a substring check — same best-effort
 * caveat as the rest of this file.
 */
function referencesProtectedArtifact(input: unknown): string | null {
  for (const p of PROTECTED_ARTIFACT_PATHS) {
    if (inputContainsLiteral(input, p)) return p;
  }
  return null;
}

// MCP tool names (see the "playwright" server in mcp.json, wired to the
// protected profile above) that read live, in-session secrets through the
// authenticated page itself rather than through the filesystem — denied
// outright, no confirm tier, because arbitrary-JS payload inspection is
// trivially evadable and there is no legitimate use of these specific tools
// on a server whose only purpose is driving one authenticated NESO session:
//   - browser_evaluate: arbitrary JS/Playwright code with full access to
//     document.cookie, localStorage, sessionStorage, and indexedDB.
//   - browser_run_code_unsafe is NOT in this list. It has the same reach plus
//     the Playwright server process. tool-approval-gate.ts runs the
//     `tool-call-auditor` review: SAFE runs with no prompt, any other result
//     shows the confirm dialog with the exact inline code plus the auditor
//     note. `filename` calls are refused here (no proof which file runs).
//   - browser_network_request(s): returns raw request/response headers,
//     which can include the OIDC `Authorization: Bearer <token>` the app
//     attaches to its own API calls.
//   - browser_console_messages: returns all console output verbatim, which
//     can echo logged tokens/session data some apps print for debugging.
// The project `.omp/config.yml` (`tools.approval`) also denies the entries
// below for the NESO tasks folder. That layer is separate from this list.
const BLOCKED_MCP_TOOL_NAMES: Record<string, true> = {
  mcp__playwright_browser_evaluate: true,
  mcp__playwright_browser_network_request: true,
  mcp__playwright_browser_network_requests: true,
  mcp__playwright_browser_console_messages: true,
};

// ─── Dotenv and env-dump masking (Layer B) ────────────────────────────────
// Rewrites `KEY=<value>` to `KEY=*****` in tool results. The agent learns that
// a variable exists, not what it holds. Only empty values, placeholders,
// numbers up to 5 digits, and URLs (without their secret parts) stay visible.

const VALUE_MASK = "*****"; // exactly five ASCII asterisks — fixed width, not
// one asterisk per character. A length-preserving mask would leak the value
// length, which is enough to fingerprint a token format, and any mask of 8
// characters or more would collide with the Layer A regex floor in
// secrets.yml.

const SHORT_NUMBER_RE = /^\d{1,5}$/;
const URL_VALUE_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*$/;
const URL_RUN_RE = /[A-Za-z0-9+=_-]{20,}/g;
// Placeholder and template value shapes. Booleans and $VAR/${VAR} forms come
// from the gitleaks global allowlist (config/gitleaks.toml:22-67).
const PLACEHOLDER_VALUE_RE =
  /^(?:true|false|null|none|undefined|x{3,}|changeme|example|placeholder|your[-_].*|<.*>|\*+|(?:un)?set|empty|missing|present|yes|no|\{\{.*\}\}|(?:process|Bun|Deno|import\.meta)\.env\b.*|os\.(?:environ|getenv)\b.*|\$\{[A-Za-z_]\w*:?[?+][^}]*\}|\$\{[A-Za-z_][\w.]*\}|\$[A-Za-z_]\w*|%[A-Za-z_]\w*%)$/i;

// Union of the gitleaks generic-api-key keyword list
// (config/gitleaks.toml:648-659) and the detect-secrets KeywordDetector
// DENYLIST (detect_secrets/plugins/keyword.py:42-61).
const STRONG_SECRET_KEY_RE =
  /(^|_)(secret|password|passwd|pwd|token|credential|creds|api_?key|auth_?key|access_?key|service_?key|account_?key|db_?key|database_?key|priv(?:ate)?_?key|client_?key|client_?secret|db_?pass|database_?pass|key_?pass|bearer|passphrase|jwt|cookie|(?:encryption|signing|session|master|license|consumer)_?key)($|_)/i;

/** Tests a key in any style: `API_KEY`, `apiKey`, `api-key`. `PWD` and `OLDPWD` hold a directory. */
function isStrongSecretKey(key: string): boolean {
  if (key === "PWD" || key === "OLDPWD") return false;
  return STRONG_SECRET_KEY_RE.test(key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[.-]/g, "_"));
}

const MIN_ENTROPY_LEN = 20;   // original truffleHog get_strings_of_set threshold
const MIXED_ENTROPY_LIMIT = 3.5;  // gitleaks generic-api-key entropy floor

/** Standard per-character Shannon entropy in bits over the observed distribution. */
function shannonEntropy(s: string): number {
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / s.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/** Remove one matching pair of leading/trailing `"` or `'`, else return unchanged. */
function stripQuotes(s: string): string {
  if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    return s.slice(1, -1);
  }
  return s;
}

/** Wrap `inner` in the same quote style `original` carried, or none. */
function requote(original: string, inner: string): string {
  if (original.length >= 2 && original[0] === '"' && original[original.length - 1] === '"') return `"${inner}"`;
  if (original.length >= 2 && original[0] === "'" && original[original.length - 1] === "'") return `'${inner}'`;
  return inner;
}

// A URL with embedded credentials. Group 2 is the password.
const URL_CREDENTIAL_RE = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/[^:/?#\s@]*:)([^@/?#\s]+)(@.*)$/;

/** Mask the password, secret query values, and random-looking runs of a URL. Host and port stay. */
function maskUrl(url: string): string {
  return url
    .replace(URL_CREDENTIAL_RE, `$1${VALUE_MASK}$3`)
    .replace(/([?&#])([^=&#?]+)=([^&#]+)/g, (whole, sep: string, name: string, value: string) =>
      isStrongSecretKey(name) || /^(?:key|sig|signature)$/i.test(name) || hasOpaqueSegment(value)
        ? `${sep}${name}=${VALUE_MASK}`
        : whole,
    )
    .replace(URL_RUN_RE, (run) => (hasOpaqueSegment(run) ? VALUE_MASK : run));
}

/** Replacement for one env value, or null to leave it visible. */
export function maskEnvValue(rawValue: string): string | null {
  const trimmed = rawValue.trim();
  const value = stripQuotes(trimmed);
  if (URL_VALUE_RE.test(value)) {
    const masked = maskUrl(value);
    return masked === value ? null : requote(trimmed, masked);
  }
  if (value === "" || SHORT_NUMBER_RE.test(value) || PLACEHOLDER_VALUE_RE.test(value)) return null;
  return VALUE_MASK;
}

// Group 1 absorbs the read/grep line-number prefix (readLineNumbers: true,
// config.yml:93), including grep's one-char match marker: formatMatchLine
// (match-line-format.ts:15-19) prefixes a matched line with `*` and a
// context line with a single space before the line number, in BOTH
// hashline (`N:`) and legacy (`N|`) modes — e.g. `*4:SECRET_ID=abc`. A
// bare `\s*` never matches the `*`, so a grep hit used to reach the model
// unmasked; `[*\s]*` accepts the marker plus any indentation width the
// original `\s*` allowed (e.g. an indented `  export FOO=bar` line).
// The other prefixes are a file name (`.env:4:KEY=`, `.env-4-KEY=`) from
// `grep -H` and `rg`.
// Comment lines, blank lines, the `[file#TAG]` header, and any line
// without `=` fail the match and pass through untouched.
const ENV_LINE_RE =
  /^([*\s]*(?:\d+[:|]\s?)?|[^\s:=]+:(?:\d+:)?|[^\s:=]*\.env[\w.]*-(?:\d+-)?)((?:export\s+|(?:declare|typeset)\s+-\w+\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*)$/;

/** Index of the first `quote` character in `s` not preceded by a backslash, else -1. */
function findUnescapedQuote(s: string, quote: string): number {
  for (let i = 0; i < s.length; i++) {
    if (s[i] === quote && s[i - 1] !== "\\") return i;
  }
  return -1;
}

/**
 * Mask every secret value in a block of dotenv text, line by line. Handles a
 * multi-line quoted value (e.g. a PEM block pasted into a dotenv file): if a
 * value opens a quote that isn't closed on the same line, every line up to
 * and including the closing quote is consumed and replaced by one masked
 * line, because a quoted multi-line value is never a plain config scalar.
 */
export function redactDotenvText(text: string): { text: string; masked: number } {
  const lines = text.split("\n");
  const out: string[] = [];
  let masked = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = ENV_LINE_RE.exec(line);
    if (!m) {
      out.push(line);
      continue;
    }
    const [, prefix, exportWord, key, operator, rawValueRest] = m;
    const firstChar = rawValueRest.length > 0 ? rawValueRest[0] : "";
    if (firstChar === '"' || firstChar === "'") {
      const rest = rawValueRest.slice(1);
      if (findUnescapedQuote(rest, firstChar) === -1) {
        // Unbalanced quote — the value continues on following lines.
        let j = i + 1;
        while (j < lines.length && findUnescapedQuote(lines[j], firstChar) === -1) j++;
        out.push(`${prefix}${exportWord}${key}${operator}${VALUE_MASK}`);
        masked++;
        i = j < lines.length ? j : lines.length - 1;
        continue;
      }
    }
    const replacement = maskEnvValue(rawValueRest);
    if (replacement !== null) {
      out.push(`${prefix}${exportWord}${key}${operator}${replacement}`);
      masked++;
    } else {
      out.push(line);
    }
  }
  return { text: out.join("\n"), masked };
}

// `KEY: value` lines of `docker compose config` and of a printed JS env object.
const UPPER_PAIR_LINE_RE = /^([*\s]*(?:\d+[:|]\s?)?\s*(?:-\s+)?)([A-Z][A-Z0-9_]*)(:\s+)(.+?)(,?)$/;
// Any key name, used only inside an `environment:` block.
const BLOCK_PAIR_LINE_RE = /^([*\s]*(?:\d+[:|]\s?)?\s*(?:-\s+)?)([A-Za-z_][\w.-]*)(:\s+|=)(.+?)(,?)$/;
// `"KEY=value",` entries of the `Env` array in `docker inspect`.
const JSON_ENV_ENTRY_RE = /^(\s*")([A-Za-z_]\w*)(=)((?:[^"\\]|\\.)*)(",?)$/;

function redactEnvStructures(text: string): { text: string; masked: number } {
  let blockIndent = -1;
  let masked = 0;
  const lines = text.split("\n").map((line) => {
    const indent = line.search(/\S/);
    if (indent >= 0 && indent <= blockIndent) blockIndent = -1;
    if (/^\s*environment:\s*$/.test(line)) blockIndent = indent;
    const m = JSON_ENV_ENTRY_RE.exec(line) ?? (blockIndent >= 0 ? BLOCK_PAIR_LINE_RE : UPPER_PAIR_LINE_RE).exec(line);
    const replacement = m ? maskEnvValue(m[4]!) : null;
    if (!m || replacement === null) return line;
    masked++;
    return `${m[1]}${m[2]}${m[3]}${replacement}${m[5]}`;
  });
  return { text: lines.join("\n"), masked };
}

/** True if a `read`/`grep`/`bash`/`eval` call's path, command, or code names a dotenv file. */
function resultTouchesDotenv(toolName: string, input: Record<string, unknown>): boolean {
  if (toolName === "read") {
    return isDotenvPath(stripSelector(String(input.path ?? "")));
  }
  if (toolName === "grep") {
    return String(input.path ?? ".")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean)
      .some((root) => isDotenvPath(stripSelector(root)));
  }
  return secretFileMentions(callText(toolName, input)).some((t) => isDotenvPath(t));
}

// ─── Secret scrubbing for every tool result (Layer C) ──────────────────────
// Layer B masks dotenv text by shape. It cannot help when a command prints a
// value without its key (`cut -d= -f2 .env`), prints it from a container or a
// remote host, or fails with output. Layer C adds two mechanisms:
//   1. Known values: secrets from local dotenv and token files are loaded into
//      memory, and every literal occurrence in ANY tool result is masked.
//   2. Shapes: output of a call that can reveal env values is also scanned for
//      `KEY=value`, `KEY: value`, `"KEY": "value"` pairs and opaque tokens.
// A value masked by shape joins the known values, so later output that shows it
// without its key is masked too.
//
// omp's own `secrets` setting stays on: it covers values in omp's environment.
//
// KNOWN BYPASSES (documented, not fixed; this is a guardrail, not a sandbox):
//   - a value that only the shell sets, or that comes from a file, container,
//     or remote host under a key that does not look secret, printed alone.
//   - transformed values (reversed, encrypted, split by custom code).
//     Base64 and percent-encoding of a known value ARE masked.

/** Files whose whole content is one secret. */
const SECRET_VALUE_FILE_PATTERNS: string[] = ["**/*.token", "**/vault.secret"];
const COMPILED_SECRET_VALUE_FILES = SECRET_VALUE_FILE_PATTERNS.map((p) => ({ pattern: p, regex: globToRegex(p) }));

/** Loaded on every call, wherever the session runs. */
const ALWAYS_LOADED_SECRET_FILES: string[] = [
  "~/.env",
  "~/.omp/.env",
  "~/.omp/agent/.env",
  "~/.omp/auth-gateway.token",
  "~/.omp/auth-broker.token",
];

const MIN_KNOWN_SECRET_LEN = 8;
const MAX_SECRET_FILE_BYTES = 256 * 1024;
const MAX_GLOB_MATCHES = 50;
const MAX_PARENT_DIRS = 6;

// Module-level on purpose: subagent sessions share the imported module, so a
// value learned in one session is masked in all of them. Never log these.
const knownSecrets = new Set<string>();
let knownSecretsLongestFirst: string[] | null = null;
const loadedFileMtimes = new Map<string, number>();
/** `local://N.log` spills and job ids produced by env-revealing calls. */
const taintedRefs = new Set<string>();
/** Spills and job ids of calls whose output is hidden as a whole. */
const hiddenRefs = new Set<string>();
/** Files the agent read with masked values; a mask write-back there is blocked. */
const maskedPaths = new Set<string>();

/** True if masking every occurrence of `value` cannot hide ordinary words or paths. */
function isDistinctive(value: string): boolean {
  if (value.length < MIN_KNOWN_SECRET_LEN || /^(?:~?\/|\.{1,2}\/)/.test(value) || /^\*+$/.test(value)) return false;
  if (value.length >= 20 && !/\s/.test(value)) return true;
  if (/\d/.test(value) && /[A-Za-z]/.test(value)) return true;
  return [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(value)).length >= 3;
}

/** Remember a value and its usual encodings. */
function addKnownValue(value: string): void {
  const bytes = Buffer.from(value, "utf8");
  // Base64 of a whole number of 3-byte groups is stable whatever follows it.
  const base64 = bytes.subarray(0, bytes.length - (bytes.length % 3)).toString("base64");
  for (const form of [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1), base64]) {
    if (form.length < MIN_KNOWN_SECRET_LEN || knownSecrets.has(form)) continue;
    knownSecrets.add(form);
    knownSecretsLongestFirst = null;
  }
}

function learnSecret(value: string): void {
  if (isDistinctive(value)) addKnownValue(value);
}

// Variables of the OS and terminal. Masking them would hide ordinary output.
const SYSTEM_ENV_KEY_RE =
  /^(?:HOME|USER|LOGNAME|SHELL|PATH|PWD|OLDPWD|LANG|LANGUAGE|LC_\w+|TERM\w*|COLORTERM|EDITOR|VISUAL|PAGER|TMPDIR|DISPLAY|NODE_ENV|XDG_\w+|XPC_\w+|__CF\w+|HOMEBREW_\w+)$/;

/** Learn the values of omp's own environment, so `echo $NAME` output is masked. */
function learnProcessEnv(): void {
  for (const [key, value] of Object.entries(process.env)) {
    if (!value || SYSTEM_ENV_KEY_RE.test(key)) continue;
    if (URL_VALUE_RE.test(value)) {
      const password = URL_CREDENTIAL_RE.exec(value)?.[2];
      if (password) learnSecret(password);
      continue;
    }
    if (value.length < MIN_KNOWN_SECRET_LEN || /^(?:~?\/|\.{1,2}\/)/.test(value)) continue;
    if (maskEnvValue(value) !== null) addKnownValue(value);
  }
}

/** Learn a keyed value when its key or its shape says it is a secret. */
function learnKeyedValue(key: string, value: string): void {
  if (PLACEHOLDER_VALUE_RE.test(value)) return;
  const url = URL_CREDENTIAL_RE.exec(value);
  if (url) return learnSecret(url[2]!);
  if (!isStrongSecretKey(key) && !hasOpaqueSegment(value)) return;
  if (value.includes("\n")) {
    for (const line of value.split("\n")) if (line.length >= 32) learnSecret(line);
    return;
  }
  learnSecret(value);
}

/** True if `value` holds a random-looking run of 20 or more letters and digits. */
function hasOpaqueSegment(value: string): boolean {
  return value
    .split(/[^A-Za-z0-9+=]+/)
    .some((s) => s.length >= MIN_ENTROPY_LEN && /\d/.test(s) && /[A-Za-z]/.test(s) && shannonEntropy(s) > MIXED_ENTROPY_LIMIT);
}

/** Load one dotenv or token file, once per modification time. Missing or unreadable files are skipped. */
function loadSecretFile(path: string): void {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_SECRET_FILE_BYTES || loadedFileMtimes.get(path) === stat.mtimeMs) return;
    const text = readFileSync(path, "utf8");
    loadedFileMtimes.set(path, stat.mtimeMs);
    if (matchPattern(path, COMPILED_SECRET_VALUE_FILES)) {
      learnSecret(text.trim());
      return;
    }
    for (const [key, value] of Object.entries(parseEnv(text))) if (value) learnKeyedValue(key, value);
  } catch {
    // Not a readable file: there is no value to protect.
  }
}

function loadSecretsInDir(dir: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.includes(".env") && !name.endsWith(".token") && name !== "vault.secret") continue;
    const path = join(dir, name);
    if (isDotenvPath(path) || matchPattern(path, COMPILED_SECRET_VALUE_FILES)) loadSecretFile(path);
  }
}

// A path-like token that names a dotenv or token file, anywhere in shell text
// or code (`open('.env')`, `ssh h 'cat app/.env'`, `--env-file=x.env`).
const SECRET_FILE_MENTION_RE = /[\w./~*-]*(?:\.env(?:rc|\.[\w.*-]+)?|\.token|vault\.secret)(?![\w])/g;
// `process.env`, `import.meta.env`, `ansible.builtin.env`: code, not files.
const ENV_OBJECT_RE = /^(?:process|Bun|Deno|import\.meta|ansible\.builtin)\.env\b/;
const CD_TARGET_RE = /(?:^|[\s;&|(])cd\s+(?:"([^"$`]+)"|'([^']+)'|([^\s;&|)"'$`]+))/g;

/** The shell or code text of a call, or its path. Empty for every other tool. */
function callText(toolName: string, input: Record<string, unknown>): string {
  if (toolName === "bash") return String(input.command ?? "");
  if (toolName === "eval") return String(input.code ?? "");
  if (toolName === "read" || toolName === "grep") return String(input.path ?? "");
  return "";
}

function secretFileMentions(text: string): string[] {
  return (text.match(SECRET_FILE_MENTION_RE) ?? []).filter((t) => !ENV_OBJECT_RE.test(t));
}

/** Load every local secret file a call can reach: session dir and parents, `cd` targets, named files. */
function loadSecretsForCall(text: string, cwd: string): void {
  for (const path of ALWAYS_LOADED_SECRET_FILES) loadSecretFile(expandHome(path));
  const bases = [cwd];
  for (const m of text.matchAll(CD_TARGET_RE)) bases.push(resolve(cwd, expandHome((m[1] ?? m[2] ?? m[3])!)));
  for (const base of bases) {
    let dir = base;
    for (let i = 0; i < MAX_PARENT_DIRS; i++) {
      loadSecretsInDir(dir);
      const parent = dirname(dir);
      if (parent === dir || existsSync(join(dir, ".git"))) break;
      dir = parent;
    }
  }
  for (const mention of secretFileMentions(text)) {
    for (const base of bases) {
      const path = resolve(base, expandHome(mention));
      if (!path.includes("*")) loadSecretFile(path);
      else for (const hit of globSync(path).slice(0, MAX_GLOB_MATCHES)) loadSecretFile(hit);
    }
  }
}

// Commands and code whose output can hold env values. A match only turns on
// the shape scan of the output. It never prompts and never blocks.
const ENV_REVEALING_RES: RegExp[] = [
  /(?:^|[\s;|&("'`/])(?:env|printenv)(?=$|[\s;|&)"'`])/m,
  /\b(?:declare|typeset|export)\s+-[a-z]*[px]/,
  /\bcompgen\s+-[a-z]*[ve]/,
  /(?:^|[;|&\n])\s*set\s*(?=$|[;|&\n])/,
  /\/environ\b/,
  /\blaunchctl\s+(?:getenv|print|export)\b/,
  /\bsystemctl\b[^\n;|&]*\s(?:show|cat|show-environment)\b/,
  /\b(?:docker|podman|kubectl|helm)\b/,
  /\bssh\s/,
  /\bansible(?:-\w+)?\b/,
  /\b(?:process|Bun|Deno|import\.meta)\.env\b|\benviron\b|\bgetenv\b|\benv\(|\bENV\b/,
  /\$\{?!?\w*(?:KEY|SECRET|TOKEN|PASS|PASSWORD|BEARER|CREDENTIAL)/i,
];

// Commands and code that print whole environments. Every value in their output is masked.
const ENV_DUMP_RES: RegExp[] = [
  /(?:^|[\s;|&("'`/])env(?:[ \t]+-[0v])*[ \t]*(?=$|[|;&>)"'`])/m,
  /(?:^|[\s;|&("'`/])printenv\b/,
  /\b(?:declare|typeset|export)\s+-[a-z]*[px]/,
  /\bcompgen\s+-[a-z]*[ve]/,
  /(?:^|[;|&\n])\s*set\s*(?=$|[;|&\n])/,
  /\/environ\b/,
  /\bcompose\b[^\n;|&]*\sconfig\b/,
  /\b(?:docker|podman)\b[^\n;|&]*\sinspect\b/,
  /\blaunchctl\s+(?:getenv|print|export)\b/,
  /\bos\.environ\b(?!\s*(?:\[|\.get\b))/,
  /\b(?:process|Bun|Deno|import\.meta)\.env\b(?!\s*[.[])/,
];

type ScrubScope = { dotenv: boolean; dump: boolean; envLike: boolean };
const NO_SCOPE: ScrubScope = { dotenv: false, dump: false, envLike: false };

/** Message types that carry output of background jobs and services. */
const JOB_MESSAGE_TYPES: Record<string, true> = {
  "async-result": true,
  "async-notify": true,
  "launch-completion": true,
};

// A spill file or a background job that holds this call's full output.
const TAINT_REF_RE = /(local:\/\/\d+\.log)|\[backgrounded as ([\w.-]+)/g;

function scopeOfCall(toolName: string, input: Record<string, unknown>): ScrubScope {
  const text = callText(toolName, input);
  const tainted = [...taintedRefs].some((ref) => text.includes(ref));
  const dotenv = tainted || resultTouchesDotenv(toolName, input);
  const isCode = toolName === "bash" || toolName === "eval";
  const dump = isCode && ENV_DUMP_RES.some((re) => re.test(text));
  return { dotenv, dump, envLike: dotenv || dump || (isCode && ENV_REVEALING_RES.some((re) => re.test(text))) };
}

// One `KEY=value`, `KEY: value`, or quoted JSON/Python pair at any position.
// `${KEY:+set}` and `${KEY:?message}` are shell source, not pairs.
const INLINE_PAIR_RE =
  /(?<![\w.])(?<!\$\{!?)(["']?)([A-Za-z_][\w.-]*)\1(\s*[:=]\s*)(\$\{[^}\n]*\}|\{\{.*?\}\}|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[^\s"',;}\]]+)/g;
// An unquoted YAML scalar can hold spaces, so it runs to the end of the line.
const YAML_LINE_RE = /^([*\s]*(?:\d+[:|]\s?)?\s*(?:-\s+)?)([A-Za-z_][\w.-]*)(:\s+)([^"'\s{[|>&].*)$/;

/** Mask secret pairs in one line of env-like output. In an env dump, every quoted upper-case key counts. */
function redactPairs(line: string, dump: boolean): { text: string; masked: number } {
  const yaml = YAML_LINE_RE.exec(line);
  if (yaml && isStrongSecretKey(yaml[2]!) && !PLACEHOLDER_VALUE_RE.test(yaml[4]!.trim())) {
    learnKeyedValue(yaml[2]!, yaml[4]!.trim());
    return { text: `${yaml[1]}${yaml[2]}${yaml[3]}${VALUE_MASK}`, masked: 1 };
  }
  let out = "";
  let last = 0;
  let masked = 0;
  INLINE_PAIR_RE.lastIndex = 0;
  for (let m = INLINE_PAIR_RE.exec(line); m; m = INLINE_PAIR_RE.exec(line)) {
    const [whole, quote, key, , raw] = m;
    const value = stripQuotes(raw!);
    const valueStart = m.index + whole!.length - raw!.length;
    const url = URL_CREDENTIAL_RE.exec(value);
    const secret =
      url !== null ||
      (value !== "" && !PLACEHOLDER_VALUE_RE.test(value) && isStrongSecretKey(key!)) ||
      (dump && quote !== "" && /^[A-Z][A-Z0-9_]*$/.test(key!) && maskEnvValue(raw!) !== null);
    if (!secret) {
      // Step past the separator only: `Environment=API_KEY=x` nests a pair.
      INLINE_PAIR_RE.lastIndex = valueStart;
      continue;
    }
    learnKeyedValue(key!, value);
    out += line.slice(last, valueStart) + requote(raw!, url ? `${url[1]}${VALUE_MASK}${url[3]}` : VALUE_MASK);
    last = m.index + whole!.length;
    masked++;
  }
  return { text: out + line.slice(last), masked };
}

// A bare token: 20 or more URL-safe characters with upper, lower, and digit.
const BARE_TOKEN_RE = /(?<![\w/.:-])[A-Za-z0-9_+=.-]{20,}(?![\w/])/g;
const BARE_HEX_LINE_RE = /^\s*[0-9a-fA-F]{32,}\s*$/;

function redactBareTokens(line: string, digestCommand: boolean): { text: string; masked: number } {
  if (!digestCommand && BARE_HEX_LINE_RE.test(line)) return { text: VALUE_MASK, masked: 1 };
  let masked = 0;
  const text = line.replace(BARE_TOKEN_RE, (token) => {
    if (!/[a-z]/.test(token) || !/[A-Z]/.test(token) || !hasOpaqueSegment(token)) return token;
    masked++;
    learnSecret(token);
    return VALUE_MASK;
  });
  return { text, masked };
}

/** Mask every literal occurrence of a known secret, longest first. */
function redactKnownSecrets(text: string): { text: string; masked: number } {
  knownSecretsLongestFirst ??= [...knownSecrets].sort((a, b) => b.length - a.length);
  let masked = 0;
  for (const secret of knownSecretsLongestFirst) {
    if (!text.includes(secret)) continue;
    const parts = text.split(secret);
    masked += parts.length - 1;
    text = parts.join(VALUE_MASK);
  }
  return { text, masked };
}

// grep groups hits under `# dir/`, `## file#TAG`, or `[file#TAG]` headers.
const GREP_HEADER_RE = /^(?:#+\s+(.+?)|\[(.+?)\])(?:#[0-9A-Fa-f]{4})?\]?\s*$/;

/** Apply dotenv masking only to the sections of a grep result that name a dotenv file. */
function redactGrepSections(text: string): { text: string; masked: number } {
  const out: string[] = [];
  let section: string[] = [];
  let inDotenv = false;
  let masked = 0;
  const flush = () => {
    if (section.length === 0) return;
    const r = inDotenv ? redactDotenvText(section.join("\n")) : { text: section.join("\n"), masked: 0 };
    out.push(r.text);
    masked += r.masked;
    section = [];
  };
  for (const line of text.split("\n")) {
    const header = GREP_HEADER_RE.exec(line);
    if (header) {
      flush();
      inDotenv = isDotenvPath((header[1] ?? header[2])!.replace(/#[0-9A-Fa-f]{4}$/, ""));
    }
    section.push(line);
  }
  flush();
  return { text: out.join("\n"), masked };
}

const DIGEST_COMMAND_RE = /\b(?:sha\d*sum|shasum|md5(?:sum)?|openssl\s+dgst|sha256(?:_hex)?|hashlib)\b/;

/** Mask all secret values in one block of tool output. */
export function scrubText(text: string, scope: ScrubScope, command = ""): { text: string; masked: number } {
  let masked = 0;
  const apply = (r: { text: string; masked: number }) => {
    text = r.text;
    masked += r.masked;
  };
  if (scope.dotenv || scope.dump) {
    apply(redactDotenvText(text));
    apply(redactEnvStructures(text));
  }
  if (scope.envLike) {
    const digest = DIGEST_COMMAND_RE.test(command);
    const lines = text.split("\n").map((line) => {
      const pairs = redactPairs(line, scope.dump);
      const bare = redactBareTokens(pairs.text, digest);
      masked += pairs.masked + bare.masked;
      return bare.text;
    });
    text = lines.join("\n");
  }
  apply(redactKnownSecrets(text));
  return { text, masked };
}

// Password managers and token printers. The hook cannot know these values
// beforehand, so the whole output of such a call is hidden.
const SECRET_PRINTER_RES: RegExp[] = [
  /\bbw\b[^\n;|&]*?(?:\bget\b["',\s]+(?:item|username|password|uri|totp|notes|exposed|attachment)\b|\blist\b["',\s]+items\b|\bexport\b)/,
  /\bop\s+(?:read|item\s+get)\b/,
  /\bsecurity\s+find-(?:generic|internet)-password\b[^\n;|&]*\s-[a-z]*[wg]/,
  /\bpass\s+show\b/,
  /\bgh\s+auth\s+(?:token\b|status\b[^\n;|&]*--show-token)/,
  /\bgcloud\s+auth\s+(?:application-default\s+)?print-(?:access|identity)-token\b/,
  /\baws\s+(?:configure\s+(?:get|export-credentials)|secretsmanager\s+get-secret-value|ssm\s+get-parameters?\b[^\n;|&]*--with-decryption)/,
  /\baz\s+(?:account\s+get-access-token|keyvault\s+secret\s+show)\b/,
];

// `printenv NAME` prints the value without its key.
const PRINTENV_NAME_RE = /(?:^|[\s;|&("'`/])printenv[ \t]+(?:-0[ \t]+)?[A-Za-z_]/;
// Ways to print a part of a value, or a value without its key.
const CUTS_VALUE_RE =
  /\bcut\b[^\n;|&]*\s-(?:[cb]|f[ \t]*(?!1(?![\d,-]))\d)|\b(?:head|tail)\b[^\n;|&]*\s-c|\b(?:fold|rev|xxd|od|hexdump|substr)\b|\bawk\b[^\n]*\$(?:[2-9]|NF)|=\/\/|\[\s*-?\d*:-?\d*\s*\]/;
const SECRET_VAR_SLICE_RE = /\$\{\w*(?:KEY|SECRET|TOKEN|PASS|PASSWORD|BEARER|CREDENTIAL)\w*:\s*-?\d/i;

/** True if no part of the call's output may reach the model. */
function hidesOutput(toolName: string, input: Record<string, unknown>): boolean {
  const text = callText(toolName, input);
  if ([...hiddenRefs].some((ref) => text.includes(ref))) return true;
  if (toolName !== "bash" && toolName !== "eval") return false;
  if (SECRET_PRINTER_RES.some((re) => re.test(text)) || PRINTENV_NAME_RE.test(text) || SECRET_VAR_SLICE_RE.test(text)) {
    return true;
  }
  return (
    CUTS_VALUE_RE.test(text) &&
    secretFileMentions(text).some((t) => isDotenvPath(t) || matchPattern(t, COMPILED_SECRET_VALUE_FILES) !== null)
  );
}

/** Replacement for a hidden output. Remembers its spill file or job, so reading it stays hidden. */
function hideOutput(text: string): string {
  const refs = [...text.matchAll(TAINT_REF_RE)].map((m) => m[1] ?? `proc://${m[2]}`);
  for (const ref of refs) hiddenRefs.add(ref);
  const lines = text.trimEnd() === "" ? 0 : text.trimEnd().split("\n").length;
  return `guardrails: the call ran, and its output (${lines} lines) is hidden because it can print a secret value.${refs.length ? ` Job or spill: ${refs.join(", ")}.` : ""}`;
}

const MASK_WRITEBACK_REASON = (toolName: string): string =>
  `guardrails: '${toolName}' carries the mask '*****' and names a file whose secret values are hidden from you. To inspect the file, read it without your own masking: secret values are masked for you. To write it, those asterisks are not the real value. Ask the user for it, or ask the user to make this edit if the file really does contain asterisks.`;

// The `edit` tool's hashline mode takes only `{ input: string }` — there is
// no `path` field in its tool_call input. Every edited file is instead named
// by a `[PATH#TAG]` section header inside that diff-language text, so the
// mask-writeback guard below must recover the path(s) from there. Mirrors
// the header regex the harness's own hashline parser uses
// (streaming.ts splitHashlinePerFile), so this stays in sync with what the
// tool actually recognizes as a section boundary.
const EDIT_HEADER_RE = /^\s*\[([^\]\r\n]+?)(?:#[0-9a-fA-F]{4})?\]\s*$/gm;

/** Every `[PATH#TAG]` section header path in an edit tool's diff-language input. */
function editHeaderPaths(rawInput: string): string[] {
  const out: string[] = [];
  let m: RegExpExecArray | null;
  EDIT_HEADER_RE.lastIndex = 0;
  while ((m = EDIT_HEADER_RE.exec(rawInput))) out.push(m[1]!.trim());
  return out;
}

// Managed-by header the agent must write as the exact first line of any
// `.env.local` it creates, so a later `write` call can tell an agent-owned
// override file from a pre-existing one that may hold real secrets.
const MANAGED_HEADER = "# managed-by: omp-agent (non-secret overrides only)";

/** True if `path` exists, is readable, and its first 200 bytes lack MANAGED_HEADER. */
function existsWithoutManagedHeader(path: string): boolean {
  try {
    const head = readFileSync(path, "utf8").slice(0, 200);
    return !head.startsWith(MANAGED_HEADER);
  } catch {
    return false;
  }
}

// ─── Obsidian vault write guard ──────────────────────────────────────────────
// Vault pages change only through `vault://`. A write to the vault folder by
// its filesystem path is denied. The folders come from Obsidian's own registry
// (macOS location), so no vault name or path is hardcoded here. Read once at
// extension load. Dot-directories (`.obsidian`, `.git`) hold no pages.
//
// KNOWN BYPASSES (a guardrail, not a sandbox): a path built from variables,
// `find -delete`, `xargs rm`, git commands that rewrite the working tree.
const OBSIDIAN_REGISTRY = "~/Library/Application Support/obsidian/obsidian.json";

function registeredVaultRoots(): string[] {
  try {
    const { vaults } = JSON.parse(readFileSync(expandHome(OBSIDIAN_REGISTRY), "utf8")) as {
      vaults?: Record<string, { path: string }>;
    };
    return Object.values(vaults ?? {}).map((v) => canonicalPath(v.path));
  } catch {
    return []; // Obsidian is not installed on this host.
  }
}

/** Resolve symlinks of the nearest existing ancestor, so a new file still classifies. */
function canonicalNewPath(path: string): string {
  let base = path;
  while (!existsSync(base) && dirname(base) !== base) base = dirname(base);
  return canonicalPath(base) + path.slice(base.length);
}

function isVaultPage(path: string, cwd: string, roots: string[]): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) return false;
  const abs = canonicalNewPath(resolve(cwd, expandHome(path.replace(/^\$(?:HOME|\{HOME\})(?=\/)/, "~")))).toLowerCase();
  return roots.some((root) => {
    const prefix = root.toLowerCase();
    return abs === prefix || (abs.startsWith(`${prefix}/`) && abs[prefix.length + 1] !== ".");
  });
}

const WRITES_EVERY_ARG_RE = /^(?:rm|rmdir|unlink|mv|touch|mkdir|tee|truncate|sponge|sd)$/;
const WRITES_LAST_ARG_RE = /^(?:cp|ln|rsync|install)$/;
const CODE_WRITE_RE =
  /\bwrite_(?:text|bytes)\(|\b(?:write|append)File(?:Sync)?\(|\bBun\.write\(|(?<![.\w])write\(|\bopen\(.*,\s*(?:mode\s*=\s*)?["'](?:[wax]|r\+)|\bos\.(?:remove|rename|replace|unlink)\(|\.unlink(?:Sync)?\(|\bshutil\.(?:move|copy\w*|rmtree)\(/;

/** Paths that one shell segment writes to. */
function shellWriteTargets(segment: string): string[] {
  const targets: string[] = [];
  const words: string[] = [];
  const tokens = tokenize(segment);
  for (let i = 0; i < tokens.length; i++) {
    const redirect = /^\d*>>?(.*)$/s.exec(tokens[i]!);
    if (!redirect) words.push(tokens[i]!);
    else if (redirect[1]) targets.push(redirect[1]);
    else if (i + 1 < tokens.length) targets.push(tokens[++i]!);
  }
  while (words.length > 0 && /^(?:sudo|command|\w+=.*)$/s.test(words[0]!)) words.shift();
  const name = (words.shift() ?? "").split("/").pop()!;
  const args = words.filter((w) => !w.startsWith("-"));
  if (WRITES_EVERY_ARG_RE.test(name)) targets.push(...args);
  else if (WRITES_LAST_ARG_RE.test(name)) targets.push(...args.slice(-1));
  else if (/^(?:sed|perl)$/.test(name) && words.some((w) => /^-(?:\w*i|-in-place)/.test(w))) targets.push(...args);
  else if (name === "dd") targets.push(...args.filter((w) => w.startsWith("of=")).map((w) => w.slice(3)));
  return targets;
}

/** True if a call writes to a vault page by its filesystem path. */
export function writesVaultDirectly(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  roots: string[],
): boolean {
  if (roots.length === 0) return false;
  const hits = (paths: string[], base = cwd) => paths.some((p) => isVaultPage(p, base, roots));
  if (toolName === "write") return hits([String(input.path ?? "")]);
  if (toolName === "edit") {
    const patch = String(input.input ?? "");
    const moves = [...patch.matchAll(/^MV\s+"?(.+?)"?\s*$/gm)].map((m) => m[1]!);
    return hits([...(input.path ? [String(input.path)] : []), ...editHeaderPaths(patch), ...moves]);
  }
  if (toolName !== "bash" && toolName !== "eval") return false;
  const text = callText(toolName, input);
  if (toolName === "bash") {
    const bases = [cwd, ...[...text.matchAll(CD_TARGET_RE)].map((m) => resolve(cwd, expandHome((m[1] ?? m[2] ?? m[3])!)))];
    const targets = splitTopLevelSegments(text).flatMap(shellWriteTargets);
    if (bases.some((base) => hits(targets, base))) return true;
  }
  const home = homedir();
  const namesVault = roots.some(
    (root) => text.includes(root) || (root.startsWith(`${home}/`) && text.includes(`~${root.slice(home.length)}`)),
  );
  return namesVault && CODE_WRITE_RE.test(text);
}

const VAULT_WRITE_REASON =
  "guardrails: direct writes to vault pages are forbidden. Use the `vault://_/<folder>/<page>.md` URI with `write` or `edit`. An edit header reads `[vault://_/<folder>/<page>.md#TAG]`, with the tag from your last `vault://` read. Read `vault://_/schema.md` before the first write.";

// ─── ansible-vault: forbidden outright ────────────────────────────────────
// The agent never runs ansible-vault. A command that only mentions the name
// (grep, echo) passes. `bin/dotfiles` calls it internally and stays allowed.
//
// KNOWN BYPASSES (a guardrail, not a sandbox): a name built from variables,
// a script file that calls it, the Ansible Python vault library.
const COMMAND_PREFIX_RE =
  /^(?:sudo|doas|command|exec|env|nohup|time|timeout|nice|xargs|uv|uvx|pipx|poetry|run|then|do|else|if|elif|while|until|!|\{|\(|-.*|\d+[smhd]?|\w+=.*)$/s;
// A short option that can take a value (`sudo -u root`, `xargs -I {}`, `env -u FOO`).
const OPTION_WITH_VALUE_RE = /^-[aCDdEghIkLnPprstu]$/;
const ANSIBLE_VAULT_WORD_RE = /(?:^|\/)ansible-vault$/;
const SUBSTITUTION_RE = /(?:\$\(|<\(|`)([^()`]*)/g;
const EXECUTES_RE = /\bsubprocess\b|\bos\.(?:system|popen|exec\w*|spawn\w*)\(|\bsh\(|\$`|\bspawn(?:Sync)?\(|\bexec\w*\(|\btool\.bash\(/;

function shellRunsAnsibleVault(command: string): boolean {
  for (const [, inner] of command.matchAll(SUBSTITUTION_RE)) {
    if (shellRunsAnsibleVault(inner!)) return true;
  }
  return splitTopLevelSegments(command).some((segment) => {
    const words = tokenize(segment);
    while (words.length > 0 && COMMAND_PREFIX_RE.test(words[0]!)) {
      const option = words.shift()!;
      // `sudo -n` takes no value, so never skip over the command itself.
      if (OPTION_WITH_VALUE_RE.test(option) && !ANSIBLE_VAULT_WORD_RE.test(words[0] ?? "")) words.shift();
    }
    const name = (words[0] ?? "").replace(/^\(+/, "").split("/").pop()!;
    if (name === "ansible-vault") return true;
    // `bash -c '…'`, `ssh host '…'`, `eval '…'`: the argument is a command.
    if (!/^(?:(?:ba|z|da)?sh|ssh|eval)$/.test(name)) return false;
    return words.slice(1).some((w) => (/\s/.test(w) ? shellRunsAnsibleVault(w) : name === "eval" && w === "ansible-vault"));
  });
}

/** True if a bash or eval call runs ansible-vault. */
function runsAnsibleVault(toolName: string, input: Record<string, unknown>): boolean {
  if (toolName !== "bash" && toolName !== "eval") return false;
  const text = callText(toolName, input);
  if (toolName === "bash") return shellRunsAnsibleVault(text);
  // eval: an IPython-style `!` line, or a string that starts with the command next to an exec call.
  if (/^\s*!.*\bansible-vault\b/m.test(text)) return true;
  return EXECUTES_RE.test(text) && /["'`]\s*(?:[^"'`\s]*\/)?ansible-vault\b/.test(text);
}

const ANSIBLE_VAULT_REASON =
  "guardrails: `ansible-vault` commands are forbidden. Do not work around this block. Ask the user to run the command in their own terminal.";

// ─── Hook factory ─────────────────────────────────────────────────────────────

export default function guardrails(pi: ExtensionAPI): void {
  learnProcessEnv();
  const vaultRoots = registeredVaultRoots();
  pi.on("tool_call", async (event, ctx) => {
    const { toolName, input } = event;

    // ── Cross-tool protected-artifact guard (checked before anything else) ──
    const artifactHit = referencesProtectedArtifact(input);
    if (artifactHit) {
      return {
        block: true,
        reason: `guardrails: '${toolName}' call references the protected auth artifact '${artifactHit}' — its contents may never reach the agent through any tool`,
      };
    }
    if (BLOCKED_MCP_TOOL_NAMES[toolName]) {
      return {
        block: true,
        reason: `guardrails: '${toolName}' is permanently denied — it can read live session secrets (cookies/localStorage/headers) from the authenticated NESO browser profile`,
      };
    }

    /** Prompt for approval; returns a block result on decline/no-UI, else undefined. */
    const confirmAccess = async (
      title: string,
      detail: string,
      label: string,
    ): Promise<{ block: true; reason: string } | undefined> => {
      if (!ctx.hasUI) {
        return { block: true, reason: `guardrails: '${label}' requires interactive approval, but no UI is available` };
      }
      const approved = await ctx.ui.confirm(title, detail);
      if (!approved) {
        return { block: true, reason: `guardrails: '${label}' was declined by user` };
      }
      return undefined;
    };

    // Any tool other than read/grep/bash (which the hard block covers) that
    // names the shared test-credential file needs approval: write, edit, eval,
    // inline run_code_unsafe. Approve only for expected edits such as .omp/mcp.json.
    if (
      toolName !== "read" &&
      toolName !== "grep" &&
      toolName !== "bash" &&
      inputContainsLiteral(input, SECRET_FILE_LITERAL)
    ) {
      const denial = await confirmAccess(
        `Allow ${toolName} to reference .ai-secrets?`,
        "The call names the shared test-credential file. Approve only if you expect this (for example an edit to .omp/mcp.json).",
        `${toolName} .ai-secrets`,
      );
      if (denial) return denial;
    }

    // run_code_unsafe: guardrails refuses `filename` (the tool runs the file
    // instead of `code`, and this hook cannot prove which file the Playwright
    // server resolves) and empty `code`. Review by the tool-call-auditor model
    // and the approval dialog live in tool-approval-gate.ts.
    if (toolName === "mcp__playwright_browser_run_code_unsafe") {
      if (input.filename) {
        return {
          block: true,
          reason: "guardrails: run_code_unsafe with `filename` is refused. Pass the code inline in `code` so it can be shown before approval.",
        };
      }
      const code = typeof input.code === "string" ? input.code : "";
      if (code === "") {
        return { block: true, reason: "guardrails: run_code_unsafe needs non-empty inline `code`" };
      }
      return undefined;
    }

    /**
     * Hard-block a single content-exposing path, unless it is always-allowed.
     * Shared by `read` and `grep` — both can return file CONTENTS, unlike
     * `glob` (names only, intentionally not gated). Strips read/grep
     * selectors (":50", ":raw", …) before matching. Dotenv reads are not
     * gated here: they are allowed through, and their secret values are
     * masked by the tool_result handler below instead of being prompted.
     */
    const checkContentPath = (rawPath: string): { block: true; reason: string } | undefined => {
      const path = stripSelector(rawPath);
      if (isAlwaysAllowed(path)) return undefined;
      const hardHit = isHardBlocked(path);
      if (hardHit) {
        return { block: true, reason: `guardrails: '${rawPath}' matches blocked pattern '${hardHit}'` };
      }
      return undefined;
    };

    const text = callText(toolName, input);
    // Load before the call runs: the command may delete or rewrite the file.
    loadSecretsForCall(text, ctx.cwd);

    if (writesVaultDirectly(toolName, input, ctx.cwd, vaultRoots)) {
      return { block: true, reason: VAULT_WRITE_REASON };
    }

    if (runsAnsibleVault(toolName, input)) {
      return { block: true, reason: ANSIBLE_VAULT_REASON };
    }

    // ── read tool ──────────────────────────────────────────────────────────────
    if (toolName === "read") {
      const denial = checkContentPath(String(input.path ?? ""));
      if (denial) return denial;
    }

    // ── grep tool ─────────────────────────────────────────────────────────────
    // `path` may be a semicolon-delimited list of roots, each possibly
    // carrying a ":<lines>" selector; grep returns matching LINE CONTENT so
    // it is exactly as sensitive as `read`.
    if (toolName === "grep") {
      const roots = String(input.path ?? ".")
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const root of roots) {
        const denial = checkContentPath(root);
        if (denial) return denial;
      }
    }

    // ── write tool ────────────────────────────────────────────────────────────
    if (toolName === "write") {
      const path = stripSelector(String(input.path ?? ""));
      if (isTotpCli(path)) {
        const denial = await confirmAccess(TOTP_TAMPER_TITLE, TOTP_TAMPER_DETAIL, TOTP_TAMPER_LABEL);
        if (denial) return denial;
      }
      if ((isDotenvPath(path) || maskedPaths.has(canonicalPath(path))) && inputContainsMaskRun(input)) {
        return { block: true, reason: MASK_WRITEBACK_REASON(toolName) };
      }
      if (isDotenvPath(path) && existsWithoutManagedHeader(path)) {
        const denial = await confirmAccess(
          `Overwrite ${path}?`,
          `${path} exists and is not marked '${MANAGED_HEADER}'. Overwriting replaces the whole file, including any secrets it holds.`,
          `overwrite ${path}`,
        );
        if (denial) return denial;
      }
    }

    // ── edit tool ─────────────────────────────────────────────────────────────
    // Surgical and cannot clobber a whole file, so it stays otherwise
    // ungated. Only a mask write-back is blocked: never let the placeholder
    // itself land in a dotenv file as if it were a real value. The edit
    // tool has four modes (src/edit/index.ts): patch and replace put `path`
    // directly in the tool_call input; hashline and apply_patch put only
    // `input` (a diff-language string) and name each edited file with a
    // `[PATH#TAG]` section header instead — so both sources are checked.
    if (toolName === "edit") {
      const directPath = String(input.path ?? "");
      const headerPaths = editHeaderPaths(String(input.input ?? ""));
      const candidatePaths = directPath ? [directPath, ...headerPaths] : headerPaths;
      const targets = candidatePaths.map(stripSelector);
      if (targets.some((p) => isDotenvPath(p) || maskedPaths.has(canonicalPath(p))) && inputContainsMaskRun(input)) {
        return { block: true, reason: MASK_WRITEBACK_REASON(toolName) };
      }
      if (candidatePaths.some((p) => isTotpCli(p))) {
        const denial = await confirmAccess(TOTP_TAMPER_TITLE, TOTP_TAMPER_DETAIL, TOTP_TAMPER_LABEL);
        if (denial) return denial;
      }
    }

    // ── bash tool ─────────────────────────────────────────────────────────────
    if (toolName === "bash") {
      const command = String(input.command ?? "");

      for (const candidate of pathsInCommand(command)) {
        if (isAlwaysAllowed(candidate)) continue;
        const hardHit = isHardBlocked(candidate);
        if (hardHit) {
          return { block: true, reason: `guardrails: command references '${candidate}' which matches blocked pattern '${hardHit}'` };
        }
      }

      // TOTP CLI tamper gate. Only the exact run command passes without a prompt.
      if (pathsInCommand(command).some((t) => isTotpCli(t)) && !TOTP_RUN_COMMAND_RE.test(command.trim())) {
        const denial = await confirmAccess(TOTP_TAMPER_TITLE, TOTP_TAMPER_DETAIL, TOTP_TAMPER_LABEL);
        if (denial) return denial;
      }

      if (secretFileMentions(command).some((t) => isDotenvPath(t)) && inputContainsMaskRun(input)) {
        return { block: true, reason: MASK_WRITEBACK_REASON(toolName) };
      }
    }
  });

  // ── Layers B and C: mask secret values in every tool result ────────────────
  // Failed calls are masked too: `cat .env; false` returns the file as an error.
  pi.on("tool_result", async (event, ctx) => {
    const { toolName, input } = event;
    const text = callText(toolName, input);
    // Load again: the call may have created or changed a secret file.
    loadSecretsForCall(text, ctx.cwd);
    if (hidesOutput(toolName, input)) {
      const output = event.content.map((chunk) => (chunk.type === "text" ? chunk.text : "")).join("\n");
      return { content: [{ type: "text" as const, text: hideOutput(output) }] };
    }
    const scope = scopeOfCall(toolName, input);

    let masked = 0;
    const content = event.content.map((chunk) => {
      if (chunk.type !== "text") return chunk;
      if (scope.envLike) {
        for (const m of chunk.text.matchAll(TAINT_REF_RE)) taintedRefs.add(m[1] ?? `proc://${m[2]}`);
      }
      const sections = toolName === "grep" && !scope.dotenv ? redactGrepSections(chunk.text) : { text: chunk.text, masked: 0 };
      const result = scrubText(sections.text, scope, text);
      if (sections.masked + result.masked === 0) return chunk;
      masked += sections.masked + result.masked;
      return { ...chunk, text: result.text };
    });
    if (masked === 0) return undefined;
    if (toolName === "read") maskedPaths.add(canonicalPath(stripSelector(text)));

    // A nested call returns its text to eval code, which may parse it.
    if (event.parentToolCallId === undefined) {
      content.push({
        type: "text",
        text: `guardrails: masked ${masked} value(s) with *****. Every key you see exists and is set; the value is hidden. Ask the user for a value you need, and never write ***** into a file.`,
      });
    }
    return { content };
  });

  // Text that reaches the model without a tool result: output of background
  // jobs and services, the user's own `!` and `$` runs, and @file mentions.
  pi.on("context", async (event) => {
    let masked = 0;
    const scrub = (text: string, scope: ScrubScope, command: string): string => {
      const result = scrubText(text, scope, command);
      masked += result.masked;
      return result.text;
    };
    const hide = (output: string) => {
      masked++;
      return hideOutput(output);
    };
    const messages = event.messages.map((message) => {
      if (message.role === "bashExecution") {
        const input = { command: message.command };
        if (hidesOutput("bash", input)) return { ...message, output: hide(message.output) };
        return { ...message, output: scrub(message.output, scopeOfCall("bash", input), message.command) };
      }
      if (message.role === "pythonExecution") {
        const input = { code: message.code };
        if (hidesOutput("eval", input)) return { ...message, output: hide(message.output) };
        return { ...message, output: scrub(message.output, scopeOfCall("eval", input), message.code) };
      }
      if (message.role === "fileMention") {
        const files = message.files.map((file) => {
          const dotenv = isDotenvPath(file.path);
          return { ...file, content: scrub(file.content, { dotenv, dump: false, envLike: dotenv }, "") };
        });
        return { ...message, files };
      }
      if (message.role === "custom") {
        // A job notice names its command, so the text itself sets the scope.
        const isJob = JOB_MESSAGE_TYPES[message.customType];
        const scrubCustom = (text: string) => {
          if (isJob && hidesOutput("bash", { command: text })) return hide(text);
          return scrub(text, isJob ? scopeOfCall("bash", { command: text }) : NO_SCOPE, text);
        };
        if (typeof message.content === "string") return { ...message, content: scrubCustom(message.content) };
        const content = message.content.map((chunk) =>
          chunk.type === "text" ? { ...chunk, text: scrubCustom(chunk.text) } : chunk,
        );
        return { ...message, content };
      }
      return message;
    });
    return masked === 0 ? undefined : { messages };
  });
}
