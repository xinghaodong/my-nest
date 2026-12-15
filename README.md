<div align="center">

# Enterprise AI Workflow & Low-Code Platform (Backend)

**基于 NestJS + TypeScript + TypeORM + Redis + LangGraph 构建的企业级 AI 智能审批流与零代码低代码服务端**

[![NestJS](https://img.shields.io/badge/NestJS-10.x-E0234E?logo=nestjs&logoColor=white)](https://nestjs.com/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![LangGraph](https://img.shields.io/badge/LangGraph-1.x-1C3C3C)](https://langchain-ai.github.io/langgraphjs/)
[![TypeORM](https://img.shields.io/badge/TypeORM-0.3.x-FE0902)](https://typeorm.io/)
[![MySQL](https://img.shields.io/badge/MySQL-8.x-4479A1?logo=mysql&logoColor=white)](https://www.mysql.com/)
[![Redis](https://img.shields.io/badge/Redis-ioredis-DC382D?logo=redis&logoColor=white)](https://redis.io/)

配套前端仓库：**[vue-vite (Vue 3 + Vite + Element Plus + LogicFlow)](https://github.com/xinghaodong/vue-vite)**

</div>

---

## 📖 项目简介 (Overview)

这是一个面向真实企业业务场景的全栈后端服务，聚焦于 **「AI 低代码生成（设计态 Copilot）」** 与 **「AI Agent 人机协同审批引擎（运行态 LangGraph）」** 的深度融合，并提供完整可落地的企业基础架构能力：

- **设计态 AI 一句话生成**：自然语言直接流式生成低代码 CRUD 业务台账元数据（IR）及 LogicFlow 审批流程图拓扑。
- **运行态 LangGraph 多智能体审批**：工作流运行至 `ai-agent` 节点时自动调度领域智能体（发票验真查重、预算管控、并行合议），并在触发合规红线时通过 LangGraph `interrupt()` 挂起等待人工特批（Human-in-the-Loop）恢复流转。
- **企业级安全与治理底座**：JWT 双 Token + Redis 白名单认证、行级 RBAC 数据权限隔离（`DataScope`）、全局 SSE 实时站内信通道、表驱动全局操作审计日志（`AuditLog`）。

---

## 🏗 核心架构与 AI 能力边界

系统按 **“统一大模型通信层 → 设计态 Copilot → 运行态 Agent 编排”** 清晰分层，避免过度设计：

```mermaid
flowchart TB
    Llm["统一模型网关 src/common/llm/use-agent-llm.ts<br/>DeepSeek / 智谱 GLM / Ollama · SSE 流式 · 自动降级与 JSON 修复"]

    subgraph DesignTime["设计态 AI Copilot (单轮结构化输出 + 确定性校验)"]
        CrudAi["AI 生成低代码 CRUD<br/>src/lowcode-crud/lowcode-crud.ai.ts"]
        FlowAi["AI 生成审批流程图<br/>src/logic-flow/logic-flow-ai.ts"]
    end

    subgraph Runtime["运行态引擎与智能体编排"]
        LogicEngine["LogicFlow 审批引擎<br/>动态选人 · 会签/或签 · 撤回/催办 · 驾驶舱"]
        LangGraph["AgentFlow (LangGraph StateGraph)<br/>工具核验 · 并行合议 · HITL interrupt/resume"]
    end

    Llm --> CrudAi
    Llm --> FlowAi
    Llm --> LangGraph
    LogicEngine -->|流转至 ai-agent 节点| LangGraph
```

---

## ✨ 已实现核心模块

### 1. AI 低代码 CRUD 与动态表单引擎 (`lowcode-crud` / `form-design`)
- **单一元数据 IR 驱动**：AI 流式生成 `fieldsIr`、`tableConfig`、`uiConfig`，自动校验并与表单设计器 (`FormDesign`) 双向同步。
- **运行态台账引擎**：支持动态字段 JSON 白名单检索、服务端字典/格式规则校验（`field-rules.registry.ts`）、一键发布至系统菜单及记录级审批流绑定。

### 2. 智能审批工作流与 LangGraph HITL (`logic-flow` / `agent-flow`)
- **流程模板与 AI Copilot**：支持 SSE 流式生成 `start-node` / `diamond` 条件分支 / `rect` 审批节点 / `ai-agent` / `end-node` 并执行 DAG 拓扑分层自动布局。
- **完备审批流转**：支持动态选人解析（指定人 / 角色 / 部门负责人 / 表单字段）、多人会签/或签、发起人**撤回**、**催办**（防刷冷却）、**我的待办 / 我已办的 / 我发起的**与首页驾驶舱聚合接口（`GET /logic-flow/workbenchSummary`）。
- **LangGraph 智能体协同**：内置财务发票验真查重、预算控制、并行合议审查等 `StateGraph`，支持通过 `interrupt()` 挂起并在人工特批（`POST /logic-flow/resume-ai`）后恢复下游流转。

### 3. 企业权限、数据范围与审计体系 (`auth` / `common/data-scope` / `audit-log`)
- **认证与授权**：JWT + RefreshToken 双令牌、Redis Token 白名单（支持主动退出失效）、菜单与按钮级 RBAC 权限控制。
- **行级数据权限（`DataScopeService`）**：支持角色数据范围（全部 / 本部门及以下 / 仅本部门 / 仅本人）自动注入 TypeORM `QueryBuilder`，结合部门树与 Redis 缓存实现业务台账隔离与越权拦截。
- **全局操作审计日志（`AuditLogModule`）**：基于 `@AuditLog(...)` 装饰器 + 全局 `AuditLogInterceptor`，覆盖认证登录/退出（含失败记录与密码脱敏）、系统设置（用户/角色/资源/组织/字典）、动态表单、低代码工厂与台账、流程设计与审批流转，表驱动自动关联目标业务名称。

### 4. 实时推送与扩展业务模块
- **SSE 实时站内信（`notification`）**：基于用户维度的长连接推流 + 25s 心跳保活，支持新待办、特批挂起、审批通过/驳回、流程撤回与催办实时送达。
- **多模型 AI 助手与扩展能力**：AI 对话/PDF RAG（ChromaDB + Ollama/OpenAI 兼容接口，`ai-com`）、实景三维重建与 Cesium 航线管理（`cesium` / `reconstruction`）、文件上传（`filelist`）等。

---

## 📁 目录结构

```text
src/
├── common/
│   ├── llm/                 # 统一大模型调用层 (DeepSeek / 智谱 / Ollama 多通道与流式解析)
│   ├── data-scope/          # 全局 RBAC 行级数据权限解析与 SQL 过滤注入
│   ├── dto/ & services/     # 通用分页 DTO 与 BaseService 检索引擎
│   ├── guards/              # 限流守卫 RateLimitGuard
│   └── redis/               # Redis 客户端封装
├── audit-log/               # 全局操作审计日志 (@AuditLog + 拦截器 + 管理员检索)
├── auth/                    # JWT 认证与 Redis 白名单退出机制
├── internalusers/           # 内部用户管理
├── role/                    # 角色与数据范围、菜单权限分配
├── menus/                   # 菜单与按钮资源管理
├── systemSetting/
│   ├── org-management/      # 组织架构树与部门负责人管理
│   └── dict/                # 全局数据字典类型与字典项管理
├── form-design/             # 动态表单模板管理
├── lowcode-crud/            # AI 一句话生成低代码 CRUD 模块与运行态台账引擎
├── logic-flow/              # LogicFlow 审批工作流引擎 & AI 流程图生成
├── agent-flow/              # LangGraph 多智能体编排 (StateGraph + HITL)
├── notification/            # SSE 实时站内信推送服务
└── ai-com/                  # 通用 AI 对话、RAG 文档问答与语音模块
```

---

## 🚀 快速开始

### 环境要求
- Node.js >= 18
- MySQL 8.x
- Redis（用于认证白名单、菜单与数据权限缓存）
- 可选模型服务：DeepSeek / 智谱 GLM API Key，或本地 [Ollama](https://ollama.com/)

### 1. 安装依赖

```bash
npm install
```

### 2. 配置环境变量

在项目根目录创建 `.env.development`（参考以下变量，切勿将真实密钥提交到代码仓库）：

```env
PORT=3001
HOST=0.0.0.0

# 数据库与 Redis
DB_HOST=127.0.0.1
DB_PORT=3306
DB_USERNAME=root
DB_PASSWORD=<your-db-password>
DB_DATABASE=<your-database-name>

# JWT 双令牌配置
JWT_SECRET=<your-jwt-secret>
JWT_EXPIRES_IN=1h
REFRESH_SECRET=<your-refresh-secret>
REFRESH_EXPIRES_IN=7d

# AI 模型路由配置 (zhipu | deepseek | ollama)
MODEL_PROVIDER=deepseek
DEEPSEEK_API_KEY=<your-deepseek-api-key>
DEEPSEEK_BASE_URL=https://api.deepseek.com
AI_DEEPSEEK_DEFAULT_MODEL=deepseek-chat

# 备选：智谱 GLM / 本地 Ollama
ZHIPU_API_KEY=<optional-zhipu-api-key>
OLLAMA_HOST=http://127.0.0.1:11434
AI_BD_DEFAULT_MODEL=gemma3:4b
```

### 3. 启动与验证

```bash
# 开发模式（热重载，默认端口 3001，全局路由前缀 /api）
npm run start:dev

# 构建与运行单元测试
npm run build
npm run test

# 生产模式启动
npm run start:prod
```

---

## 🚢 部署与 CI/CD

本仓库采用「GitHub Actions 构建镜像 → GHCR → 服务器拉取运行」的方式，服务器不参与编译，只负责拉取镜像并重建容器。

### 流水线

```text
git push nestmain
  └─ GitHub Actions（.github/workflows/node.js.yml）
       ├─ 使用根目录 Dockerfile 构建镜像
       ├─ 推送 ghcr.io/xinghaodong/my-nest:latest / :<sha>
       └─ SSH 执行服务器 /opt/app/deploy.sh
            └─ docker compose pull web api && docker compose up -d
```

前端仓库 [vue-vite](https://github.com/xinghaodong/vue-vite) 同理（push 到 `master`），两个仓库共用服务器上的 `/opt/app/deploy.sh`。

### 文件职责

| 文件 | 作用 |
|---|---|
| `.github/workflows/node.js.yml` | 唯一的 CI/CD 工作流（文件名是历史遗留，内容为 Docker 构建与部署） |
| `Dockerfile` | 后端生产镜像（多阶段构建） |
| `.dockerignore` | 排除 `.git`、`.env*`、`uploads`、`deploy`、`docs` 等，避免进入镜像 |
| `deploy/init-server.sh` | 服务器**一次性**初始化：Docker、deploy 用户、受限密钥、`.env`、首次启动 |
| `deploy/deploy.sh` | 每次发版执行：拉取 web/api 镜像并重建，MySQL/Redis 不动 |
| `deploy/docker-compose.yml` | 服务器生产编排（web / api / mysql / redis） |

> 根目录不再保留 `docker-compose.yml`：它只是 2025 年的旧阿里云模板，未被任何流程引用。

### 一次性初始化（服务器）

前置条件：Ubuntu、可 root 登录、准备好 GitHub Actions 用的部署公钥。

```bash
DEPLOY_PUBKEY='ssh-ed25519 AAAA... github-actions-deploy' \
PUBLIC_URL='https://app.myxhd.cc.cd/' \
bash deploy/init-server.sh
```

脚本会完成：

1. 配置 2G swap、安装 Docker；
2. 创建 `deploy` 用户，并用 forced command 把部署密钥限制为只能执行 `/opt/app/deploy.sh`；
3. 下载 `docker-compose.yml` / `deploy.sh` 到 `/opt/app`；
4. 生成 `/opt/app/.env`（随机数据库/JWT/Redis 密码，权限 600）；
5. 拉取镜像并启动；数据库为空时导入初始数据。

### 日常发布

push 到默认分支 `nestmain` 即自动发布，也可以在 GitHub Actions 页面手动触发 **Run workflow**（`workflow_dispatch`）。

```bash
git push origin nestmain
```

### 手动发布 / 回滚

```bash
cd /opt/app
docker compose pull web api
docker compose up -d
docker image prune -f
```

回滚：把 `deploy/docker-compose.yml` 中 `web` / `api` 的 `image` 改成某次构建的 `:<sha>` 标签（workflow 每次都会推送短 sha），再执行 `docker compose up -d`。

### GitHub Secrets

| Secret | 用途 |
|---|---|
| `SERVER_IP` | 服务器地址 |
| `SSH_PRIVATE_KEY` | 与 `DEPLOY_PUBKEY` 配对的私钥 |

### 注意事项

- GHCR 镜像若为私有，服务器需先 `docker login ghcr.io`（或在 GitHub Packages 中把包设为 Public）；
- `deploy.sh` 只拉取 `web` / `api`，不会升级 MySQL/Redis；数据库结构变更请单独备份并迁移；
- 不要提交 `.env` 或真实密钥；生产密钥只存在于 GitHub Secrets 与服务器 `/opt/app/.env`；
- 初始化脚本不会修改 443 规则（可与其他服务共存，如 Reality/Hysteria）；
- 仅改文档/脚本且不希望触发部署时，可在提交信息中加 `[skip ci]`。

---

## 🔗 相关链接

- 前端项目地址：[https://github.com/xinghaodong/vue-vite](https://github.com/xinghaodong/vue-vite)
- License：MIT / 仅供学习与架构交流参考
