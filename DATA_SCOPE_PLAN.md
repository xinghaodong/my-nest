# 全系统 RBAC 数据权限（DataScope）与运行态所有权隔离方案（方案 2 + 模块协同扩展）

> **文档状态**：方案已确认（倾向方案 2），待后续排期开发。  
> **适用范围**：`my-nest` 后端全业务模块（含 `lowcode-crud` 低代码台账、工作流协同及后续自研/导出业务模块）+ `vue-vite` 前端权限联动。

---

## 1. 背景与现状问题诊断

当前系统已完成**菜单级访问控制**与**低代码模块设计态守卫**（[lowcode-crud.service.ts](file:///d:/xuexi/nodes/nest/my-nest/src/lowcode-crud/lowcode-crud.service.ts) 中的 `assertModulePermission`、`assertRecordMutable`），但**业务运行态行级数据权限尚未隔离**，典型表现（以「设备巡检管理台账」为例）：

1. **读越权 / 数据串户**
   - `listRecords` 与 `getRecordDetail` 未注入当前登录用户的组织/角色范围，只要拥有同一菜单权限，不同员工可互相查看全部数据。
2. **写越权与审批发起人错位（高风险）**
   - `updateRecord`、`deleteRecord`、`batchDeleteRecords` 仅校验了审批锁定状态（`assertRecordMutable`），未校验当前用户是否为记录创建人或超管。
   - `startRecordApproval` 接收 `currentUser` 传给工作流引擎作为 `applicantId`，但未校验 `record.createdBy` 是否为当前操作人，导致员工 B 可直接对员工 A 创建的草稿发起审批，流程发起人归属失真。

---

## 2. 架构选型：为什么选「方案 2（RBAC 角色 DataScope 底座）」

仓库现有基础设施已经具备天然条件：
- 用户实体 [internaluser.entity.ts](file:///d:/xuexi/nodes/nest/my-nest/src/internalusers/entities/internaluser.entity.ts) 已关联 `roles` 与 `organid`（所属 `OrgManagement`）；
- 组织实体 [org-management.entity.ts](file:///d:/xuexi/nodes/nest/my-nest/src/systemSetting/org-management/entities/org-management.entity.ts) 已有完整的 `parentId` 树形结构与 `orgType`（`company` / `dept`）；
- 通用分页基类 [base.service.ts](file:///d:/xuexi/nodes/nest/my-nest/src/common/services/base.service.ts) 的 `findPage` 已预留 `customBuilderHook`，天然可接入统一权限过滤；
- 缓存基础设施 [redis.service.ts](file:///d:/xuexi/nodes/nest/my-nest/src/common/redis/redis.service.ts) 可缓存用户有效数据范围与部门子树，避免每次请求递归查库。

**选择方案 2 的核心收益**：
1. 解决**同一菜单下不同职级看不同数据**（普通巡检员仅看本人 / 车间主任看本部门及子部门 / 安全总监看全公司）。
2. 一次建设、**全系统复用**：未来任何常规模块、低代码新台账、或低代码导出独立源码模块，只需接入同一套 `DataScopeService` 与公共审计归属字段即可开箱即用。

---

## 3. 核心设计规范

### 3.1 读权限（DataScope 角色范围）与写/审批权彻底解耦

| 维度 | 管控依据 | 默认铁律 |
| :--- | :--- | :--- |
| **列表/详情读取（Read）** | `Role.dataScope`（多角色取**并集**，谁范围大以谁为准）+ 模块协同例外开关 | 未配置任何放开范围时，普通用户默认仅看本人（`'4'`），超级管理员穿透看全部（`'1'`） |
| **编辑/删除/发起审批（Write & Workflow）** | 记录所有权（`createdById === user.userId`，兼容历史 `createdBy === user.username`）+ 超级管理员 | **默认仅记录创建人本人或超级管理员可操作**。上级或同部门成员即使因 `dataScope` 能“看”到该记录，也不能代修改、删除或顶替发起审批 |

### 3.2 `Role.dataScope` 枚举定义（含未来扩展位）

在 [role.entity.ts](file:///d:/xuexi/nodes/nest/my-nest/src/role/entities/role.entity.ts) 新增字段：
- `dataScope`（`varchar(16)`，默认 `'4'`）：
  - `'1'`：全部数据权限
  - `'2'`：本部门及以下数据权限（按 `OrgManagement.parentId` 向下递归所有子节点 `organid`）
  - `'3'`：仅本部门数据权限（`deptId === user.organid`）
  - `'4'`：仅本人数据权限（`createdById === user.userId`）—— **安全默认**
  - `'5'`（预留扩展位）：自定义指定部门数据权限（可配合 `role_dept` 中间表或 `customDeptIds` JSON 列按需启用）

### 3.3 模块级协同例外开关（兼顾公共共享台账）

在 [crud-page.entity.ts](file:///d:/xuexi/nodes/nest/my-nest/src/lowcode-crud/entities/crud-page.entity.ts)（后续也可推广至常规模块配置）增加 `visibilityMode`（或存入 `tableConfig.visibilityMode`，默认 `'rbac'`）：
- `'rbac'`（默认）：严格受当前用户的角色 `dataScope` 约束（适用于请假、报销、巡检单、业务单据等）。
- `'public_readonly'`：所有拥有该菜单访问权限的员工均可**只读查看**全表数据（适用于公共设备档案、值班表、隐患知识库），但写/删/发起审批仍受「仅创建人本人或超管」限制。

---

## 4. 分端详细改造清单

### 阶段一：数据库实体与认证上下文准备
1. **角色实体**：[role.entity.ts](file:///d:/xuexi/nodes/nest/my-nest/src/role/entities/role.entity.ts) 新增 `dataScope` 字段，同步更新 `CreateRoleDto` / `UpdateRoleDto` 与 [role.service.ts](file:///d:/xuexi/nodes/nest/my-nest/src/role/role.service.ts)。
2. **业务记录归属字段标准化**：
   - 在 [crud-record.entity.ts](file:///d:/xuexi/nodes/nest/my-nest/src/lowcode-crud/entities/crud-record.entity.ts) 补充：
     - `createdById`（`bigint`, `nullable: true`, 建索引）
     - `deptId`（`bigint`, `nullable: true`, 建索引，写入记录时快照创建人当前的 `InternalUser.organid`）
   - 后续新建常规业务实体建议统一约定 `createdById` / `deptId`（或抽象为通用审计归属基类/Mixin），并建立对应索引。
3. **运行态接口注入请求上下文**：
   - 确认 [jwt.strategy.ts](file:///d:/xuexi/nodes/nest/my-nest/src/auth/jwt.strategy.ts) 输出 `{ userId, username }` 透传至控制器 `@Req() req`；所有 `records/*` 读写与 `startApproval` 接口均显式传入 `req.user`。

### 阶段二：沉淀全系统公共 `DataScopeService`（`src/common/`）
1. **解析用户有效数据上下文**（结合 [redis.service.ts](file:///d:/xuexi/nodes/nest/my-nest/src/common/redis/redis.service.ts) 做短缓存，并在用户改部门、改角色权限、组织树变更时淘汰缓存）：
   - 查询用户 `organid`、`roles`（过滤启用角色 `states === 1`）；
   - 判断是否超管（`roles.some(r => r.name === '超级管理员')` 或 `dataScope === '1'`）；
   - 聚合多角色 `dataScope` 并集：是否全局可见、可见的 `deptIds` 集合（含递归子部门）、是否包含本人（`userId`）。
2. **提供统一 `QueryBuilder` 过滤器**：
   - `applyDataScope(qb, scopeContext, { alias, ownerIdCol, ownerNameCol, deptIdCol, isPublicReadonly })`：
     - 超管或 `isPublicReadonly`：直接放行；
     - 存在 `deptIds` 范围且本人可见：生成 `(alias.dept_id IN (:...deptIds) OR alias.created_by_id = :userId)`；
     - 仅本人：生成 `(alias.created_by_id = :userId OR (alias.created_by_id IS NULL AND alias.created_by = :username))`（兼容老数据平滑过渡）；
     - 用户既无部门又仅配置部门范围时，安全降级为“仅本人”。
3. **与 `BaseService` 打通**：
   - 后续常规业务 Service 可直接在 [base.service.ts](file:///d:/xuexi/nodes/nest/my-nest/src/common/services/base.service.ts) 的 `customBuilderHook` 中调用 `applyDataScope`，实现一行代码接入全系统列表隔离。
4. **提供统一行级写/流程操作断言**：
   - `assertRecordOwnership(record, currentUser, actionLabel)`：校验创建人身份（`createdById` 优先，历史数据兜底比对 `createdBy === username`）或超级管理员，不通过抛 `ForbiddenException`。

### 阶段三：`lowcode-crud` 业务接入与历史数据兜底
1. **写入自动落库归属**：`createRecord` 自动查取当前用户 `organid`，写入 `createdBy`、`createdById`、`deptId`。
2. **查询按范围过滤**：`listRecords`、`getRecordDetail` 调用 `DataScopeService` 过滤，无权查看的单条详情返回 `403/404`。
3. **写与审批强校验**：`updateRecord`、`deleteRecord`、`batchDeleteRecords`、`startRecordApproval` 全部经过 `assertRecordOwnership`，杜绝跨人改删或顶替发起审批。
4. **前端同步返回每行能力标记或由当前用户信息判断**：在 [CrudRuntimePage.vue](file:///d:/xuexi/vue-vite/src/pages/lowcodeCrud/CrudRuntimePage.vue) 中，对非本人且非超管的记录隐藏/禁用「编辑」「删除」「发起审批」「重提审批」按钮（保留「查看」「审批进度」）。
5. **（可选加固）菜单级接口守卫**：为 `LowcodeCrudController` 评估接入基于用户所属角色菜单（`lowcode_${page.code}`）的权限校验，防止前端隐藏菜单后通过接口直接探测无权模块。

### 阶段四：前端「角色管理」系统设置改造
1. **角色表单扩展**：在 [roleManagement.vue](file:///d:/xuexi/vue-vite/src/pages/systemSetting/roleManagement.vue) 的新增/编辑弹窗中新增“数据权限范围”单选/下拉组件（全部数据 / 本部门及以下 / 仅本部门 / 仅本人），并在角色列表中增加“数据范围”Tag 列展示。
2. **低代码台账配置联动**：在低代码台账设计/高级设置中可选 `visibilityMode`（`遵循角色数据权限` vs `全员共享只读台账`），默认遵循角色数据权限。

---

## 5. 推进检查清单（Checklist）

- [ ] 1. `Role` 实体与 DTO 增加 `dataScope` 字段，老角色默认迁移为 `'4'`（超管为 `'1'`）
- [ ] 2. `roleManagement.vue` 接入“数据权限范围”配置与列表展示
- [ ] 3. `src/common` 实现 `DataScopeService`（用户权限聚合 + `OrgManagement` 部门树递归 + Redis 缓存与失效）
- [ ] 4. `CrudRecord` 增加 `createdById` / `deptId` 字段及复合索引
- [ ] 5. `LowcodeCrudService` 全量接入 `applyDataScope` 与 `assertRecordOwnership`（含 `startRecordApproval`、`batchDeleteRecords`）
- [ ] 6. `CrudRuntimePage.vue` 行内按钮按创建人/超管显隐联动，并补充完整单测与多账号交叉回归测试
