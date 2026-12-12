# 第一期开发计划书：邮件 AI 助手（MailAssistant）

> **已定决策**：使用 Chrome for Testing（CfT）作为内置浏览器、客户台账由 Rust 直写 SQLite、一个订单一行、远程调试端口默认关闭、阿里企业邮箱入口为 `https://qiye.aliyun.com/alimail/auth/login`、`summary` 默认按 `[YYYY-MM-DD] 新摘要` 追加、API Key 保存在应用数据目录下的 `mail_assistant.json`（仅 Rust 读写）、一期仅在 macOS 上测试、客户邮件内容可发送至第三方模型。

---

## 一、目标与范围

### 一期范围
- **桌面端 `MailAssistant` 页面**（React + Ant Design + UnoCSS）：与现有 `Home` 商品同步模块解耦，管理账号与浏览器、AI 模型配置、提示词版本及客户台账。
- **Rust 端本地服务与浏览器启动器**：提供 `127.0.0.1` 本地 HTTP Bridge、`sqlx` 直写 SQLite、OpenAI 兼容模型代理、CfT 资源解压与启动器。
- **Chrome 扩展（MV3 `sidePanel`）**：适配阿里企业邮箱网页版（`https://qiye.aliyun.com/alimail/*`，含 `iframe` 正文与编辑器），提供“AI 上下文辅助回复”“AI 一键摘录与强校验入库”“根据当前邮件优化提示词”三大功能。

### 一期不做
- Playwright 自动化（二期，一期仅在账号配置与 Bridge 接口预留边界）。
- 自动修改邮箱回复框收件人控件（一期只做红色告警并展示真实客户邮箱及复制按钮）。
- 其他邮箱平台适配（一期仅通过 `MailSiteAdapter` 接口预留扩展点）。

---

## 二、总体架构

```text
桌面端 React（MailAssistant） ── Tauri 命令 / 事件 ──┐
                                                   ▼
                          Rust：mail 模块
                          ├─ config：独立配置文件 mail_assistant.json（仅 Rust 读写）
                          ├─ db：sqlx 直写 customer_mail_records
                          ├─ ai：转发至 OpenAI 兼容接口（API Key 不出 Rust）
                          ├─ chrome：解压并启动内置 CfT
                          └─ bridge：本地 HTTP 服务（127.0.0.1:<port>，校验 Origin + token）
                                                   ▲
Chrome 扩展：Service Worker / Side Panel ── fetch ─┘
      └─ Content Script：阿里邮箱 DOM 适配 + 绑定页接管
```

### 核心原则
- **单一写入方**：邮件配置与客户台账仅由 Rust 写入。桌面端通过 Tauri 命令读写，扩展通过 Bridge 读写；变更后由 Rust 发送 `mail://config-changed` / `mail://records-changed` 事件通知桌面端刷新。
- **凭证与账号隔离**：API Key 仅留在 Rust 端；扩展请求所属账号由 Bridge 根据 `Authorization: Bearer <token>` 判定，不信任请求参数中的 `account_id`。

---

## 三、数据设计

### 3.1 SQLite 表 `customer_mail_records`（Rust 负责建表）

复用 `app_config_dir()` 下的 `shopify_data.db`：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | INTEGER PK | 自增主键 |
| `account_id` | TEXT NOT NULL | 所属邮箱账号 |
| `customer_email` | TEXT NOT NULL | 去掉首尾空格并转小写后存储 |
| `customer_name` | TEXT | 来自联系表单的 Name |
| `order_no` | TEXT NULL | 一个订单一行；为 NULL 表示“尚未关联订单” |
| `phone` | TEXT | 联系电话 |
| `address` | TEXT | 收货地址 |
| `summary` | TEXT NOT NULL | 客户摘要 |
| `source_subject` | TEXT | 来源邮件主题 |
| `created_at` | INTEGER NOT NULL | Unix 毫秒时间戳 |
| `updated_at` | INTEGER NOT NULL | Unix 毫秒时间戳 |

- **索引**：
  - 部分唯一索引：`UNIQUE(account_id, customer_email, order_no) WHERE order_no IS NOT NULL`
  - 普通索引：`(account_id, customer_email)`、`order_no`、`phone`
- **并发与重置隔离**：
  - Rust `sqlx` 连接池开启 WAL 模式并设置 `busy_timeout = 5000`。
  - 不将 `customer_mail_records` 加入前端 `reset_database()` 的 `table` 注册表，防止重置商品表时误删客户台账。

### 3.2 合并入库（Upsert）规则（Rust 实现，配单元测试）

请求参数：`target_id?`、5 个核心字段、`customer_name?`、`overwrite_fields?`。

1. **指定 `target_id`**：直接合并到该记录。
2. **带 `order_no`**：
   - 若存在同 `(account_id, customer_email, order_no)` 记录：合并到该记录。
   - 否则若存在同 `(account_id, customer_email)` 且 `order_no IS NULL` 的记录：将 `order_no` 写入最近一条未关联订单记录并合并。
   - 否则：新增一行。
3. **不带 `order_no`**：
   - 若存在同 `(account_id, customer_email)` 且 `order_no IS NULL` 的记录：合并到该记录。
   - 否则：新增一行（不自动挂到已有订单行）。
4. **字段合并细则**：
   - 空字段直接补全；已有值与新值不同时默认不覆盖，返回冲突列表，用户勾选后通过 `overwrite_fields` 显式覆盖。
   - `summary` 默认按 `[YYYY-MM-DD] 新摘要` 追加（表单支持手动修改）。
   - 保留原 `created_at`，刷新 `updated_at`。

### 3.3 校验规则

前端共享 `shared/mail/validation.ts`（桌面端与扩展共用），Rust 端执行同口径二次校验：
- `customer_email`：必填，合法邮箱格式。
- `summary`：必填，去掉首尾空格后非空。
- `order_no`：可空；填写时去掉首尾空格后长度 `>= 5`。
- `phone`：可空；填写时满足 `^\+?[\d\s\-().]{7,20}$` 且至少包含 7 个数字。
- `address`：可空。

### 3.4 配置文件 `mail_assistant.json`

通过 `tauri-plugin-store` 管理，仅 Rust 读写，与 `web_cache_data` 隔离：

```ts
interface MailAssistantConfig {
  ai: {
    base_url: string;
    api_key: string;
    model: string;
    timeout_ms: number;
    temperature: number;
    json_mode: boolean;
  };
  bridge: { port: number }; // 默认 17800
  cft_path: string;         // 高级设置，默认留空
  system_senders: string[]; // 默认 ['mailer@shopify.com']
  selectors: Record<string, string>; // 阿里邮箱 DOM 选择器覆盖项
  accounts: MailAccount[];
  prompt_history: PromptHistoryItem[]; // 每账号每类最多保留 50 条
}
```

返回给前端与扩展时，API Key 仅返回掩码；业务提示词存放在账号配置中，JSON 输出格式约束固定在 Rust 代码内。

---

## 四、Rust 端设计

### 4.1 模块结构
新建 `src-tauri/src/modules/mail/`：`mod.rs`、`config.rs`、`db.rs`、`ai.rs`、`bridge.rs`、`chrome.rs`、`types.rs`，挂载至 `modules/mod.rs` 并在 `lib.rs` 注册命令。

### 4.2 依赖调整（`src-tauri/Cargo.toml`）
- `axum`（仅启用 `http1`、`json`、`query`、`tokio`，复用现有 `hyper`）。
- `sqlx = "0.8"`（启用 `sqlite`、`runtime-tokio`，与 `tauri-plugin-sql` 同版本）。
- `tokio` 增加 `net`、`sync`、`time`、`macros`；`reqwest` 增加 `json`。

### 4.3 Bridge 与 Tauri 命令
- **启动**：在 `lib.rs` 的 `setup()` 中启动数据库连接池与 Bridge；端口被占用时不 panic，记录错误状态并通过 `mail_bridge_status` / `mail_bridge_restart` 暴露给桌面端。
- **安全校验**：校验 `Origin == chrome-extension://<固定ID>`；除 `/api/health` 与 `/bind` 外均校验 `Authorization: Bearer <token>`。
- **Bridge 端点**：
  - `GET /api/health`、`GET /bind?code=`、`POST /api/bind`（一次性 code 60 秒有效）
  - `GET /api/context`（账号信息、提示词、选择器、系统代发地址，不含 API Key）
  - `GET /api/records?email=`、`POST /api/records/upsert`
  - `POST /api/ai/reply`（服务端自动查询客户历史台账，输出 `{reply_text, reply_lang, summary_zh}`）
  - `POST /api/ai/extract`、`POST /api/ai/optimize-prompt`、`POST /api/prompts/save`
- **AI 代理**：调用 `POST {base_url}/chat/completions`，截取首个 JSON 块容错解析，失败重试 1 次；邮件上下文截断约 12k 字符（优先保留最新邮件）；日志仅记录状态码、耗时与模型名，不记录正文与 Key。

### 4.4 CfT 集成与启动器
- **打包与首次解压**：
  - 新增 `cft.version` 与 `scripts/fetch-cft.mjs`，构建时从 Google 官方 `last-known-good-versions-with-downloads.json` 下载当前架构（arm64/x64）zip 至 `src-tauri/resources/cft/`（加入 `.gitignore`）。
  - `tauri.conf.json` 配置 `bundle.resources` 带上 `resources/cft/*.zip`。
  - 首次启动浏览器时，Rust 调用系统 `ditto -x -k` 解压至 `<app_data>/chrome-for-testing/<version>/`（保留符号链接且无 quarantine 隔离属性），并通过 `mail://cft-progress` 事件向桌面端推送进度。
- **路径优先级**：1. 账号级 `chrome_path` → 2. 全局 `cft_path`（高级设置）→ 3. 应用内置解压的 CfT。识别出官方品牌 Chrome 时拒绝启动并提示。
- **启动参数**：`--user-data-dir=<profile_dir>`、`--load-extension=<扩展目录>`、`--no-first-run`、`--no-default-browser-check`、起始页 `http://127.0.0.1:<port>/bind?code=<一次性code>`；仅当账号开启 `remote_debugging.enabled` 时追加 `--remote-debugging-port=<port>`。
- **防重复启动**：启动前检查 `profile_dir/SingletonLock` 对应进程是否存活。

---

## 五、Chrome 扩展（`chrome-extension/`）

- **构建**：`vite.config.ts` 构建侧边栏与 Service Worker（ES module）；`vite.content.config.ts` 将 Content Script 单独打包为 IIFE。
- **Manifest V3**：使用 `key` 固定扩展 ID；`permissions` 包含 `sidePanel`、`storage`、`clipboardWrite`；`host_permissions` 包含 `https://qiye.aliyun.com/*` 与 `http://127.0.0.1/*`；`content_scripts` 开启 `all_frames`、`match_about_blank`、`match_origin_as_fallback`。
- **绑定流程**：打开 `/bind?code=` 后，Content Script 将 code 交给 Service Worker，换取 `{account_id, token, port}` 存入 `chrome.storage.local` 并跳转 `mail_url`。所有 Bridge 请求统一由 Service Worker 发出。
- **阿里邮箱适配器**：实现 `MailSiteAdapter` 接口，支持默认选择器与服务端下发选择器覆盖；识别 `system_senders` 或账号 `keywords` 命中的联系表单邮件并优先正则提取；填入回复时使用 `execCommand('insertHTML')` + `input` 事件并回读校验，失败时写入剪贴板兜底；收件人命中系统代发地址时红色告警。
- **侧边栏（`sidePanel`）**：顶部展示绑定账号、Bridge 状态、当前客户邮箱与可折叠历史订单列表，并提供“手动粘贴邮件原文”兜底框；下方包含“辅助回复”“摘录入库”“优化提示词”三个页签。

---

## 六、桌面端改造（`src/`）

- **全局初始化**：新建 `src/bootstrap.ts` 执行 `store_init()` 与 `init_database()`，在 `main.tsx` 中等待完成后再渲染路由；`Home/index.tsx` 等待 bootstrap 后再执行 Shopify 配置与 API 初始化。
- **导航**：在 `LayoutRoot.tsx` 启用顶部导航切换 `/Home` 与 `/MailAssistant`，保留 `KeepAliveRoot` 缓存。
- **`MailAssistant` 页面**（`src/pages/MailAssistant/`）：
  1. **账号与浏览器**：增删改账号、选择 `profile_dir` 与 `chrome_path`、配置关键词与调试开关、查看/重启 Bridge、一键启动 CfT。
  2. **AI 配置**：配置 `base_url`、`api_key`（掩码）、`model`、超时、温度、JSON 模式，支持测试连通性。
  3. **提示词中心**：分账号编辑回复/摘录提示词，查看历史版本与差异并一键回退。
  4. **客户台账**：按邮箱/订单号/手机号检索、行内编辑、二次确认删除、导出带 UTF-8 BOM 的 CSV。

---

## 七、工程配置调整

- `tsconfig.json`：`exclude` 加入 `chrome-extension`。
- `eslint.config.js`：`ignores` 加入 `chrome-extension/dist`。
- `package.json`：新增 `cft:fetch`、`ext:build`、`ext:watch`，更新 `ts:check` 为 `tsc -b && tsc -p chrome-extension`，新增开发依赖 `@types/chrome`。
- `tauri.conf.json`：`beforeBuildCommand` 更新为 `pnpm cft:fetch && pnpm ext:build && pnpm build`，配置 `bundle.resources`。
- `AGENTS.md` & `.github/skills/`：新增 `.github/skills/mail-assistant/SKILL.md`，并在 `AGENTS.md` 中记录“台账合并逻辑由 Rust 实现”的边界例外。

---

## 八、实施里程碑与验收标准

| 阶段 | 核心任务 | 验收标准 |
|---|---|---|
| **M0 技术验证** | CfT 解压与 `--load-extension` 验证（含 `dev` 与 `build` 模式 `resource_dir()`）；`sqlx` 与 `plugin-sql` WAL 并发验证；阿里邮箱 DOM 样本采集与 `execCommand` 写入验证 | 全部验证通过后再进入正式开发 |
| **M1 数据底座** | `mail_assistant.json`、`customer_mail_records` 建表、Upsert 合并与校验、全局 bootstrap 抽离 | `cargo test` 覆盖 Upsert 全分支；`Home` 功能正常 |
| **M2 Rust 服务** | Bridge、AI 代理、CfT 解压与启动器、Tauri 命令注册 | `curl` 验证 Origin 403 / 无 token 401 / 正常 200；端口占用可报告 |
| **M3 桌面端页面** | `LayoutRoot` 导航、`MailAssistant` 4 个子模块、事件刷新与 CSV 导出 | 增删改查、回退、导出及事件同步均正常 |
| **M4 Chrome 扩展** | 绑定流程、阿里邮箱适配器、3 个侧边栏页签 | 真实邮件可提取上下文、填入回复、摘录入库 |
| **M5 端到端联调** | `pnpm ts:check`、`pnpm lint`、`cargo check`、`cargo test` | 完整走通：启动 CfT → 联系表单邮件告警与回复 → 首次入库 → 补全合并 → 多订单新增行 → 优化提示词与回退 |

---

## 九、一期实施记录

### 已完成

- **M0 技术验证**：`cft.version` 与 `scripts/fetch-cft.mjs` 完成 mac-arm64 官方 CfT zip 下载；`tauri build --debug` 的 `bundle.resources` 将 zip 与扩展产物打包进 `.app/Contents/Resources/resources/`；`sqlx 0.8` 与 `tauri-plugin-sql` 共用 `shopify_data.db`，实测 `journal_mode=wal` 且双方表/索引可共存。
- **M1 数据底座**：`mail_assistant.json` 由 `tauri-plugin-store` 管理、`customer_mail_records` 由 Rust `sqlx` 建表；Upsert 全分支与校验、摘要追加、冲突/覆盖、订单唯一索引均有单元测试；`src/bootstrap.ts` 统一初始化，Home 改为等待 bootstrap。
- **M2 Rust 服务**：`127.0.0.1` Bridge 与固定扩展 Origin/token 校验、绑定码、AI 代理、CfT 解压与启动器、全部 Tauri 命令注册完成。实测 `/api/health` 200、错误 Origin 403、无 token 401、`/bind` 200、端口占用时应用不 panic 且状态可报告；另有集成测试覆盖安全规则。
- **M3 桌面端**：顶部导航切换 `/Home` 与 `/MailAssistant`；四个子模块覆盖账号/浏览器、AI 配置、提示词中心、客户台账，支持 Rust 事件刷新与带 UTF-8 BOM 的 CSV 导出。
- **M4 Chrome 扩展**：MV3 `sidePanel`、Service Worker 统一 Bridge 请求、绑定流程、阿里邮箱适配器与三个页签完成；`pnpm ext:build` 生成 `background.js`、`sidepanel.js`、IIFE `content.js`、manifest 和页面。
- **M5 工程校验**：`pnpm ts:check`、`pnpm lint`（仅存量告警）、`pnpm ext:build`、`pnpm build`、`cargo check`、`cargo test`（9 项通过）、`pnpm exec tauri build --debug` 全部通过。

### 待真实环境人工联调

- 阿里企业邮箱真实 DOM 样本与 `execCommand('insertHTML')` 写入回读、收件人控件告警。
- 配置真实 API Key 后的 AI 回复/摘录/提示词优化端到端链路。
- 启动打包版 CfT → 绑定扩展 → 首次入库 → 补全合并 → 多订单新增行 → 提示词回退的完整业务流程。
- 扩展固定 ID 依赖本地 `.mail-extension-key`（已加入 `.gitignore`）；换机重新生成 key 后需同步 `shared/mail/constants.ts` 与 Rust `EXTENSION_ORIGIN`。
