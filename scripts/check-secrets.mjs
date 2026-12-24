#!/usr/bin/env node
/**
 * Lightweight pre-commit secret scanner for this repo.
 *
 * Rule: never commit real credentials or token-identifying fragments
 * (115 cookies, Aliyun refresh tokens, STRM access tokens, Haisou / Prowlarr /
 * LLM API keys, GitHub tokens, DB passwords, tokenized URLs, token screenshots
 * or DB/log dumps). Docs/examples may only use placeholders and variable names.
 *
 * Usage: node scripts/check-secrets.mjs
 * Exit code 0 = clean, 1 = suspected secret(s) found.
 *
 * This is a guard rail, not a replacement for reviewing `git diff --cached`
 * or checking git history before publishing a branch.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const run = (args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });

const tracked = run(["ls-files", "-z"]).split("\0").filter(Boolean);
const staged = run(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"])
  .split("\0")
  .filter(Boolean);
const files = [...new Set([...tracked, ...staged])].sort();

const SKIP_EXT =
  /\.(png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|tgz|tar|fpk|woff2?|ttf|otf|mp4|mkv|mov|wasm)$/i;
const PLACEHOLDER =
  /(test|example|sample|dummy|fake|placeholder|your[-_ ]|changeme|redacted|secret-token|wrong-token|MEDIA_TRACK|fixture|xxx+|\.\.\.|…)/i;
const SAFE_DB_PASSWORDS = new Set(["mediatrack", "postgres", "password", "pass", "example"]);

function isPlaceholder(value, line = "") {
  return (
    PLACEHOLDER.test(value) ||
    /(test|example|sample|dummy|fake|placeholder|test key|\.\.\.)/i.test(line) ||
    value.includes("<") ||
    value.includes("${")
  );
}

function mask(value) {
  if (value.length <= 12) return value;
  return `${value.slice(0, 4)}…${value.slice(-3)} (len ${value.length})`;
}

/** @type {Array<{file:string,line:number,kind:string,value:string}>} */
const findings = [];

const SENSITIVE_PATH =
  /(^|\/)(\.env|\.env\.(local|production|development|test)|cookies?\.(json|txt)|secrets?\.(json|txt)|credentials?\.(json|txt)|[^/]*backup[^/]*\.(tar|gz|tgz|zip)|pgdata)(\/|$)|\.(pem|key|p12|pfx|sqlite3?|db)$/i;

for (const file of files) {
  if (SENSITIVE_PATH.test(file) && !/(^|\/)\.env\.example$/.test(file)) {
    findings.push({ file, line: 0, kind: "sensitive-filename", value: path.basename(file) });
  }
}

/**
 * High-signal token shapes (no generic long-string scanning).
 * Each regex's first capture group (or whole match) is masked before output.
 */
const HIGH_SIGNAL = [
  ["idatariver-key", /\bidr_[A-Za-z0-9]{20,}\b/g],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g],
  ["openai-style-key", /\bsk-[A-Za-z0-9_-]{24,}\b/g],
  [
    "jwt",
    /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  ],
  ["private-key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g],
  ["bearer-token", /\bBearer\s+([A-Za-z0-9._~+/=-]{24,})/g],
];

/**
 * Strong credential key assigned a QUOTED literal value (not a variable/call).
 * Catches hardcoded `apiKey: "<32 chars>"`, `password: "..."`, `refreshToken: "..."`.
 * Deliberately does NOT match generic `token` / `cookie` / `secret` identifiers:
 * those are everywhere in tests (`cookie: "UID=test"`) and the high-signal URL /
 * env patterns above cover real values without drowning the report in fixtures.
 */
const QUOTED_ASSIGNMENT =
  /\b(?:apiKey|api_key|apikey|accessToken|access_token|refreshToken|refresh_token|clientSecret|client_secret|secretKey|secret_key|authToken|auth_token|privateKey|private_key|password|passwd)\b["'`]?\s*[:=]\s*(?:"([^"\n]{24,})"|'([^'\n]{24,})'|`([^`\n]{24,})`)/gi;
const ENV_ASSIGNMENT =
  /^\s*(?:export\s+)?[A-Z0-9_]*(?:TOKEN|SECRET|API_?KEY|COOKIE|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*\s*=\s*["']?([A-Za-z0-9._~+/=-]{24,})["']?\s*$/;
const TOKENIZED_URL =
  /[?&](?:token|apikey|api_key|access_token|refresh_token|sign|password|pwd)=([^&#\s"'`<>]+)/gi;
const DB_URI_PASSWORD =
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^:\s/@]+:([^@\s/]{8,})@/gi;

for (const file of files) {
  if (SKIP_EXT.test(file)) continue;
  let text;
  try {
    const full = path.join(root, file);
    if (statSync(full).size > 2 * 1024 * 1024) continue;
    text = readFileSync(full, "utf8");
  } catch {
    continue;
  }
  if (text.includes("\u0000")) continue;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const report = (kind, value) => {
      if (value.length < 8 || isPlaceholder(value, line)) return;
      findings.push({ file, line: i + 1, kind, value: mask(value) });
    };

    for (const [kind, regex] of HIGH_SIGNAL) {
      regex.lastIndex = 0;
      let match;
      while ((match = regex.exec(line)) !== null) {
        // The private-key header itself has no value; only flag it when the
        // line doesn't look like a placeholder/example block.
        if (kind === "private-key") {
          if (!isPlaceholder(match[0], line)) {
            findings.push({ file, line: i + 1, kind, value: "PRIVATE KEY header" });
          }
        } else {
          report(kind, match[1] ?? match[0]);
        }
        if (match.index === regex.lastIndex) regex.lastIndex += 1;
      }
    }

    QUOTED_ASSIGNMENT.lastIndex = 0;
    let m;
    while ((m = QUOTED_ASSIGNMENT.exec(line)) !== null) {
      report("quoted-secret-assignment", m[1] ?? m[2] ?? m[3] ?? "");
      if (m.index === QUOTED_ASSIGNMENT.lastIndex) QUOTED_ASSIGNMENT.lastIndex += 1;
    }

    const env = ENV_ASSIGNMENT.exec(line);
    if (env) report("env-secret-assignment", env[1]);

    TOKENIZED_URL.lastIndex = 0;
    while ((m = TOKENIZED_URL.exec(line)) !== null) {
      const value = m[1];
      if (value.length >= 16 && !isPlaceholder(value, line)) report("tokenized-url", value);
      if (m.index === TOKENIZED_URL.lastIndex) TOKENIZED_URL.lastIndex += 1;
    }

    DB_URI_PASSWORD.lastIndex = 0;
    while ((m = DB_URI_PASSWORD.exec(line)) !== null) {
      if (!SAFE_DB_PASSWORDS.has(m[1]) && !isPlaceholder(m[1], line)) {
        report("db-uri-password", m[1]);
      }
      if (m.index === DB_URI_PASSWORD.lastIndex) DB_URI_PASSWORD.lastIndex += 1;
    }
  }
}

// de-dupe (a single literal can match both a broad and a narrow pattern)
const seen = new Set();
const unique = findings.filter((f) => {
  const key = `${f.file}:${f.line}:${f.kind}:${f.value}`;
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
});

if (unique.length === 0) {
  console.log(`OK: scanned ${files.length} tracked/staged files; no token/credential patterns found.`);
  process.exit(0);
}

console.error(
  `Found ${unique.length} suspected secret/token item(s); remove or replace with placeholders:\n`,
);
for (const f of unique) {
  console.error(`  ${f.file}${f.line ? `:${f.line}` : ""}  [${f.kind}]  ${f.value}`);
}
console.error("\nDo NOT paste real credentials here. See AGENTS.md 'token / 凭据红线'.");
process.exit(1);
