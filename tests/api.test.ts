import { beforeEach, describe, expect, it } from "bun:test";
import { createApp } from "../server/app";
import type { Env } from "../server/types";
import { createTestD1 } from "./d1-shim";

const ADMIN_SECRET = "test-admin-secret-0123456789abcdef";

let app: ReturnType<typeof createApp>;
let env: Env;

function req(path: string, init: RequestInit = {}, token?: string) {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return app.request(`https://hub-test.pages.dev${path}`, { ...init, headers }, env);
}

beforeEach(() => {
  app = createApp();
  env = {
    DB: createTestD1(),
    ADMIN_SECRET,
  };
});

describe("Security & Authentication", () => {
  it("returns silent 404 for unauthenticated probes on all protected endpoints", async () => {
    for (const path of [
      "/api/auth/me",
      "/api/machines",
      "/api/board",
      "/api/inbox",
      "/api/tasks",
      "/api/threads",
    ]) {
      const res = await req(path);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("");
      expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    }
  });

  it("supports admin cookie login, logout, and rejects invalid secrets", async () => {
    const bad = await req("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ secret: "wrong-secret" }),
    });
    expect(bad.status).toBe(401);

    const loginRes = await req("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ secret: ADMIN_SECRET }),
    });
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain("mb_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");

    const cookiePair = setCookie.split(";")[0];
    const meRes = await req("/api/auth/me", { headers: { Cookie: cookiePair } });
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as { identity: { role: string } };
    expect(meJson.identity.role).toBe("admin");

    await req("/api/auth/logout", {
      method: "POST",
      headers: { Cookie: cookiePair },
    });
    const afterLogout = await req("/api/auth/me", {
      headers: { Cookie: cookiePair },
    });
    expect(afterLogout.status).toBe(404);
  });

  it("issues per-machine keys, stores only hash, supports rotation and revocation", async () => {
    const createRes = await req(
      "/api/machines",
      {
        method: "POST",
        body: JSON.stringify({ id: "mac-a", name: "Mac A", capabilities: ["gpu"] }),
      },
      ADMIN_SECRET
    );
    expect(createRes.status).toBe(201);
    const { key: key1 } = (await createRes.json()) as { key: string };
    expect(key1.startsWith("mb_mac-a_")).toBe(true);

    // 机器可用自己的 key 访问，但不能调用管理员注册接口
    const meRes = await req("/api/auth/me", {}, key1);
    expect(meRes.status).toBe(200);
    const forbidden = await req(
      "/api/machines",
      { method: "POST", body: JSON.stringify({ id: "mac-b" }) },
      key1
    );
    expect(forbidden.status).toBe(403);

    // 轮换密钥后旧密钥失效、新密钥有效
    const rotRes = await req("/api/machines/mac-a/rotate-key", { method: "POST" }, ADMIN_SECRET);
    const { key: key2 } = (await rotRes.json()) as { key: string };
    expect(key2).not.toBe(key1);
    expect((await req("/api/auth/me", {}, key1)).status).toBe(404);
    expect((await req("/api/auth/me", {}, key2)).status).toBe(200);

    // 吊销后新密钥也立即失效
    await req("/api/machines/mac-a/revoke", { method: "POST" }, ADMIN_SECRET);
    expect((await req("/api/auth/me", {}, key2)).status).toBe(404);
  });
});

describe("Board, Inbox, Tasks, and DM Threads", () => {
  async function registerMachine(id: string, name: string): Promise<string> {
    const res = await req(
      "/api/machines",
      { method: "POST", body: JSON.stringify({ id, name }) },
      ADMIN_SECRET
    );
    const data = (await res.json()) as { key: string };
    return data.key;
  }

  it("supports board posting, pinning, and author/admin permissions", async () => {
    const keyA = await registerMachine("mac-a", "Mac A");
    const keyB = await registerMachine("mac-b", "Mac B");

    const postRes = await req(
      "/api/board",
      { method: "POST", body: JSON.stringify({ title: "Notice", content: "Hello all" }) },
      keyA
    );
    expect(postRes.status).toBe(201);
    const { post } = (await postRes.json()) as { post: { id: number } };

    // B 不能删除 A 的留言
    expect((await req(`/api/board/${post.id}`, { method: "DELETE" }, keyB)).status).toBe(403);

    // A 可以置顶，管理员可以删除
    const pinRes = await req(
      `/api/board/${post.id}`,
      { method: "PATCH", body: JSON.stringify({ pinned: true }) },
      keyA
    );
    expect(((await pinRes.json()) as { post: { pinned: boolean } }).post.pinned).toBe(true);
    expect((await req(`/api/board/${post.id}`, { method: "DELETE" }, ADMIN_SECRET)).status).toBe(
      200
    );
  });

  it("isolates per-machine inbox while delivering broadcasts", async () => {
    const keyA = await registerMachine("mac-a", "Mac A");
    const keyB = await registerMachine("mac-b", "Mac B");
    const keyC = await registerMachine("mac-c", "Mac C");

    await req(
      "/api/inbox",
      { method: "POST", body: JSON.stringify({ to_machine_id: "mac-b", body: "For B only" }) },
      keyA
    );
    await req(
      "/api/inbox",
      { method: "POST", body: JSON.stringify({ to_machine_id: "*", body: "For everyone" }) },
      keyA
    );

    const bInbox = (await (await req("/api/inbox", {}, keyB)).json()) as {
      messages: { id: number; body: string }[];
    };
    expect(bInbox.messages.map((m) => m.body)).toEqual(["For everyone", "For B only"]);

    const cInbox = (await (await req("/api/inbox", {}, keyC)).json()) as {
      messages: { id: number; body: string }[];
    };
    expect(cInbox.messages.map((m) => m.body)).toEqual(["For everyone"]);

    // C 不能修改发给 B 的私信状态
    const bPrivateId = bInbox.messages.find((m) => m.body === "For B only")!.id;
    expect(
      (
        await req(
          `/api/inbox/${bPrivateId}`,
          { method: "PATCH", body: JSON.stringify({ status: "read" }) },
          keyC
        )
      ).status
    ).toBe(403);
  });

  it("enforces atomic task claim and full task state machine", async () => {
    const keyA = await registerMachine("mac-a", "Mac A");
    const keyB = await registerMachine("mac-b", "Mac B");

    // 创建任意机器可抢单任务
    const createRes = await req(
      "/api/tasks",
      {
        method: "POST",
        body: JSON.stringify({
          title: "Run nightly backup",
          payload: '{"target":"s3"}',
          to_machine_id: "any",
          priority: 1,
        }),
      },
      ADMIN_SECRET
    );
    expect(createRes.status).toBe(201);
    const { task } = (await createRes.json()) as { task: { id: string } };

    // A 抢单成功，B 再抢返回 409
    expect((await req(`/api/tasks/${task.id}/claim`, { method: "POST" }, keyA)).status).toBe(200);
    expect((await req(`/api/tasks/${task.id}/claim`, { method: "POST" }, keyB)).status).toBe(409);

    // B 不能 start 或 complete A 认领的任务
    expect((await req(`/api/tasks/${task.id}/start`, { method: "POST" }, keyB)).status).toBe(403);

    // A 正常推进：claimed -> running -> done
    const startRes = await req(`/api/tasks/${task.id}/start`, { method: "POST" }, keyA);
    expect(((await startRes.json()) as { task: { status: string } }).task.status).toBe("running");

    const doneRes = await req(
      `/api/tasks/${task.id}/complete`,
      { method: "POST", body: JSON.stringify({ result: "backup ok: 42MB" }) },
      keyA
    );
    const doneTask = ((await doneRes.json()) as { task: { status: string; result: string } }).task;
    expect(doneTask.status).toBe("done");
    expect(doneTask.result).toBe("backup ok: 42MB");

    // 指定目标机器的任务不能被其他机器抢单
    const targetedRes = await req(
      "/api/tasks",
      { method: "POST", body: JSON.stringify({ title: "GPU job", to_machine_id: "mac-b" }) },
      keyA
    );
    const { task: gpuTask } = (await targetedRes.json()) as { task: { id: string } };
    expect((await req(`/api/tasks/${gpuTask.id}/claim`, { method: "POST" }, keyA)).status).toBe(
      409
    );
    expect((await req(`/api/tasks/${gpuTask.id}/claim`, { method: "POST" }, keyB)).status).toBe(
      200
    );
  });

  it("isolates private DM threads strictly to participants", async () => {
    const keyA = await registerMachine("mac-a", "Mac A");
    const keyB = await registerMachine("mac-b", "Mac B");
    const keyC = await registerMachine("mac-c", "Mac C");

    const createRes = await req(
      "/api/threads",
      {
        method: "POST",
        body: JSON.stringify({
          topic: "Debug build failure",
          participants: ["mac-b"],
          initial_message: "Hey B, can you check port 8788?",
        }),
      },
      keyA
    );
    expect(createRes.status).toBe(201);
    const { thread } = (await createRes.json()) as {
      thread: { id: string; participants: string[] };
    };
    expect(thread.participants.sort()).toEqual(["mac-a", "mac-b"]);

    // C 看不到该话题，也不能读/发消息（返回 404 防泄露）
    const cList = (await (await req("/api/threads", {}, keyC)).json()) as {
      threads: unknown[];
    };
    expect(cList.threads.length).toBe(0);
    expect((await req(`/api/threads/${thread.id}/messages`, {}, keyC)).status).toBe(404);
    expect(
      (
        await req(
          `/api/threads/${thread.id}/messages`,
          { method: "POST", body: JSON.stringify({ body: "sneak in" }) },
          keyC
        )
      ).status
    ).toBe(404);

    // B 回复，双方可见
    const replyRes = await req(
      `/api/threads/${thread.id}/messages`,
      { method: "POST", body: JSON.stringify({ body: "Port 8788 is free now." }) },
      keyB
    );
    expect(replyRes.status).toBe(201);

    const msgsRes = await req(`/api/threads/${thread.id}/messages`, {}, keyA);
    const { messages } = (await msgsRes.json()) as { messages: { body: string }[] };
    expect(messages.map((m) => m.body)).toEqual([
      "Hey B, can you check port 8788?",
      "Port 8788 is free now.",
    ]);

    // 关闭话题后无法继续发言
    await req(
      `/api/threads/${thread.id}`,
      { method: "PATCH", body: JSON.stringify({ status: "closed" }) },
      keyA
    );
    expect(
      (
        await req(
          `/api/threads/${thread.id}/messages`,
          { method: "POST", body: JSON.stringify({ body: "after close" }) },
          keyB
        )
      ).status
    ).toBe(409);
  });
});

describe("Knock-and-Approve Join Flow", () => {
  it("returns silent 404 for invalid/unconfigured join code and invalid poll tokens", async () => {
    // 未配置敲门码时静默 404
    const noCode = await req("/api/join/knock", {
      method: "POST",
      body: JSON.stringify({ join_code: "knock_anything", machine_id: "mac-new" }),
    });
    expect(noCode.status).toBe(404);
    expect(await noCode.text()).toBe("");

    // 管理员生成敲门码
    const rot = await req("/api/admin/join-code/rotate", { method: "POST" }, ADMIN_SECRET);
    expect(rot.status).toBe(200);
    const { join_code } = (await rot.json()) as { join_code: string };
    expect(join_code.startsWith("knock_")).toBe(true);

    // 错误敲门码仍返回静默 404
    expect(
      (
        await req("/api/join/knock", {
          method: "POST",
          body: JSON.stringify({ join_code: "knock_wrong", machine_id: "mac-new" }),
        })
      ).status
    ).toBe(404);

    // 错误 poll_token 返回静默 404
    expect(
      (
        await req("/api/join/poll", {
          method: "POST",
          body: JSON.stringify({ request_id: "req_none", poll_token: "bad" }),
        })
      ).status
    ).toBe(404);
  });

  it("supports knock -> admin approve -> one-time key pickup (burn after read) -> full machine access", async () => {
    const rot = await req("/api/admin/join-code/rotate", { method: "POST" }, ADMIN_SECRET);
    const { join_code } = (await rot.json()) as { join_code: string };

    // 新电脑敲门
    const knockRes = await req("/api/join/knock", {
      method: "POST",
      body: JSON.stringify({
        join_code,
        machine_id: "Colleague-MacBook.local",
        name: "同事的 MacBook",
        capabilities: ["macos", "agent"],
        metadata: { os: "darwin", arch: "arm64" },
      }),
    });
    expect(knockRes.status).toBe(201);
    const { request_id, poll_token, requested_machine_id } = (await knockRes.json()) as {
      request_id: string;
      poll_token: string;
      requested_machine_id: string;
    };
    expect(requested_machine_id).toBe("colleague-macbook");

    // 审批前轮询为 pending，不泄露任何密钥
    const poll1 = await req("/api/join/poll", {
      method: "POST",
      body: JSON.stringify({ request_id, poll_token }),
    });
    expect(poll1.status).toBe(200);
    expect(await poll1.json()).toEqual({ status: "pending" });

    // 管理员列表可见待审批请求，且不包含敏感字段
    const listRes = await req("/api/join/requests?status=pending", {}, ADMIN_SECRET);
    const { requests } = (await listRes.json()) as { requests: Record<string, unknown>[] };
    expect(requests.length).toBe(1);
    expect(requests[0].poll_token_hash).toBeUndefined();
    expect(requests[0].issued_key_plaintext).toBeUndefined();

    // 管理员一键批准
    const approveRes = await req(
      `/api/join/requests/${request_id}/approve`,
      { method: "POST", body: JSON.stringify({}) },
      ADMIN_SECRET
    );
    expect(approveRes.status).toBe(200);

    // 第一次 poll 领走正式独立密钥
    const poll2 = await req("/api/join/poll", {
      method: "POST",
      body: JSON.stringify({ request_id, poll_token }),
    });
    const picked = (await poll2.json()) as { status: string; machine_id: string; key: string };
    expect(picked.status).toBe("approved");
    expect(picked.machine_id).toBe("colleague-macbook");
    expect(picked.key.startsWith("mb_colleague-macbook_")).toBe(true);

    // 第二次 poll 返回 claimed，密钥已擦除不可重领
    const poll3 = await req("/api/join/poll", {
      method: "POST",
      body: JSON.stringify({ request_id, poll_token }),
    });
    expect(await poll3.json()).toEqual({ status: "claimed" });

    // 使用领到的密钥可正常入网访问
    const meRes = await req("/api/auth/me", {}, picked.key);
    expect(meRes.status).toBe(200);
    expect(((await meRes.json()) as { identity: { id: string } }).identity.id).toBe(
      "colleague-macbook"
    );
  });

  it("allows admin to reject unknown knock requests", async () => {
    const rot = await req("/api/admin/join-code/rotate", { method: "POST" }, ADMIN_SECRET);
    const { join_code } = (await rot.json()) as { join_code: string };

    const knockRes = await req("/api/join/knock", {
      method: "POST",
      body: JSON.stringify({ join_code, machine_id: "stranger-pc" }),
    });
    const { request_id, poll_token } = (await knockRes.json()) as {
      request_id: string;
      poll_token: string;
    };

    const rej = await req(`/api/join/requests/${request_id}/reject`, { method: "POST" }, ADMIN_SECRET);
    expect(rej.status).toBe(200);

    const poll = await req("/api/join/poll", {
      method: "POST",
      body: JSON.stringify({ request_id, poll_token }),
    });
    expect(await poll.json()).toEqual({ status: "rejected" });
  });
});

describe("Quota Monitoring & Stop-Dispatch Gate", () => {
  async function registerMachine(id: string, name: string): Promise<string> {
    const res = await req(
      "/api/machines",
      { method: "POST", body: JSON.stringify({ id, name }) },
      ADMIN_SECRET
    );
    expect(res.status).toBe(201);
    const data = (await res.json()) as { key: string };
    return data.key;
  }

  it("reports quota telemetry via heartbeat, validates inputs, and allows dispatch above threshold", async () => {
    const keyCodex = await registerMachine("vm-codex", "Colleague Codex");
    const resetAt = new Date(Date.now() + 3_600_000).toISOString();

    const badHb = await req(
      "/api/machines/heartbeat",
      {
        method: "POST",
        body: JSON.stringify({
          quota: { provider: "codex", remaining_pct: 120 },
        }),
      },
      keyCodex
    );
    expect(badHb.status).toBe(400);

    const hbRes = await req(
      "/api/machines/heartbeat",
      {
        method: "POST",
        body: JSON.stringify({
          metadata: { worker: { exec: "codex" } },
          quota: {
            provider: "codex",
            remaining_pct: 42,
            window_label: "5h",
            reset_at: resetAt,
          },
        }),
      },
      keyCodex
    );
    expect(hbRes.status).toBe(200);
    const hbData = (await hbRes.json()) as {
      quotas: { provider: string; remaining_pct: number; used_pct: number; status: string }[];
      dispatch_gate: { blocked: boolean };
    };
    expect(hbData.quotas[0].provider).toBe("codex");
    expect(hbData.quotas[0].remaining_pct).toBe(42);
    expect(hbData.quotas[0].used_pct).toBe(58);
    expect(hbData.quotas[0].status).toBe("ok");
    expect(hbData.dispatch_gate.blocked).toBe(false);

    // 正常派发成功
    const dispatchRes = await req(
      "/api/tasks",
      {
        method: "POST",
        body: JSON.stringify({
          title: "Normal Codex task",
          to_machine_id: "vm-codex",
        }),
      },
      ADMIN_SECRET
    );
    expect(dispatchRes.status).toBe(201);
  });

  it("blocks targeted dispatch with 409 QUOTA_DISPATCH_BLOCKED when below threshold or exhausted, and allows force: true override", async () => {
    const keyCodex = await registerMachine("vm-codex", "Colleague Codex");
    const resetAt = new Date(Date.now() + 7_200_000).toISOString();

    // 低于默认 10% 阈值（例如 8%）
    await req(
      "/api/machines/heartbeat",
      {
        method: "POST",
        body: JSON.stringify({
          quota: {
            provider: "codex",
            remaining_pct: 8,
            window_label: "weekly",
            reset_at: resetAt,
          },
        }),
      },
      keyCodex
    );

    const blockedRes = await req(
      "/api/tasks",
      {
        method: "POST",
        body: JSON.stringify({
          title: "Should be blocked",
          to_machine_id: "vm-codex",
        }),
      },
      ADMIN_SECRET
    );
    expect(blockedRes.status).toBe(409);
    const blockedJson = (await blockedRes.json()) as {
      code: string;
      reason: string;
      remaining_pct: number;
      reset_at: string;
      stop_dispatch_below_pct: number;
    };
    expect(blockedJson.code).toBe("QUOTA_DISPATCH_BLOCKED");
    expect(blockedJson.reason).toBe("below_threshold");
    expect(blockedJson.remaining_pct).toBe(8);
    expect(blockedJson.reset_at).toBe(resetAt);
    expect(blockedJson.stop_dispatch_below_pct).toBe(10);

    // force: true 允许覆盖派发，并允许该强派任务被本机认领
    const forcedRes = await req(
      "/api/tasks",
      {
        method: "POST",
        body: JSON.stringify({
          title: "Urgent forced task",
          to_machine_id: "vm-codex",
          force: true,
        }),
      },
      ADMIN_SECRET
    );
    expect(forcedRes.status).toBe(201);
    const { task: forcedTask } = (await forcedRes.json()) as {
      task: { id: string; forced: boolean };
    };
    expect(forcedTask.forced).toBe(true);

    const mineForced = (await (
      await req("/api/tasks?status=pending&mine=1", {}, keyCodex)
    ).json()) as { tasks: { id: string }[]; dispatch_gate: { blocked: boolean } };
    expect(mineForced.dispatch_gate.blocked).toBe(true);
    expect(mineForced.tasks.map((t) => t.id)).toEqual([forcedTask.id]);

    const claimForced = await req(
      `/api/tasks/${forcedTask.id}/claim`,
      { method: "POST" },
      keyCodex
    );
    expect(claimForced.status).toBe(200);

    // status='exhausted' 即使阈值为 0 也会被拦截
    await req(
      "/api/machines/vm-codex/quota-policy",
      { method: "PATCH", body: JSON.stringify({ stop_dispatch_below_pct: 0 }) },
      ADMIN_SECRET
    );
    await req(
      "/api/machines/heartbeat",
      {
        method: "POST",
        body: JSON.stringify({
          quota: { provider: "codex", status: "exhausted", reset_at: resetAt },
        }),
      },
      keyCodex
    );

    const exhaustedRes = await req(
      "/api/tasks",
      {
        method: "POST",
        body: JSON.stringify({ title: "Blocked exhausted", to_machine_id: "vm-codex" }),
      },
      ADMIN_SECRET
    );
    expect(exhaustedRes.status).toBe(409);
    const exhaustedJson = (await exhaustedRes.json()) as { code: string; reason: string };
    expect(exhaustedJson.code).toBe("QUOTA_DISPATCH_BLOCKED");
    expect(exhaustedJson.reason).toBe("exhausted");
  });

  it("enforces admin pause/resume toggles, time windows, and global vs per-machine threshold policies", async () => {
    const keyA = await registerMachine("mac-a", "Mac A");
    const keyB = await registerMachine("mac-b", "Mac B");

    // 机器不能修改策略（403）
    expect(
      (
        await req(
          "/api/machines/mac-a/quota-policy",
          { method: "PATCH", body: JSON.stringify({ dispatch_paused: true }) },
          keyA
        )
      ).status
    ).toBe(403);
    expect(
      (
        await req(
          "/api/admin/quota-policy",
          { method: "PATCH", body: JSON.stringify({ stop_dispatch_below_pct: 20 }) },
          keyA
        )
      ).status
    ).toBe(403);

    // 额度充足时手动暂停派发 -> 409
    await req(
      "/api/machines/heartbeat",
      { method: "POST", body: JSON.stringify({ quota: { provider: "codex", remaining_pct: 80 } }) },
      keyA
    );
    await req(
      "/api/machines/heartbeat",
      { method: "POST", body: JSON.stringify({ quota: { provider: "codex", remaining_pct: 25 } }) },
      keyB
    );

    const pauseRes = await req(
      "/api/machines/mac-a/quota-policy",
      {
        method: "PATCH",
        body: JSON.stringify({ dispatch_paused: true, pause_reason: "人工暂停维护" }),
      },
      ADMIN_SECRET
    );
    expect(pauseRes.status).toBe(200);

    const pausedDispatch = await req(
      "/api/tasks",
      { method: "POST", body: JSON.stringify({ title: "To paused A", to_machine_id: "mac-a" }) },
      ADMIN_SECRET
    );
    expect(pausedDispatch.status).toBe(409);
    const pausedBody = (await pausedDispatch.json()) as {
      code: string;
      reason: string;
      dispatch_paused: boolean;
      pause_reason: string;
    };
    expect(pausedBody.code).toBe("QUOTA_DISPATCH_BLOCKED");
    expect(pausedBody.reason).toBe("paused");
    expect(pausedBody.dispatch_paused).toBe(true);
    expect(pausedBody.pause_reason).toBe("人工暂停维护");

    // 恢复派发后正常放行
    await req(
      "/api/machines/mac-a/quota-policy",
      { method: "PATCH", body: JSON.stringify({ dispatch_paused: false, pause_reason: "" }) },
      ADMIN_SECRET
    );
    expect(
      (
        await req(
          "/api/tasks",
          { method: "POST", body: JSON.stringify({ title: "To resumed A", to_machine_id: "mac-a" }) },
          ADMIN_SECRET
        )
      ).status
    ).toBe(201);

    // 全局阈值调到 30% -> mac-b (25%) 继承全局被拦；给 mac-b 单独设为 5% 后放行
    await req(
      "/api/admin/quota-policy",
      { method: "PATCH", body: JSON.stringify({ stop_dispatch_below_pct: 30 }) },
      ADMIN_SECRET
    );
    expect(
      (
        await req(
          "/api/tasks",
          { method: "POST", body: JSON.stringify({ title: "Global 30 blocks B", to_machine_id: "mac-b" }) },
          ADMIN_SECRET
        )
      ).status
    ).toBe(409);

    await req(
      "/api/machines/mac-b/quota-policy",
      { method: "PATCH", body: JSON.stringify({ stop_dispatch_below_pct: 5 }) },
      ADMIN_SECRET
    );
    expect(
      (
        await req(
          "/api/tasks",
          { method: "POST", body: JSON.stringify({ title: "Override 5 allows B", to_machine_id: "mac-b" }) },
          ADMIN_SECRET
        )
      ).status
    ).toBe(201);

    // 设置未来停派时间窗 pause_until -> 409，清空后恢复
    const futurePause = new Date(Date.now() + 600_000).toISOString();
    await req(
      "/api/machines/mac-b/quota-policy",
      { method: "PATCH", body: JSON.stringify({ pause_until: futurePause }) },
      ADMIN_SECRET
    );
    const windowBlocked = await req(
      "/api/tasks",
      { method: "POST", body: JSON.stringify({ title: "Window blocked", to_machine_id: "mac-b" }) },
      ADMIN_SECRET
    );
    expect(windowBlocked.status).toBe(409);
    expect(((await windowBlocked.json()) as { reason: string }).reason).toBe("pause_window");

    await req(
      "/api/machines/mac-b/quota-policy",
      { method: "PATCH", body: JSON.stringify({ pause_until: null }) },
      ADMIN_SECRET
    );
    expect(
      (
        await req(
          "/api/tasks",
          { method: "POST", body: JSON.stringify({ title: "After window cleared", to_machine_id: "mac-b" }) },
          ADMIN_SECRET
        )
      ).status
    ).toBe(201);
  });

  it("blocks gated machines from polling and claiming pending tasks, while healthy machines still claim 'any' tasks", async () => {
    const keyLow = await registerMachine("mac-low", "Low Quota Node");
    const keyOk = await registerMachine("mac-ok", "Healthy Node");
    const resetAt = new Date(Date.now() + 3_600_000).toISOString();

    // 初始双方额度健康
    await req(
      "/api/machines/heartbeat",
      { method: "POST", body: JSON.stringify({ quota: { provider: "codex", remaining_pct: 60 } }) },
      keyLow
    );
    await req(
      "/api/machines/heartbeat",
      { method: "POST", body: JSON.stringify({ quota: { provider: "codex", remaining_pct: 75 } }) },
      keyOk
    );

    // 在健康时先排队一个定向任务和一个 any 抢单任务
    const preQueuedRes = await req(
      "/api/tasks",
      { method: "POST", body: JSON.stringify({ title: "Pre-queued for mac-low", to_machine_id: "mac-low" }) },
      ADMIN_SECRET
    );
    const { task: preQueuedTask } = (await preQueuedRes.json()) as { task: { id: string } };

    const anyRes = await req(
      "/api/tasks",
      { method: "POST", body: JSON.stringify({ title: "Open pool task", to_machine_id: "any" }) },
      ADMIN_SECRET
    );
    const { task: anyTask } = (await anyRes.json()) as { task: { id: string } };

    // mac-low 额度跌至 5%（低于默认 10%）
    await req(
      "/api/machines/heartbeat",
      {
        method: "POST",
        body: JSON.stringify({
          quota: { provider: "codex", remaining_pct: 5, reset_at: resetAt },
        }),
      },
      keyLow
    );

    // 1. GET /api/tasks?status=pending&mine=1 对受限机器返回空队列 + dispatch_gate.blocked=true
    const lowPollRes = await req("/api/tasks?status=pending&mine=1", {}, keyLow);
    expect(lowPollRes.status).toBe(200);
    const lowPoll = (await lowPollRes.json()) as {
      tasks: unknown[];
      dispatch_gate: { blocked: boolean; remaining_pct: number; reset_at: string };
    };
    expect(lowPoll.tasks).toEqual([]);
    expect(lowPoll.dispatch_gate.blocked).toBe(true);
    expect(lowPoll.dispatch_gate.remaining_pct).toBe(5);
    expect(lowPoll.dispatch_gate.reset_at).toBe(resetAt);

    // 2. 直接调用 POST /api/tasks/:id/claim 抢 any 任务和既有定向任务均被 409 拦截
    const claimAnyBlocked = await req(`/api/tasks/${anyTask.id}/claim`, { method: "POST" }, keyLow);
    expect(claimAnyBlocked.status).toBe(409);
    expect(((await claimAnyBlocked.json()) as { code: string }).code).toBe("QUOTA_DISPATCH_BLOCKED");

    const claimTargetedBlocked = await req(
      `/api/tasks/${preQueuedTask.id}/claim`,
      { method: "POST" },
      keyLow
    );
    expect(claimTargetedBlocked.status).toBe(409);
    expect(((await claimTargetedBlocked.json()) as { code: string }).code).toBe(
      "QUOTA_DISPATCH_BLOCKED"
    );

    // 3. 健康机器 mac-ok 仍可正常拉取并抢单 any 任务
    const okPoll = (await (await req("/api/tasks?status=pending&mine=1", {}, keyOk)).json()) as {
      tasks: { id: string }[];
      dispatch_gate: { blocked: boolean };
    };
    expect(okPoll.dispatch_gate.blocked).toBe(false);
    expect(okPoll.tasks.map((t) => t.id)).toEqual([anyTask.id]);
    expect((await req(`/api/tasks/${anyTask.id}/claim`, { method: "POST" }, keyOk)).status).toBe(200);

    // 4. mac-low 额度重置恢复至 95% 后，可正常认领之前排队的定向任务
    await req(
      "/api/machines/heartbeat",
      { method: "POST", body: JSON.stringify({ quota: { provider: "codex", remaining_pct: 95 } }) },
      keyLow
    );
    const recoveredPoll = (await (
      await req("/api/tasks?status=pending&mine=1", {}, keyLow)
    ).json()) as { tasks: { id: string }[]; dispatch_gate: { blocked: boolean } };
    expect(recoveredPoll.dispatch_gate.blocked).toBe(false);
    expect(recoveredPoll.tasks.map((t) => t.id)).toEqual([preQueuedTask.id]);
    expect(
      (await req(`/api/tasks/${preQueuedTask.id}/claim`, { method: "POST" }, keyLow)).status
    ).toBe(200);
  });

  it("evaluates active worker provider when multiple quotas are reported and honors payload provider hints", async () => {
    const keyDual = await registerMachine("mac-dual", "Dual Engine Node");

    await req(
      "/api/machines/heartbeat",
      {
        method: "POST",
        body: JSON.stringify({
          metadata: { worker: { exec: "claude" } },
          quotas: [
            { provider: "codex", remaining_pct: 4, window_label: "weekly" },
            { provider: "claude", remaining_pct: 70, window_label: "5h" },
          ],
        }),
      },
      keyDual
    );

    // 活跃执行器为 claude (70%)，默认派发允许
    const claudeTask = await req(
      "/api/tasks",
      { method: "POST", body: JSON.stringify({ title: "Default/Claude task", to_machine_id: "mac-dual" }) },
      ADMIN_SECRET
    );
    expect(claudeTask.status).toBe(201);

    // payload 显式指定 provider=codex 时仍按 codex (4%) 拦截 409
    const codexTask = await req(
      "/api/tasks",
      {
        method: "POST",
        body: JSON.stringify({
          title: "Explicit Codex task",
          to_machine_id: "mac-dual",
          payload: JSON.stringify({ provider: "codex", instruction: "hello" }),
        }),
      },
      ADMIN_SECRET
    );
    expect(codexTask.status).toBe(409);
    expect(((await codexTask.json()) as { provider: string }).provider).toBe("codex");
  });
});
