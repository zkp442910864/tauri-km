---
name: mail-assistant
description: '邮件 AI 助手一期：桌面端 MailAssistant、Rust mail 模块、Bridge/AI 代理/CfT 启动器、Chrome MV3 扩展。Use when: 修改 mail_assistant.json、customer_mail_records、Bridge 端点、提示词中心、阿里企业邮箱适配器或 Chrome 扩展。'
---

# 邮件 AI 助手（一期）Skill

## 领域边界

- 配置单一写入方：`mail_assistant.json` 仅由 Rust 读写；桌面端通过 Tauri 命令、扩展通过 Bridge 访问。返回给前端/扩展的 `api_key` 必须掩码。
- 台账单一写入方：`customer_mail_records` 仅由 Rust `sqlx` 写入，与 `web_cache_data` 及前端 `reset_database()` 的表注册表隔离。合并（Upsert）逻辑由 Rust 实现并配单元测试。
- 账号隔离：Bridge 从 `Authorization: Bearer <token>` 推导 `account_id`，不信任请求体里的 `account_id`。
- 安全：Bridge 只监听 `127.0.0.1`，校验 `Origin == chrome-extension://<固定ID>`；`/api/health` 与 `/bind` 免 token。一次性绑定 code 60 秒有效。
- 凭证：API Key 不出 Rust；日志只记录状态码、耗时、模型名，不记录邮件正文与 Key。
- 网络：AI 代理由 Rust `reqwest` 请求 OpenAI 兼容 `chat/completions`；邮件上下文截断约 12k 字符，失败重试 1 次。
- 浏览器：CfT 解压到 `<app_data>/chrome-for-testing/<version>/`，使用 `ditto -x -k`；启动参数含独立 `profile_dir`、`--load-extension`、绑定起始页；默认不开远程调试端口。
- 扩展：MV3 `sidePanel`，所有 Bridge 请求由 Service Worker 发出；Content Script 仅适配 `https://qiye.aliyun.com/alimail/*`。

## 结构

```text
src/pages/MailAssistant/         桌面端页面与子模块
shared/mail/                    桌面端与扩展共用校验/类型
chrome-extension/               MV3 扩展（Vite 多入口构建）
src-tauri/src/modules/mail/     config/db/ai/bridge/chrome/types
```

## 变更注意事项

1. 新增或修改 Tauri 命令必须同步 `lib.rs` 注册与前端 `invoke` 封装。
2. 新增依赖需评估必要性；Rust 侧 `sqlx` 与 `tauri-plugin-sql` 使用同一 0.8 版本，连接池开启 WAL 与 `busy_timeout=5000`。
3. 校验口径必须前后端一致：`shared/mail/validation.ts` 与 `mail/types.rs` 的验证逻辑保持同规则。
4. 扩展 ID 由 manifest `key` 固定；`pnpm ext:build` 会用 `.mail-extension-key` 注入公钥并复制到资源目录，修改 key 后必须同步 Rust Bridge 的 `EXTENSION_ORIGIN`、共享 `EXTENSION_ID` 与绑定页跳转配置。
5. 禁止把 `customer_mail_records` 加入前端 `table` 注册表；重置商品表不得影响客户台账。
6. 禁止在组件内定义组件、禁止 `any`、禁止 `console.log` 调试（用 `LogOrErrorSet`）。
7. 提示词历史每账号每类最多 50 条；JSON 输出格式约束固定在 Rust 代码内，业务提示词存于账号配置。

## 验收命令

- `pnpm ts:check`、`pnpm lint`、`pnpm ext:build`
- `cargo check`、`cargo test`（覆盖 Upsert 全分支）
- M2：`curl` 验证 Origin 403 / 无 token 401 / 正常 200，端口占用可报告
