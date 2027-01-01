#!/usr/bin/env node
/**
 * mb tx — 让允许名单里的另一台机器按需查本机的 Claude 对话记录。零依赖，不调用任何模型。
 * 传输：board 留言（唯一能真删除、且不会唤醒 `mb watch` 的现有接口），内容端到端加密：
 * X25519 静态密钥对 + HKDF-SHA256 + AES-256-GCM，双方公钥在本地配置里固定。
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PAGE_CHARS = 40000;
const SEARCH_BUDGET_MS = 15000;
const WAIT_MS = 45000;
const POLL_MS = 3000;
const MAX_SKEW_MS = 10 * 60 * 1000;
const DEFAULT_OUTPUT_BLOCK = "sealed|holdout|blackbox|exam";

const homeDir = () => process.env.MB_TX_HOME || path.join(os.homedir(), ".machine-board", "tx");
const projectsDir = () => process.env.MB_TX_PROJECTS || path.join(os.homedir(), ".claude", "projects");
const file = (name) => path.join(homeDir(), name);

function readJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
}

function writePrivate(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  fs.writeFileSync(p, text, { mode: 0o600 });
}

export const loadConfig = () => ({ allow: {}, hosts: {}, exclude: {}, ...readJson(file("config.json"), {}) });
const saveConfig = (cfg) => writePrivate(file("config.json"), JSON.stringify(cfg, null, 2) + "\n");

// ---------------------------------------------------------------------------
// 加密
// ---------------------------------------------------------------------------
export function myKeys() {
  const p = file("key.pem");
  if (!fs.existsSync(p)) {
    const { privateKey } = crypto.generateKeyPairSync("x25519");
    writePrivate(p, privateKey.export({ type: "pkcs8", format: "pem" }));
  }
  const privateKey = crypto.createPrivateKey(fs.readFileSync(p));
  const publicKey = crypto.createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64");
  return { privateKey, publicKey };
}

function deriveKey(privateKey, peerPublic, salt, from, to) {
  const shared = crypto.diffieHellman({
    privateKey,
    publicKey: crypto.createPublicKey({ key: Buffer.from(peerPublic, "base64"), type: "spki", format: "der" }),
  });
  return Buffer.from(crypto.hkdfSync("sha256", shared, salt, `mb-tx1|${from}|${to}`, 32));
}

export function seal(obj, { privateKey, peerPublic, from, to, aad }) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", deriveKey(privateKey, peerPublic, salt, from, to), iv);
  c.setAAD(Buffer.from(aad));
  const data = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]);
  return [salt, iv, c.getAuthTag(), data].map((b) => b.toString("base64")).join(".");
}

export function open(text, { privateKey, peerPublic, from, to, aad }) {
  const [salt, iv, tag, data] = text.split(".").map((s) => Buffer.from(s, "base64"));
  const d = crypto.createDecipheriv("aes-256-gcm", deriveKey(privateKey, peerPublic, salt, from, to), iv, {
    authTagLength: 16,
  });
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(data), d.final()]).toString("utf8"));
}

// ---------------------------------------------------------------------------
// 过滤：复用本机已有的 Python 过滤脚本（提供 red() 和可选的 SKIP）。没配或加载失败就什么都不给。
// ---------------------------------------------------------------------------
const FILTER_LOADER = `
import ast,json,sys
src=open(sys.argv[1],encoding='utf-8').read();g={'__name__':'mbfilter'};found=False
for n in ast.parse(src).body:
    if any(isinstance(x,ast.Name) and x.id=='OUT' for x in ast.walk(n)): continue
    exec(compile(ast.Module(body=[n],type_ignores=[]),sys.argv[1],'exec'),g)
    if isinstance(n,ast.FunctionDef) and n.name=='red': found=True;break
assert found,'filter script has no red()'
q=json.load(sys.stdin)
json.dump({'texts':[g['red'](t) for t in q],'skip':g.get('SKIP',{})},sys.stdout)
`;

export function runFilter(cfg, texts) {
  if (!cfg.filter_py) throw new Error("本机没有配置过滤脚本（mb tx filter <脚本.py>），按规定什么都不给");
  const r = spawnSync("python3", ["-B", "-c", FILTER_LOADER, cfg.filter_py], {
    input: JSON.stringify(texts),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60000,
  });
  if (r.status !== 0) throw new Error("本机过滤脚本运行失败，按规定什么都不给");
  return JSON.parse(r.stdout);
}

// ---------------------------------------------------------------------------
// 读对话
// ---------------------------------------------------------------------------
export function listFiles() {
  const out = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(projectsDir(), { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {}
  const homeSlug = os.homedir().replace(/[^A-Za-z0-9]/g, "-");
  for (const d of dirs) {
    const dir = path.join(projectsDir(), d.name);
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue; // 不跟软链接
      const p = path.join(dir, f.name);
      const st = fs.statSync(p);
      out.push({
        id: f.name.slice(0, -6),
        project: d.name.startsWith(homeSlug) ? d.name.slice(homeSlug.length + 1) || "~" : d.name,
        path: p,
        mtime: st.mtimeMs,
        size: st.size,
      });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** 分块逐行读，几十 MB 的文件也不整份进内存；回调返回 false 即停。 */
function eachLine(p, fn) {
  const fd = fs.openSync(p, "r");
  try {
    const buf = Buffer.alloc(1 << 20);
    let rest = [];
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      let start = 0;
      let nl;
      while ((nl = buf.indexOf(10, start)) !== -1 && nl < n) {
        rest.push(Buffer.from(buf.subarray(start, nl)));
        const line = Buffer.concat(rest).toString("utf8");
        rest = [];
        start = nl + 1;
        if (fn(line) === false) return;
      }
      if (start < n) rest.push(Buffer.from(buf.subarray(start, n)));
    }
    if (rest.length) fn(Buffer.concat(rest).toString("utf8")); // 正在写的半行解析会失败，自然跳过
  } finally {
    fs.closeSync(fd);
  }
}

const clean = (s) =>
  s
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<(local-command-\w+|command-\w+)>[\s\S]*?<\/\1>/g, "")
    .trim();

const ACTIONS = new Set(["Agent", "start_session", "SendMessage", "send_message", "wrap_up", "AskUserQuestion", "spawn_task"]);

/** 一行记录 → 零或多条可读消息（命令输出不在内）。 */
function parseLine(line, seen) {
  if (line.slice(0, 60).includes('"api-request-blob"')) return [];
  let d;
  try {
    d = JSON.parse(line);
  } catch {
    return [];
  }
  let type = d.type;
  let content = d.message?.content;
  const a = d.attachment;
  if (type === "attachment" && a?.type === "queued_command" && ["human", "peer"].includes(a.origin?.kind)) {
    type = "user";
    content = a.prompt;
  }
  if ((type !== "user" && type !== "assistant") || d.isSidechain) return [];
  if (d.uuid) {
    if (seen.has(d.uuid)) return [];
    seen.add(d.uuid);
  }
  if (typeof content === "string") content = [{ type: "text", text: content }];
  const out = [];
  const add = (who, text) => out.push({ time: d.timestamp || "", who, text });
  for (const c of content || []) {
    if (c.type === "text") {
      const s = clean(c.text || "");
      if (!s) continue;
      if (type === "assistant") add("Claude", s);
      else if (d.isCompactSummary || s.startsWith("This session is being continued")) add("压缩摘要", s);
      else if (s.slice(0, 400).includes("cross-session-message")) add("别的会话来信", s);
      else if (
        d.isMeta ||
        s === "Tool loaded." ||
        s.slice(0, 600).includes("<task-notification>") ||
        /^(\[SYSTEM NOTIFICATION|<side-sessions-event|Base directory for this skill)/.test(s)
      )
        continue;
      else add("用户或任务书", s);
    } else if (c.type === "tool_use") {
      const name = String(c.name || "").split("__").pop();
      const input = c.input || {};
      if (ACTIONS.has(name))
        add(`Claude 动作 ${name}`, Object.entries(input).map(([k, v]) => `${k}：${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n"));
      else if (name === "Bash") add("Claude 动作", `（命令 ${c.id}）${input.description || "无说明"}`);
      else if (name === "Write" || name === "Edit") add("Claude 动作", `（${name}）${input.file_path}`);
    } else if (c.type === "tool_result" && type === "user") {
      const r = typeof c.content === "string" ? c.content : (c.content || []).map((z) => z?.text || "").join("");
      const head = r.slice(0, 200);
      if (head.includes("answered") && /question/i.test(head)) add("用户选择", r.slice(0, 1500));
    }
  }
  return out;
}

/** 按顺序遍历一条对话里的消息；n 是稳定序号（文件只追加，翻页不会错位）。 */
function eachMessage(p, fn) {
  const seen = new Set();
  let n = 0;
  eachLine(p, (line) => {
    for (const m of parseLine(line, seen)) if (fn({ n: n++, ...m }) === false) return false;
  });
  return n;
}

function titleOf(f) {
  const fd = fs.openSync(f.path, "r");
  try {
    const chunk = (pos, len) => {
      const b = Buffer.alloc(len);
      return b.toString("utf8", 0, fs.readSync(fd, b, 0, len, pos));
    };
    const head = chunk(0, Math.min(f.size, 262144));
    const text = head + chunk(Math.max(f.size - 262144, 0), Math.min(f.size, 262144));
    for (const key of ["customTitle", "aiTitle"]) {
      const all = [...text.matchAll(new RegExp(`"${key}":("(?:[^"\\\\]|\\\\.)*")`, "g"))];
      if (all.length) return JSON.parse(all.at(-1)[1]);
    }
    const seen = new Set();
    for (const line of head.split("\n")) {
      const m = parseLine(line, seen).find((x) => x.who === "用户或任务书");
      if (m) return m.text.slice(0, 80).replace(/\n/g, " ");
    }
    return "";
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// 四类查询。对方发来的只当查询参数；会话只能按 id 从目录清单里找，拼不出别的路径。
// ---------------------------------------------------------------------------
function excludedMap(cfg) {
  return { ...runFilter(cfg, []).skip, ...cfg.exclude };
}
const reasonFor = (excluded, id) => Object.entries(excluded).find(([k]) => id.startsWith(k))?.[1];

/**
 * 放行范围：按“所属项目目录”判断。工作树目录算到它的主项目头上（工作树自己的名字不算数）；
 * 不在用户主目录下的（临时目录等）说不清属于谁，只有 '*' 才给。
 */
const slug = (s) => String(s).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
export function inScope(project, scope = []) {
  if (scope.includes("*")) return true;
  if (project.startsWith("-") || project === "~") return false;
  const owner = `-${slug(project.split("--claude-worktrees-")[0])}-`;
  return scope.some((p) => slug(p) && owner.includes(`-${slug(p)}-`));
}

function select(q, scope) {
  const since = q.days ? Date.now() - Number(q.days) * 86400000 : 0;
  const proj = String(q.project || "").toLowerCase();
  const sid = String(q.session || "");
  return listFiles().filter(
    (f) => inScope(f.project, scope) && f.mtime >= since && f.project.toLowerCase().includes(proj) && f.id.startsWith(sid)
  );
}

function one(q, excluded, scope) {
  if (!/^[0-9a-f-]{6,36}$/i.test(String(q.session || ""))) throw new Error("session 要给对话 id（至少前 6 位）");
  const found = select({ session: q.session }, scope);
  if (!found.length) throw new Error("这条对话不在放行范围（或没有这条）");
  if (found.length > 1) throw new Error("id 前缀对上了多条，给长一点");
  const why = reasonFor(excluded, found[0].id);
  if (why) throw new Error(`这条对话不给：${why}`);
  return found[0];
}

export function query(cfg, q, scope = []) {
  if (!scope.length) throw new Error("不在放行范围：本机没给你放行任何项目");
  const outOfScope = listFiles().filter((f) => !inScope(f.project, scope)).length;
  const excluded = excludedMap(cfg);

  if (q.op === "list") {
    const want = String(q.title || "").toLowerCase();
    const limit = Math.min(Number(q.limit) || 40, 100);
    const rows = [];
    const held = [];
    for (const f of select(q, scope)) {
      if (rows.length >= limit) break;
      const why = reasonFor(excluded, f.id);
      if (why) {
        held.push({ session: f.id.slice(0, 8), reason: why });
        continue;
      }
      const title = titleOf(f);
      if (title.toLowerCase().includes(want)) rows.push({ f, title });
    }
    const titles = runFilter(cfg, rows.map((r) => r.title)).texts;
    const sessions = rows
      .map((r, i) => ({
        session: r.f.id.slice(0, 13),
        project: r.f.project,
        title: titles[i],
        last_active: new Date(r.f.mtime).toISOString(),
        kb: Math.round(r.f.size / 1024),
      }))
      .filter((s) => !want || s.title.toLowerCase().includes(want));
    return { sessions, not_given: held, out_of_scope: outOfScope };
  }

  if (q.op === "search") {
    const words = String(q.text || "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) throw new Error("要给关键词");
    const limit = Math.min(Number(q.limit) || 20, 50);
    const escaped = words.map((w) => JSON.stringify(w).slice(1, -1));
    const files = select({ days: 30, ...q }, scope);
    const t0 = Date.now();
    const candidates = [];
    const held = [];
    let scanned = 0;
    for (const f of files) {
      if (candidates.length >= limit * 3 || Date.now() - t0 > SEARCH_BUDGET_MS) break;
      scanned++;
      const why = reasonFor(excluded, f.id);
      if (why) {
        held.push({ session: f.id.slice(0, 8), reason: why });
        continue;
      }
      // 先在原始行上粗筛，整份没有关键词的文件不解析
      let maybe = false;
      eachLine(f.path, (l) => {
        const low = l.toLowerCase();
        if (escaped.every((w) => low.includes(w))) maybe = true;
        return !maybe;
      });
      if (!maybe) continue;
      const hits = [];
      eachMessage(f.path, (m) => {
        const low = m.text.toLowerCase();
        if (words.every((w) => low.includes(w))) hits.push(m);
        if (hits.length > 5) hits.shift(); // 每条对话留最新 5 处
      });
      for (const m of hits.reverse()) candidates.push({ f, m });
    }
    const texts = runFilter(cfg, candidates.map((c) => c.m.text)).texts;
    const hits = [];
    candidates.forEach((c, i) => {
      // 过滤后仍然命中才给，否则能靠搜索试出被隐去的内容
      const low = texts[i].toLowerCase();
      if (hits.length >= limit || !words.every((w) => low.includes(w))) return;
      const at = low.indexOf(words[0]);
      hits.push({
        session: c.f.id.slice(0, 13),
        project: c.f.project,
        n: c.m.n,
        time: c.m.time,
        who: c.m.who,
        context: texts[i].slice(Math.max(at - 200, 0), at + 300),
      });
    });
    return { hits, scanned_files: scanned, total_files: files.length, complete: scanned === files.length, not_given: held, out_of_scope: outOfScope };
  }

  if (q.op === "read") {
    const f = one(q, excluded, scope);
    const tail = q.from === undefined ? Math.min(Number(q.tail) || 20, 200) : 0;
    const from = Number(q.from) || 0;
    const window = [];
    const total = eachMessage(f.path, (m) => {
      if (tail) {
        window.push(m);
        if (window.length > tail) window.shift();
      } else if (m.n >= from && window.length < 200) window.push(m);
    });
    const texts = runFilter(cfg, window.map((m) => m.text)).texts;
    const messages = [];
    let used = 0;
    let next = null;
    for (let i = 0; i < window.length; i++) {
      const m = window[i];
      const offset = m.n === from ? Number(q.offset) || 0 : 0;
      const room = PAGE_CHARS - used;
      if (room < 500) {
        next = { from: m.n };
        break;
      }
      const text = texts[i].slice(offset, offset + room);
      messages.push({ n: m.n, time: m.time, who: m.who, text });
      used += text.length;
      if (offset + text.length < texts[i].length) {
        next = { from: m.n, offset: offset + text.length };
        break;
      }
    }
    const last = window.at(-1)?.n;
    if (!next && last !== undefined && last + 1 < total) next = { from: last + 1 };
    return { session: f.id, project: f.project, total, messages, next };
  }

  if (q.op === "output") {
    const f = one(q, excluded, scope);
    const id = String(q.tool || "");
    if (!/^[A-Za-z0-9_-]{8,}$/.test(id)) throw new Error("tool 要给命令编号");
    let input = null;
    let output = null;
    eachLine(f.path, (line) => {
      if (!line.includes(id)) return true;
      try {
        for (const c of JSON.parse(line).message?.content || []) {
          if (c.type === "tool_use" && c.id === id) input = JSON.stringify(c.input);
          if (c.type === "tool_result" && c.tool_use_id === id)
            output = typeof c.content === "string" ? c.content : (c.content || []).map((z) => z?.text || "").join("\n");
        }
      } catch {}
      return output === null;
    });
    if (input === null || output === null) throw new Error("没找到这条命令的输出");
    if (new RegExp(cfg.output_block || DEFAULT_OUTPUT_BLOCK, "i").test(input + "\n" + output))
      throw new Error("这条命令的输出不给：名字或内容涉及封存、盲测或考题");
    const text = runFilter(cfg, [output]).texts[0];
    const offset = Number(q.offset) || 0;
    const end = offset + PAGE_CHARS;
    return { session: f.id, tool: id, output: text.slice(offset, end), next: end < text.length ? { offset: end } : null };
  }

  throw new Error("不支持的操作");
}

// ---------------------------------------------------------------------------
// board 两端
// ---------------------------------------------------------------------------
export function boardApi() {
  const saved = readJson(path.join(os.homedir(), ".machine-board", "config.json"), {});
  const url = (process.env.MB_URL || saved.url || "").replace(/\/+$/, "");
  const key = process.env.MB_KEY || saved.key || "";
  if (!url || !key) throw new Error("没有 board 凭证：先 mb join，或设 MB_URL 和 MB_KEY");
  return async (endpoint, method = "GET", body) => {
    const res = await fetch(url + endpoint, {
      method,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`board HTTP ${res.status}`);
    return res.json();
  };
}

const posts = async (api) => (await api("/api/board?limit=200")).posts;
const myId = async (api) => (await api("/api/auth/me")).identity.id;
const postTitle = (p) => {
  const [v, kind, to, id] = String(p.title).split(" ");
  return v === "tx1" ? { kind, to, tid: id } : null;
};

function audit(entry) {
  fs.mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file("audit.log"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 });
}

/** 本机端处理一轮：答新请求，删掉对方读完或过期的应答。 */
export async function hostTick(api, me, done) {
  const cfg = loadConfig();
  const all = await posts(api);
  const mine = all.flatMap((p) => {
    const t = postTitle(p);
    return t ? [{ ...p, ...t }] : [];
  });
  const ttl = Math.min(Number(cfg.ttl_hours) || 24, 24) * 3600000;
  for (const r of mine.filter((p) => p.kind === "r" && p.author_id === me)) {
    const asked = mine.some((p) => p.kind === "q" && p.tid === r.tid);
    if (!asked || Date.now() - Date.parse(r.created_at) > ttl) await api(`/api/board/${r.id}`, "DELETE");
  }
  for (const p of all) {
    const t = postTitle(p);
    if (!t || t.kind !== "q" || t.to !== me || done.has(t.tid)) continue;
    const answered = all.some((x) => x.author_id === me && postTitle(x)?.kind === "r" && postTitle(x)?.tid === t.tid);
    done.add(t.tid);
    if (answered) continue;
    const who = p.author_id;
    const title = `tx1 r ${who} ${t.tid}`;
    const { key: peer, projects: scope = [] } = cfg.allow[who]?.key ? cfg.allow[who] : { key: cfg.allow[who] };
    if (!peer) {
      audit({ who, result: "拒绝：不在允许名单" });
      await api("/api/board", "POST", { title, content: "DENY 你不在本机的允许名单里" });
      continue;
    }
    const keys = { privateKey: myKeys().privateKey, peerPublic: peer };
    let q;
    try {
      q = open(p.content, { ...keys, from: who, to: me, aad: `q|${t.tid}` });
    } catch {
      audit({ who, result: "拒绝：解不开（公钥对不上）" });
      await api("/api/board", "POST", { title, content: "DENY 解不开你的请求：两边记的公钥对不上" });
      continue;
    }
    if (!(Math.abs(Date.now() - q.ts) < MAX_SKEW_MS)) continue; // 旧请求重放，不理
    let answer;
    try {
      answer = { ok: true, data: query(cfg, q, scope) };
    } catch (e) {
      answer = { ok: false, error: e.code ? "本机读取出错" : e.message };
    }
    audit({ who, op: q.op, session: q.session, text: q.text, tool: q.tool, result: answer.ok ? "给了" : answer.error });
    await api("/api/board", "POST", { title, content: seal(answer, { ...keys, from: me, to: who, aad: `r|${t.tid}` }) });
  }
}

/** 对方端：发请求、等应答、删请求（本机看到请求没了就删应答）。 */
export async function ask(api, host, q, { waitMs = WAIT_MS, pollMs = 1500 } = {}) {
  const peer = loadConfig().hosts[host];
  if (!peer) throw new Error(`没记过 ${host} 的公钥：先 mb tx host ${host} <公钥>`);
  const me = await myId(api);
  for (const p of await posts(api))
    if (p.author_id === me && postTitle(p)?.kind === "q" && Date.now() - Date.parse(p.created_at) > MAX_SKEW_MS)
      await api(`/api/board/${p.id}`, "DELETE");
  const id = crypto.randomBytes(8).toString("hex");
  const keys = { privateKey: myKeys().privateKey, peerPublic: peer };
  const content = seal({ ...q, ts: Date.now() }, { ...keys, from: me, to: host, aad: `q|${id}` });
  const { post } = await api("/api/board", "POST", { title: `tx1 q ${host} ${id}`, content });
  try {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, pollMs));
      let list;
      try {
        list = await posts(api);
      } catch {
        continue;
      }
      const res = list.find((p) => p.author_id === host && p.title === `tx1 r ${me} ${id}`);
      if (!res) continue;
      if (res.content.startsWith("DENY ")) throw new Error(res.content.slice(5));
      const answer = open(res.content, { ...keys, from: host, to: me, aad: `r|${id}` });
      if (!answer.ok) throw new Error(answer.error);
      return answer.data;
    }
    throw new Error(
      `${Math.round(waitMs / 1000)} 秒没有应答：${host} 上的读取程序没开、机器在睡眠或断网。请求已撤回，稍后重试即可。`
    );
  } finally {
    await api(`/api/board/${post.id}`, "DELETE").catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 命令行
// ---------------------------------------------------------------------------
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function running() {
  const s = readJson(file("serve.json"), null);
  // pid 活着且最近还在轮询才算，避免 pid 被别的进程复用后误杀
  return s && alive(s.pid) && Date.now() - s.polled < 120000 ? s : null;
}

async function serve() {
  const api = boardApi();
  const me = await myId(api);
  const done = new Set();
  for (;;) {
    try {
      await hostTick(api, me, done);
      writePrivate(file("serve.json"), JSON.stringify({ pid: process.pid, me, polled: Date.now() }));
    } catch (e) {
      console.error(new Date().toISOString(), e.message);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

const HELP = `mb tx — 查另一台机器上的 Claude 对话（加密，不花模型额度）

查的一方:
  mb tx key                                  打印本机的 board 身份和公钥，交给对方
  mb tx host <对方机器id> <对方公钥>          记一次
  mb tx list [--project 词] [--title 词] [--days N]
  mb tx search <关键词...> [--project 词] [--session id] [--days 30]
  mb tx read <对话id> [--tail 20 | --from N [--offset C]]
  mb tx output <对话id> <命令编号>            某条命令的原始输出（过滤后）
  （多台机器时加 --on <机器id>；--json 出原始结果）

被查的一方:
  mb tx filter <过滤脚本.py>                  脚本要提供 red(文本)，可带 SKIP={id前缀:原因}
  mb tx allow <机器id> <公钥> --project <目录名片段> [--project ...]   （要全部写 --project '*'）
  mb tx deny <机器id>
  mb tx exclude <对话id前缀> <原因>
  mb tx serve [--daemon]  |  mb tx status  |  mb tx stop  |  mb tx log`;

function print(op, data) {
  if (op === "list")
    for (const s of data.sessions) console.log(`${s.session}  ${s.last_active.slice(0, 16)}Z  ${s.kb}KB  [${s.project}] ${s.title}`);
  if (op === "search") {
    for (const h of data.hits) console.log(`\n== ${h.session} #${h.n} ${h.time.slice(0, 16)}Z ${h.who} [${h.project}]\n${h.context}`);
    console.log(`\n命中 ${data.hits.length}；查了 ${data.scanned_files}/${data.total_files} 个对话${data.complete ? "" : "（没查完，用 --project/--days/--session 缩小）"}`);
  }
  if (op === "read") {
    for (const m of data.messages) console.log(`\n### #${m.n} ${m.time.slice(0, 16)}Z ${m.who}\n${m.text}`);
    const n = data.next;
    console.log(`\n共 ${data.total} 条。${n ? `接着读: mb tx read ${data.session.slice(0, 13)} --from ${n.from}${n.offset ? ` --offset ${n.offset}` : ""}` : "已到最新。"}`);
  }
  if (op === "output") console.log(data.output + (data.next ? `\n[还有，--offset ${data.next.offset}]` : ""));
  if (data.out_of_scope) console.log(`另有 ${data.out_of_scope} 个对话不在放行范围。`);
  for (const h of data.not_given || []) console.log(`不给：${h.session}（${h.reason}）`);
}

export async function txMain(argv) {
  const [cmd, ...rest] = argv;
  const flags = {};
  const args = [];
  const projects = [];
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith("--")) args.push(rest[i]);
    else if (["--json", "--daemon"].includes(rest[i])) flags[rest[i].slice(2)] = true;
    else {
      flags[rest[i].slice(2)] = rest[++i];
      if (rest[i - 1] === "--project" && rest[i]) projects.push(rest[i]);
    }
  }
  const cfg = loadConfig();

  if (cmd === "key") return console.log(`${await myId(boardApi())} ${myKeys().publicKey}`);
  if (cmd === "host" || cmd === "allow") {
    const [id, key] = args;
    if (!id || !key) throw new Error(`用法: mb tx ${cmd} <机器id> <公钥>`);
    if (cmd === "host") cfg.hosts[id] = key;
    else cfg.allow[id] = { key, projects };
    saveConfig(cfg);
    if (cmd === "host") return console.log("记下了");
    return console.log(projects.length ? `记下了，放行项目：${projects.join(", ")}` : "记下了，但没写 --project：什么都不会给");
  }
  if (cmd === "deny") {
    delete cfg.allow[args[0]];
    saveConfig(cfg);
    return console.log("已移出允许名单");
  }
  if (cmd === "filter") {
    cfg.filter_py = path.resolve(args[0]);
    runFilter(cfg, ["试一下"]);
    saveConfig(cfg);
    return console.log("过滤脚本可用，记下了");
  }
  if (cmd === "exclude") {
    cfg.exclude[args[0]] = args.slice(1).join(" ") || "本机设了不给";
    saveConfig(cfg);
    return console.log("记下了");
  }
  if (cmd === "serve") {
    if (running()) return console.log(`已经在跑，pid ${running().pid}`);
    runFilter(cfg, []);
    if (!flags.daemon) return serve();
    fs.mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
    const log = fs.openSync(file("serve.log"), "a", 0o600);
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "serve"], { detached: true, stdio: ["ignore", log, log] });
    child.unref();
    return console.log(`已在后台启动，pid ${child.pid}；看状态 mb tx status，停 mb tx stop`);
  }
  if (cmd === "status") {
    const s = running();
    console.log(s ? `在跑：pid ${s.pid}，身份 ${s.me}，${Math.round((Date.now() - s.polled) / 1000)} 秒前查过 board` : "没在跑");
    const allowed = Object.entries(cfg.allow).map(([id, a]) => `${id} [${a.projects?.join(", ") || "未放行任何项目"}]`);
    return console.log(`允许名单：${allowed.join("; ") || "（空）"}`);
  }
  if (cmd === "stop") {
    const s = running();
    if (s) process.kill(s.pid);
    fs.rmSync(file("serve.json"), { force: true });
    const api = boardApi();
    const me = await myId(api);
    for (const p of await posts(api))
      if (p.author_id === me && postTitle(p)?.kind === "r") await api(`/api/board/${p.id}`, "DELETE");
    return console.log(s ? "停了，board 上的应答已删" : "本来就没在跑；board 上的应答已删");
  }
  if (cmd === "log") {
    try {
      return console.log(fs.readFileSync(file("audit.log"), "utf8").trim().split("\n").slice(-50).join("\n"));
    } catch {
      return console.log("还没有人读过");
    }
  }

  const q = {
    list: () => ({ op: "list", project: flags.project, title: flags.title, days: flags.days, limit: flags.limit }),
    search: () => ({ op: "search", text: args.join(" "), project: flags.project, session: flags.session, ...(flags.days ? { days: flags.days } : {}), limit: flags.limit }),
    read: () => ({ op: "read", session: args[0], tail: flags.tail, from: flags.from, offset: flags.offset }),
    output: () => ({ op: "output", session: args[0], tool: args[1], offset: flags.offset }),
  }[cmd];
  if (!q) return console.log(cmd === "ask" ? "按一句人话提问还没做；先用 mb tx search。" : HELP);
  const hosts = Object.keys(cfg.hosts);
  const host = flags.on || (hosts.length === 1 ? hosts[0] : null);
  if (!host) throw new Error("先 mb tx host <机器id> <公钥>；记了多台时加 --on <机器id>");
  const t0 = Date.now();
  const data = await ask(boardApi(), host, q());
  if (flags.json) console.log(JSON.stringify(data));
  else print(cmd, data);
  console.error(`用时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
}

const isMain = (() => {
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isMain) {
  txMain(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
