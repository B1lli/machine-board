import { beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app";
import { createTestD1 } from "./d1-shim";
// @ts-ignore 无类型声明的单文件 CLI
import { ask, hostTick, inScope, myKeys, open, query as rawQuery, seal } from "../cli/mb-tx.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "mbtx-"));
const hostHome = path.join(root, "host");
const peerHome = path.join(root, "peer");
const SID = "aaaaaaaa-1111-2222-3333-444444444444";
const HIDDEN = "bbbbbbbb-1111-2222-3333-444444444444";
const use = (h: string) => (process.env.MB_TX_HOME = h);
let cfg: any;
const query = (c: any, q: object, scope = ["*"]) => rawQuery(c, q, scope);

const line = (uuid: string, type: string, content: unknown) =>
  JSON.stringify({ type, uuid, timestamp: "2027-01-01T00:00:00Z", message: { content } });

beforeAll(() => {
  process.env.MB_TX_PROJECTS = path.join(root, "projects");
  const dir = path.join(root, "projects", "demo");
  fs.mkdirSync(dir, { recursive: true });
  const first = line("1", "user", "why keep the margin? password-xyz");
  fs.writeFileSync(
    path.join(dir, `${SID}.jsonl`),
    [
      first,
      first, // 重复行只算一次
      line("2", "assistant", [
        { type: "text", text: "because of the margin rule" },
        { type: "tool_use", id: "toolu_00000001", name: "Bash", input: { command: "ls", description: "list" } },
        { type: "tool_use", id: "toolu_00000002", name: "Bash", input: { command: "cat holdout.txt" } },
      ]),
      line("3", "user", [
        { type: "tool_result", tool_use_id: "toolu_00000001", content: "raw password-xyz" },
        { type: "tool_result", tool_use_id: "toolu_00000002", content: "nope" },
      ]),
      line("4", "assistant", [{ type: "text", text: "L".repeat(90000) }]),
      '{"type":"user","half',
    ].join("\n")
  );
  fs.writeFileSync(path.join(dir, `${HIDDEN}.jsonl`), line("9", "user", "margin secret stuff"));
  const filter = path.join(root, "filter.py");
  fs.writeFileSync(filter, "SKIP={'bbbbbbbb':'private'}\ndef red(s):\n    return s.replace('password-xyz','[redacted]')\n");
  cfg = { filter_py: filter, exclude: {}, allow: {}, hosts: {} };
});

describe("mb tx", () => {
  it("lists, searches, pages and filters; refuses what it must", () => {
    const list = query(cfg, { op: "list" });
    expect(list.sessions).toHaveLength(1);
    expect(list.not_given[0].reason).toBe("private");
    expect(query(cfg, { op: "search", text: "margin" }).hits.map((h: any) => h.n)).toEqual([1, 0]);
    expect(query(cfg, { op: "search", text: "password-xyz" }).hits).toHaveLength(0);
    const page = query(cfg, { op: "read", session: "aaaaaaaa", from: 0 });
    expect(page.messages[0].text).toContain("[redacted]");
    expect(page.messages.at(-1).n).toBe(page.total - 1);
    const rest = query(cfg, { op: "read", session: "aaaaaaaa", ...page.next });
    expect(rest.messages[0].n).toBe(page.total - 1);
    expect(query(cfg, { op: "output", session: "aaaaaaaa", tool: "toolu_00000001" }).output).toBe("raw [redacted]");
    expect(() => query(cfg, { op: "output", session: "aaaaaaaa", tool: "toolu_00000002" })).toThrow("不给");
    expect(() => query(cfg, { op: "read", session: "bbbbbbbb" })).toThrow("private");
    expect(() => query(cfg, { op: "read", session: "../../etc" })).toThrow();
    expect(() => query({ ...cfg, filter_py: "" }, { op: "list" })).toThrow("过滤");
  });

  it("only gives projects on the machine's list", () => {
    const put = (dir: string, id: string) => {
      const d = path.join(root, "projects", dir);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, `${id}.jsonl`), line("x", "user", "margin elsewhere TITLE-OTHER"));
    };
    put("work-other", "cccccccc-1111-2222-3333-444444444444");
    put("work-other--claude-worktrees-demo-fix", "dddddddd-1111-2222-3333-444444444444");
    put("work-alpha--claude-worktrees-x", "eeeeeeee-1111-2222-3333-444444444444");
    const only = (q: object, scope = ["demo"]) => rawQuery(cfg, q, scope);
    const list = only({ op: "list" });
    expect(list.sessions.map((s: any) => s.project)).toEqual(["demo"]);
    expect(list.out_of_scope).toBe(3);
    expect(JSON.stringify(list)).not.toContain("TITLE-OTHER");
    expect(only({ op: "search", text: "elsewhere" }).hits).toHaveLength(0);
    for (const op of ["read", "output"])
      for (const session of ["cccccccc", "dddddddd"])
        expect(() => only({ op, session, tool: "toolu_00000001" })).toThrow("放行范围");
    expect(only({ op: "list" }, ["alpha"]).sessions.map((s: any) => s.session.slice(0, 8))).toEqual(["eeeeeeee"]);
    expect(() => only({ op: "list" }, [])).toThrow("放行范围");
    expect(inScope("-private-tmp-demo", ["demo"])).toBe(false);
    expect(inScope("work-demonstration", ["demo"])).toBe(false);
    expect(inScope("-private-tmp-demo", ["*"])).toBe(true);
    for (const d of ["work-other", "work-other--claude-worktrees-demo-fix", "work-alpha--claude-worktrees-x"])
      fs.rmSync(path.join(root, "projects", d), { recursive: true });
  });

  it("goes through the board encrypted, only for allowed machines, and leaves nothing behind", async () => {
    const env = { DB: createTestD1(), ADMIN_SECRET: "test-admin-secret-0123456789abcdef" };
    const app = createApp();
    const call = (token: string) => async (p: string, method = "GET", body?: unknown) => {
      const res = await app.request(
        `https://hub-test.pages.dev${p}`,
        { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined },
        env
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json() as Promise<any>;
    };
    const admin = call(env.ADMIN_SECRET);
    const host = call((await admin("/api/machines", "POST", { id: "hosta" })).key);
    const peer = call((await admin("/api/machines", "POST", { id: "peerb" })).key);

    use(peerHome);
    const peerPub = myKeys().publicKey;
    use(hostHome);
    const hostPub = myKeys().publicKey;
    const save = (h: string, c: unknown) => fs.writeFileSync(path.join(h, "config.json"), JSON.stringify(c));
    save(hostHome, cfg);
    save(peerHome, { hosts: { hosta: hostPub } });

    const done = new Set<string>();
    const seen: string[] = [];
    const run = async (q: object) => {
      use(peerHome);
      let finished = false;
      const p = ask(peer, "hosta", q, { pollMs: 5, waitMs: 3000 }).finally(() => (finished = true));
      p.catch(() => {});
      // 两端在同一进程里轮流用各自的配置目录
      await Bun.sleep(1);
      while (!finished) {
        use(hostHome);
        await hostTick(host, "hosta", done);
        for (const post of (await host("/api/board")).posts) seen.push(post.content);
        use(peerHome);
        await Bun.sleep(10);
      }
      return p;
    };

    await expect(run({ op: "list" })).rejects.toThrow("允许名单");
    save(hostHome, { ...cfg, allow: { peerb: peerPub } });
    await expect(run({ op: "list" })).rejects.toThrow("放行范围");
    save(hostHome, { ...cfg, allow: { peerb: { key: peerPub, projects: ["demo"] } } });
    expect((await run({ op: "search", text: "margin" })).hits.length).toBe(2);
    expect(seen.join("")).not.toContain("margin");
    use(hostHome);
    await hostTick(host, "hosta", done);
    expect((await host("/api/board")).posts).toHaveLength(0);
    expect(fs.readFileSync(path.join(hostHome, "audit.log"), "utf8")).toContain('"who":"peerb"');

    use(peerHome);
    await expect(ask(peer, "hosta", { op: "list" }, { pollMs: 5, waitMs: 30 })).rejects.toThrow("没有应答");
  });

  it("rejects tampered or re-targeted ciphertext", () => {
    use(peerHome);
    const a = myKeys();
    use(hostHome);
    const b = myKeys();
    const box = seal({ x: 1 }, { privateKey: a.privateKey, peerPublic: b.publicKey, from: "a", to: "b", aad: "q|1" });
    const back = { privateKey: b.privateKey, peerPublic: a.publicKey, from: "a", to: "b" };
    expect(open(box, { ...back, aad: "q|1" })).toEqual({ x: 1 });
    expect(() => open(box, { ...back, aad: "q|2" })).toThrow();
  });
});
