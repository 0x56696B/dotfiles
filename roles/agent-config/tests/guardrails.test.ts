// Run: bun test ./roles/agent-config/tests/guardrails.test.ts
// Every value here is fake.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import guardrails, { writesVaultDirectly } from "../files/omp/agent/extensions/guardrails.ts";

const TOKEN = "Zq7Xw2Lm9Tb4Rk8Vn3Hc6Pd1";
type Result = { block?: boolean; content: { text: string }[] } | undefined;
type Handler = (event: unknown, ctx: unknown) => Promise<Result>;
const handlers: Record<string, Handler> = {};
let dir: string;
let prompts = 0;
const ctx = () => ({ cwd: dir, hasUI: true, ui: { confirm: async () => (prompts++, true) } });

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "guardrails-"));
  writeFileSync(join(dir, ".env"), `DEMO_API_KEY=${TOKEN}\n`);
  process.env.GUARD_TEST_LOGIN = "fakeuser-login";
  const api = { on: (name: string, handler: Handler) => (handlers[name] = handler) };
  // The factory only calls `on`, so a full ExtensionAPI is not needed here.
  guardrails(api as unknown as ExtensionAPI);
});
afterAll(() => {
  delete process.env.GUARD_TEST_LOGIN;
  rmSync(dir, { recursive: true });
});

async function seen(command: string, output: string, toolName = "bash"): Promise<string> {
  const input = toolName === "bash" ? { command } : { path: command };
  const result = await handlers.tool_result!({ toolName, input, content: [{ type: "text", text: output }] }, ctx());
  return result ? result.content[0].text : output;
}

test.each([
  ["env", "SMTP_LOGIN=other-login\nDB_PIN=48151623\nPORT=8080", "SMTP_LOGIN=*****\nDB_PIN=*****\nPORT=8080"],
  ["ssh host env", "SMTP_LOGIN=other-login", "SMTP_LOGIN=*****"],
  ["docker compose config", "services:\n  app:\n    environment:\n      smtp_login: other-login\n      DEBUG: \"true\"", "services:\n  app:\n    environment:\n      smtp_login: *****\n      DEBUG: \"true\""],
  ["docker inspect app", '        "SMTP_LOGIN=other-login",', '        "SMTP_LOGIN=*****",'],
  ["python3 -c 'import os; print(os.environ)'", "{'SMTP_LOGIN': 'other-login'}", "{'SMTP_LOGIN': '*****'}"],
  ['echo "$GUARD_TEST_LOGIN"', "fakeuser-login", "*****"],
])("masks values printed by %s", async (command, output, expected) => {
  expect(await seen(command, output)).toBe(expected);
});

test("shows URLs and hides the secret parts", async () => {
  const output = await seen(
    ".env",
    `API_URL=https://host.example.internal:8888/v1\nDB_URL=postgres://app:hunter2@db:5432/x\nHOOK=https://h.example/s/${TOKEN}?token=abc\nMODEL=anthropic/claude-haiku-4-5`,
    "read",
  );
  expect(output).toStartWith(
    "API_URL=https://host.example.internal:8888/v1\nDB_URL=postgres://app:*****@db:5432/x\nHOOK=https://h.example/s/*****?token=*****\nMODEL=*****",
  );
});

test.each([
  "printenv GUARD_TEST_LOGIN",
  "bw get password item",
  "x=$(bw get password item); echo $x",
  "cut -d= -f2 .env",
  "cut -d= -f2 .env | cut -c1-12",
  "cut -d= -f2 .env | fold -w6",
  "head -c 12 .env",
  "echo ${DEMO_API_KEY:0:8}",
])("hides the whole output of %s", async (command) => {
  expect(await seen(command, "Zq7Xw2\nLm9Tb4")).toStartWith("guardrails: the call ran, and its output (2 lines) is hidden");
});

test("lists key names of a dotenv file", async () => {
  expect(await seen("cut -d= -f1 .env", "DEMO_API_KEY")).toBe("DEMO_API_KEY");
});

test("reading the spill of a hidden call stays hidden", async () => {
  await seen("bw list items", "[backgrounded as job-1] local://41.log");
  expect(await seen("local://41.log", "s3cretvalue", "read")).toStartWith("guardrails: the call ran");
});

test.each(["env", "printenv HOME", "python3 -c 'import os; print(os.environ)'", "bw get password item"])(
  "asks no approval for %s",
  async (command) => {
    prompts = 0;
    expect(await handlers.tool_call!({ toolName: "bash", input: { command } }, ctx())).toBeUndefined();
    expect(prompts).toBe(0);
  },
);

test.each([
  ["bash", { command: "ansible-vault view inventory/host_vars/h.yml" }],
  ["bash", { command: "cd inventory && sudo /opt/homebrew/bin/ansible-vault edit h.yml" }],
  ["bash", { command: "ANSIBLE_CONFIG=a.cfg uv run ansible-vault encrypt h.yml" }],
  ["bash", { command: 'echo "$(ansible-vault view h.yml)"' }],
  ["bash", { command: "bash -c 'ansible-vault decrypt h.yml'" }],
  ["bash", { command: "find . -name h.yml | xargs ansible-vault view" }],
  ["bash", { command: "sudo -u root ansible-vault view h.yml" }],
  ["bash", { command: "sudo -n ansible-vault view h.yml" }],
  ["bash", { command: "ls | xargs -I {} ansible-vault decrypt {}" }],
  ["bash", { command: "env -u FOO ansible-vault edit h.yml" }],
  ["eval", { code: 'import subprocess\nsubprocess.run(["ansible-vault", "view", "h.yml"])' }],
  ["eval", { code: "!ansible-vault view h.yml" }],
])("forbids %s running ansible-vault: %j", async (toolName, input) => {
  expect((await handlers.tool_call!({ toolName, input }, ctx()))?.block).toBe(true);
});

test.each([
  ["bash", { command: "grep -rn ansible-vault bin" }],
  ["bash", { command: "echo 'run ansible-vault yourself'" }],
  ["bash", { command: "bin/dotfiles -m local_mac -r git" }],
  ["eval", { code: 'print("ansible-vault is forbidden")' }],
])("allows %s that only mentions ansible-vault: %j", async (toolName, input) => {
  expect(await handlers.tool_call!({ toolName, input }, ctx())).toBeUndefined();
});

test("forbids direct writes to vault pages and allows vault:// and reads", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "vault-guard-")));
  const vault = join(base, "pages");
  const repo = join(base, "repo");
  mkdirSync(join(vault, "notes"), { recursive: true });
  mkdirSync(repo);
  symlinkSync(vault, join(repo, "link"));
  const check = (tool: string, input: Record<string, unknown>, cwd = repo) => writesVaultDirectly(tool, input, cwd, [vault]);
  const page = `${vault}/notes/a.md`;

  const blocked: [string, Record<string, unknown>, string?][] = [
    ["write", { path: page }],
    ["write", { path: "link/notes/new.md" }],
    ["write", { path: "notes/new.md" }, vault],
    ["edit", { input: `[${page}#A1B2]\nCUT 1.=1` }],
    ["edit", { input: `[${repo}/x.md#A1B2]\nMV ${page}` }],
    ["edit", { path: page }],
    ["bash", { command: `echo hi >> "${page}"` }],
    ["bash", { command: `cd ${vault} && echo hi > notes/a.md` }],
    ["bash", { command: `rm ${page}` }],
    ["bash", { command: `cp /tmp/a.md ${page}` }],
    ["bash", { command: `sed -i '' s/a/b/ ${page}` }],
    ["bash", { command: `python3 - <<'E'\nopen("${page}", "w").write("x")\nE` }],
    ["eval", { code: `from pathlib import Path\nPath("${page}").write_text("x")` }],
  ];
  const allowed: [string, Record<string, unknown>, string?][] = [
    ["write", { path: "vault://_/notes/a.md" }, vault],
    ["edit", { input: "[vault://_/notes/a.md#A1B2]\nCUT 1.=1" }, vault],
    ["write", { path: `${repo}/notes/a.md` }],
    ["write", { path: `${vault}-other/a.md` }],
    ["write", { path: `${vault}/.obsidian/app.json` }],
    ["read", { path: page }],
    ["bash", { command: `cat ${page} > /tmp/copy.md 2>/dev/null` }],
    ["bash", { command: `cp ${page} /tmp/copy.md` }],
    ["bash", { command: `git -C ${vault} status 2>&1` }],
    ["eval", { code: `print(open("${page}").read())` }],
  ];
  const label = ([tool, input]: [string, Record<string, unknown>, string?]) => `${tool} ${JSON.stringify(input)}`;
  expect(blocked.filter((c) => !check(...c)).map(label)).toEqual([]);
  expect(allowed.filter((c) => check(...c)).map(label)).toEqual([]);
  rmSync(base, { recursive: true });
});
