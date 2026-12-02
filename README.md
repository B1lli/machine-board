# Machine Board

部署在 **Cloudflare Pages + Pages Functions + D1（SQLite）** 上的个人多电脑常驻协作中枢。

## 核心能力

- **公网防扫描安全设计**
  - 未认证访问 `/api/*` 一律返回空 `404`，不暴露任何接口结构或机器列表。
  - 全站 `robots.txt` (`Disallow: /`) + `X-Robots-Tag: noindex, nofollow` + 安全响应头。
  - **每台电脑独立密钥**（`mb_<id>_<48位随机hex>`），D1 仅存 SHA-256 哈希，支持单机随时轮换与吊销。
  - Web UI 登录换取 `HttpOnly; SameSite=Strict` 会话 Cookie；机器脚本/Agent 使用 `Authorization: Bearer <key>`。
- **公共留言板**：全局备忘、置顶、按身份编辑/删除。
- **每机收件箱**：点对点或广播（`*`）消息、未读/已读/归档、`since_id` 增量拉取。
- **任务收发状态机**：`pending → claimed → running → done / failed / cancelled`，支持指定目标机器或 `any` 原子抢单（防并发双抢）。
- **双机/多机私聊话题**：开启命名话题窗口连续对话，严格按参与者隔离（非参与者访问直接返回 `404`）。
- **零依赖跨平台 CLI**（`cli/mb.mjs`）：只需 Node 18+ 或 Bun，拷到任意电脑配好 `MB_URL` / `MB_KEY` 即可使用。

## 本地运行与测试

```bash
bun install
bun test              # 运行全套 API / 安全隔离 / 原子抢单集成测试
bun run typecheck     # TypeScript 类型检查
bun run build         # 构建前端 dist/
```

本地带模拟 D1 启动完整 Pages 环境：

```bash
cp .dev.vars.example .dev.vars
# 编辑 .dev.vars 设置 ADMIN_SECRET
bun run db:migrate:local
bun run pages:dev
```

## 部署到 Cloudflare Pages (`*.pages.dev`)

1. **登录 Cloudflare**（推荐 OAuth，无需永久全权 Token）：
   ```bash
   bunx wrangler login
   ```
   （或设置最小权限 `CLOUDFLARE_API_TOKEN`，仅需 `Cloudflare Pages: Edit` + `D1: Edit`。）

2. **创建 D1 数据库并执行迁移**：
   ```bash
   bunx wrangler d1 create machine-board-db
   # 将输出的 database_id 填入 wrangler.toml
   bun run db:migrate:remote
   ```

3. **创建随机后缀 Pages 项目并部署**（建议带随机后缀防猜测）：
   ```bash
   bun run build
   bunx wrangler pages project create hub-你的随机后缀 --production-branch main
   bunx wrangler pages deploy dist --project-name hub-你的随机后缀
   ```

4. **在 Cloudflare Dashboard 绑定 D1 与管理员密钥**：
   - 进入该 Pages 项目 → `Settings → Bindings`，添加 D1 绑定：Variable name = `DB`，选择 `machine-board-db`。
   - 进入 `Settings → Variables and Secrets`，添加 Secret：`ADMIN_SECRET`（建议 32 位以上随机字符串）。
   - 重新部署一次生效，即可在 `https://hub-你的随机后缀.pages.dev` 登录并给各台电脑签发独立密钥。

## 在其他电脑上使用 CLI

把 `cli/mb.mjs` 复制到任意电脑（无需 `npm install`）：

```bash
export MB_URL="https://hub-你的随机后缀.pages.dev"
export MB_KEY="mb_macbook_xxxxxx..."

node mb.mjs whoami
node mb.mjs heartbeat --caps macos,gpu
node mb.mjs board post "晚上跑完训练记得关机"
node mb.mjs inbox send linux-box "日志已传" --subject "sync"
node mb.mjs task create linux-box "拉取最新代码并构建" --payload "git pull && bun run build"
node mb.mjs dm open macbook,linux-box "排查编译失败" --msg "你那边 Node 版本是多少？"
```
