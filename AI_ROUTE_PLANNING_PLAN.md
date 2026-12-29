# AI 航线规划统一方案与实施指南（DJI Matrice 4TD）

- **日期**：2026-12-29（合并并修订自《AI航线规划整体方案-20261228》与《AI航线规划实施方案-20261228》）
- **项目范围**：`my-nest`（后端 NestJS）+ `vue-vite`（前端 CesiumJS）
- **目标机型**：**DJI Matrice 4TD（M4TD）**
- **部署环境**：**第一期跑本机 PostgreSQL 18（`C:\Program Files\PostgreSQL\18`，端口 `5432`）+ PostGIS 3.7 Bundle（保留双库，暂不动现有 MySQL）**；未来若去掉 MySQL 改为单跑 PostgreSQL + PostGIS，可迁回 DediRock 2GB 服务器
- **核心目标**：在聊天框输入一句话（如「从某起降点沿迎泽大街飞到太原站，绕开学校」），系统自动生成避开禁飞区与障碍物的确定性航点航线，在 Cesium 地图上可视化并支持拖动微调，校验通过后导出适用于 **DJI Matrice 4TD** 的 WPML/KMZ 航线文件。

---

## 一、总原则（不可突破的红线）

1. **AI 只翻译，不规划**：大模型只负责把自然语言解析为结构化参数（起点、终点、途经道路、必经点、避让对象、巡航高度等），再调用后端确定性规划函数；**严禁模型自行编造任何经纬度坐标或航线数字**。
2. **规划确定性**：同一输入、同一数据版本与参数配置，必须产出完全一致的航线，可复现、可审计、可解释绕行原因。
3. **先最小闭环**：第一期不做语音、不做 MVT 矢量瓦片、不做多人协作。
4. **校验强制拦截**：飞行相关功能，校验不合格**必须阻断导出**（服务端二次重跑校验），不能降级为仅警告。
5. **数据边界与防误飞**：真实数据与模拟数据严格通过字段和界面样式隔离；含模拟数据的校验报告与导出文件必须显著标注，防止误导入真机起飞。

---

## 二、数据边界、坐标系与垂直高度基准

### 2.1 数据边界
- **数据隔离**：本项目仅使用公开数据、本地高程数据与模拟数据，与外部业务环境物理隔离。
- **个人项目数据来源**：
  1. **公开路网/地名**：OpenStreetMap（OSM）太原路网与地名（迎泽大街、太原站等已确认存在；建筑轮廓有但高度字段不全）。
  2. **本地现成高程 DEM**：直接复用本地 `d:\xuexi\go\shanxi-dem` 下的 `shanxi_12.5m_4326.tif` / `shanxi_clipped_4326.tif`（12.5m 分辨率，EPSG:4326），无需等到后续阶段再接入。
  3. **模拟禁飞区/障碍物**：由脚本按太原主城区真实密度分布生成（禁止全图均匀撒点），全部写入 `source='simulated'` 与 `is_simulated=true`；障碍物地面高程 `ground_height` 从本地 DEM 采样获得，避免山坡区域算矮。
- 每条空间数据必须标注 `source` 和 `updated_at`；数据覆盖不全时，校验报告需明确声明覆盖范围。

### 2.2 水平坐标系（第一大坑）
- 后端存储、规划计算、接口传输、KMZ 导出**统一使用 WGS84（EPSG:4326）**。
- **OSM 原始数据本身就是 WGS84**，导入时无需做 GCJ-02 转换。
- 若后续接入高德/腾讯等国内源数据，或从国内地图拾取点位，必须先执行 **GCJ-02 → WGS84** 转换，否则整体偏移 300~500 米。
- **前端底图核查**：确认 `vue-vite` 当前 Cesium 叠加的底图影像来源；若底图是 GCJ-02 瓦片，直接叠 WGS84 航线会出现视觉偏移，不要误判为规划算法出错。

### 2.3 垂直高度基准（第二大坑，新增规范）
太原平均海拔约 800m，且 EGM96 大地水准面差距与 WGS84 椭球高存在数十米差异。混用高度基准会导致严重碰撞风险，必须在**入库、规划、前端展示、WPML 导出**四个环节统一约定：

| 基准类型 | 含义 | 用途 |
| :--- | :--- | :--- |
| `HAE`（WGS84 椭球高） | 相对 WGS84 椭球面 | Cesium 默认渲染坐标 |
| `ASL` / `MSL`（EGM96 正高海拔） | 相对平均海平面 | 飞手/遥控器显示、大疆部分模式常用基准 |
| `ALT` / `RELATIVE`（相对起飞点高度） | 相对起飞点地面高程 | 航线规划默认输入（如「120m 巡航」）与 DJI 常规航点模式 |

- **已核实事实提醒**：本地 `d:\xuexi\go\shanxi-dem\shanxi_12.5m_4326.tif`（ASF ALOS PALSAR RTC DEM）及由此切出的 `terrain_clipped` **内置即为 WGS84 椭球高（HAE）**，而非 EGM96 正高！太原区域 `N = egm96.meanSeaLevel ≈ -18.42 m`，若误将其当 ASL 再叠加 `+ N` 会导致所有要素整体沉入地形下约 18.4 米。
- 规范：
  - 基于本地 `shanxi_12.5m_4326.tif` 采样的 `ground_height`、`min_height`、`max_height`、`top_height` 实际为 **WGS84 HAE（米）**，直接传给 Cesium 即可 1:1 贴合 `terrain_clipped` 地形；
  - 向飞手展示 **ASL（正高）** 时使用 `ASL = HAE - N`（复用 `egm96-universal`）；
  - **导出 WPML 前核对**：`executeHeightMode` 需与上述基准严格对应（`relativeToStartPoint` 或 `WGS84`）。

---

## 三、整体架构与数据库选型决策

```text
前端 vue-vite（CesiumJS）
  - 聊天框抽屉：自然语言输入、AI 回复、候选地名选择、「查看航线 / 导出 KMZ」
  - 地图图层：禁飞区 / 障碍物 / 路网（GeoJSON，显隐开关、模拟数据角标）
  - 航线编辑：航点可拖动微调，改动后调 POST /api/route/validate 重校，不合格航段标红
  - 手动模式保留：点选起终点也可直接规划，AI 只是入口之一
        │  HTTP 请求/响应（第一期无需 WebSocket）
        ▼
后端 my-nest（NestJS）
  - AI 层：复用 useAgentLlm（智谱 glm-4-flash 主链路），输出受控结构化 JSON
  - 规划层：动态走廊粗筛 + 3D 膨胀网格 A* + 防穿障简化 + DEM 高度剖面 + 强制校验
  - 数据层：PostgreSQL + PostGIS（个人学习与空间计算主力库）
  - 导出层：复用 adm-zip 打包 DJI Matrice 4TD WPML/KMZ（导出前服务端重跑校验）
```

### 3.1 为什么选择 PostGIS（以及部署策略）
- **当前已拍板决策**：第一期**保留双库**——现有 MySQL 不动，新增 `name: 'geo'` 的 TypeORM PostgreSQL 数据源连接本机 **PostgreSQL 18 + PostGIS 3.7**（`localhost:5432`，独立库如 `ai_route` 并执行 `CREATE EXTENSION postgis;`）。
- **关于 DediRock 2GB 服务器的准确评估**：
  - **双库并行（MySQL + PostGIS）不可行**：`deploy/docker-compose.yml` 现有 `web 128m + api 768m + mysql 768m + redis 192m = 1856m`，再加 PostGIS 几乎必 OOM。
  - **未来单跑 PostgreSQL + PostGIS 可行**：去掉 MySQL 后，将原本分给 `mysql` 的 `768 MB` 预算交给 `postgis/postgis` 容器，并调小参数（`shared_buffers=128~256MB`、`work_mem=4MB`、`maintenance_work_mem=64MB`、`max_connections=30~50`），在 1 vCPU / 2GB 上可稳定运行（仅需控制高密度 A* 并发）。
- **能力对比**：MySQL 8.0 虽有基础空间索引，但在地理球面距离（`geography`）、`ST_Buffer` 膨胀、`ST_Simplify` 简化、多边形拓扑校验、空间聚合以及后续 MVT 矢量瓦片（`ST_AsMVTGeom` / `ST_AsMVT`）方面远不如 PostGIS，且本方案明确包含 PostGIS 学习目标，因此直接采用 **PostgreSQL + PostGIS**。

### 3.2 「去掉 MySQL 全量切到 PostgreSQL」的真实改造成本提醒
经检索 `my-nest/src`，全量把 TypeORM 从 `mysql` 切到 `postgres` **并非只改 `app.module.ts` 一行就能跑通**，已确认至少存在以下 MySQL 强耦合点需要手动改造：

| 文件位置 | 现有 MySQL 专属写法 | 迁往 PostgreSQL 需改为 |
| :--- | :--- | :--- |
| `package.json` | `mysql2` | 安装 `pg`（后续视情况移除 `mysql2`） |
| `src/app.module.ts:70` | `type: 'mysql'` | `type: 'postgres'` |
| `src/logic-flow/logic-flow.service.ts:105` | `INSERT IGNORE INTO role_menus_menu ... ?` | `INSERT INTO ... ON CONFLICT DO NOTHING` + `$1/$2` 占位符 + 列名加双引号（如 `"roleId"`） |
| `src/logic-flow/logic-flow.service.ts:686,704-711` | `JSON_CONTAINS(..., JSON_OBJECT(...))` | `jsonb` + `@>` 操作符或 `jsonb_array_elements` |
| `src/lowcode-crud/lowcode-crud.service.ts:797-899` | 大量 `JSON_CONTAINS`、`JSON_UNQUOTE(JSON_EXTRACT(...))`、`CAST(... AS DECIMAL)` | `jsonb` 的 `->` / `->>` / `@>` / `::numeric` |
| `src/menus/menus.service.ts:235` | `DELETE FROM role_menus_menu WHERE menuId = ?` | `"menuId" = $1` |
| `src/audit-log/audit-log.service.ts:152` | `INSERT IGNORE INTO role_menus_menu ... ?` | `ON CONFLICT DO NOTHING` + `$1` |
| `src/notification/entities/notification.entity.ts:35` | `@Column({ type: 'datetime' })` | `type: 'timestamp'` 或 `'timestamptz'`（PG 无 `datetime` 类型） |
| 各实体约 15 处 `type: 'json'` 与 `type: 'enum'` | MySQL `json` / 行内 `enum` | 建议 `jsonb`（支持索引与 `@>`）；`enum` 需留意 PG 独立类型名同步差异 |

**当前已确定执行策略 A（双库先行）**：
- **第一期（已拍板）**：在 TypeORM 配置多数据源（默认 MySQL 不动，新增 `name: 'geo'` 的 PostGIS 连接专管空间数据），专注把航线闭环跑通。
- **后续可选（策略 B：去 MySQL 单库化）**：等闭环稳定后，再单独开任务按上表改造 `logic-flow` / `lowcode-crud` / `menus` / `audit-log` / `notification` 等文件迁往 PostgreSQL 并下线 MySQL，届时 DediRock 也可切换为单库运行。

---

## 四、现有代码与资产复用清单

避免重复造轮子，开发前直接对接以下既有实现：

| 现有资产 | 路径 | 复用方式 / 注意事项 |
| :--- | :--- | :--- |
| 航线/航点模块 | `my-nest/src/cesium/`（`cesium.entity.ts`、`waypoint.entity.ts`） | 现有 `Waypoint` **缺少 `seq` 排序字段**、`height` 为默认整型（需改 `double precision` / `float`）；`Cesium` 主表建议补充 `height_mode`、`is_simulated`、`validation_status`、`data_version` |
| 大模型调用封装 | `my-nest/src/common/llm/use-agent-llm.ts` | 直接复用 `useAgentLlm`（已支持 `zhipu` / `ollama` / `deepseek` / `openai`、`cleanJsonOutput`、`parseModelJson`）。**安全提醒**：该文件第 422 行存在硬编码智谱 API Key 兜底值，后续应清理并纯走环境变量 |
| ZIP 打包 | `my-nest/package.json` → `adm-zip` | 直接用于生成 `.kmz` 压缩包（内含 `wpmz/template.kml` 与 `wpmz/waylines.wpml`） |
| GeoTIFF / 投影 / DEM 采样 | `my-nest/package.json` → `geotiff`、`proj4`；`src/reconstruction/terrain-tiles.helper.ts` → `sampleDemAtLonLat` | 复用像素高程读取逻辑，封装太原区域 `shanxi_12.5m_4326.tif` 采样工具 |
| 本地山西 DEM 数据 | `d:\xuexi\go\shanxi-dem\shanxi_12.5m_4326.tif`、`shanxi_clipped_4326.tif` | 模拟障碍物生成与第一期高度剖面采样直接读取 |
| 校验库 | `my-nest/package.json` → `class-validator`、`class-transformer` | 用于 DTO 与 AI 结构化意图 JSON 的白名单校验（禁止夹带经纬度字段） |
| 前端高程换算 | `vue-vite/src/composables/useCesiumViewer.js` → `egm96-universal` | 前端 ASL ↔ HAE 转换直接复用 |

### 4.1 前端参考实现（仅借鉴结构、样式与交互模式）
参考目录：`D:\codeFile\sihe\德商\BAX\一网统飞git\web\web_user\src\views\routeDesign\`

| 参考文件 | 可借鉴的核心设计 | 移植到 `vue-vite` 时注意 |
| :--- | :--- | :--- |
| `composable/useAirspaceRenderer.js` | 空域色板语义（禁飞 `#E8110D`、禁降 `#F77100`、可飞 `#129E00`）；贴地发光边框（`PolylineGlowMaterialProperty`）vs 立体拉伸（`height` + `extrudedHeight`）双模式；统一实体清理 | 改用 ES `import * as Cesium from 'cesium'`（勿用 `window.Cesium`）；用确定性实体 ID 或 `CustomDataSource` 替代 `Math.random()` 以便显隐控制；高度基准对齐本方案 **ASL**（原参考为 `RELATIVE_TO_GROUND`） |
| `composable/waypointRoute/useAirRouteManager.js` | `FlowArrowMaterial` 自定义流动箭头着色器（**屏幕像素尺寸锚定 + 滞回缓存**，防远近变形与抖动）；模块级单例 `CustomShader` 避免 N 航点重复编译 | 只取材质与航点渲染思路，不引入云台/小地图等重逻辑 |
| `composable/waypointRoute/useWaypointInteractions.js` | `DrillPick` 穿透拾取、`dragThreshold = 3px` 防误触、拖拽锁相机、水平面射线求交拖动、过程防抖计算、松手后异步重采地形高程；右键插点菜单 | 松手回调改为触发 `POST /api/route/validate`；第一期不搬键盘飞控与视锥体 |
| `composable/waypointRoute/useSmartRoute.js` | 「手动点选起终点引导线 → 调后端规划 → 转标准可编辑航点 + `endpointWarnings` 提示」的交互范式 | 接口改为本后端规划接口，数据结构对齐第六节输出 |
| `ASL_EGM96_改造与集成指南.md` | EGM96 `ASL = HAE - N` / `HAE = ASL + N` 换算与 `sampleTerrainAsl` 封装规范 | 直接结合 `vue-vite` 现有 `egm96-universal` 落地 |

---

## 五、数据层设计（PostgreSQL + PostGIS）

统一为 **5 张空间表**（解决原两份文档表名与字段不一致问题），所有 `geom` 字段建 **GiST 空间索引**，坐标系均为 **EPSG:4326**：

### 5.1 表结构

1. **`no_fly_zones`（禁飞区）**
   - `id`、`name`、`geom geometry(Polygon, 4326)`
   - `min_height double precision`、`max_height double precision`、`height_mode varchar(20)`（默认 `'ASL'`）
   - `level varchar(20)`（禁飞 / 限高 / 警示）
   - `source varchar(50)`、`is_simulated boolean default true`、`updated_at timestamptz`
2. **`obstacles`（障碍物，补回 `ground_height`）**
   - `id`、`name`、`type varchar(30)`（楼/塔/线/山体/其他）
   - `geom geometry(Geometry, 4326)`（支持 Point 或 Polygon）
   - `ground_height double precision`（ASL 正高，从 `shanxi_12.5m_4326.tif` 采样）
   - `height double precision`（自身高度，米）
   - `top_height double precision`（生成列或入库计算：`ground_height + height`）
   - `source varchar(50)`、`is_simulated boolean default true`、`updated_at timestamptz`
3. **`roads`（路网，OSM 导入）**
   - `id`、`name`、`name_zh`、`geom geometry(LineString, 4326)`、`road_class varchar(40)`（`highway` 标签清洗）
   - `source varchar(50)`、`updated_at timestamptz`
   - *说明*：导入时过滤无效/地下/人行道等级，保留主干道与次干道，注意处理多段断续路段的中文名称聚合。
4. **`places`（地点库，统一取代原 `points` 命名）**
   - `id`、`name`、`aliases jsonb`、`geom geometry(Point, 4326)`、`type varchar(30)`（起降点 / 学校 / 医院 / 车站 / 地标等）
   - `source varchar(50)`（`osm` / `manual` / `simulated`）、`updated_at timestamptz`
5. **`corridors`（可飞航路走廊，可选，第三期启用）**
   - `id`、`name`、`geom geometry(LineString, 4326)`、`width double precision`、`min_height double precision`、`max_height double precision`

### 5.2 空间查询策略
- **规划粗筛（动态走廊 + 3D 高度过滤）**：不再写死 500m。以起终点折线（含 `viaPoints`）为中心，动态缓冲宽度：
  `corridorWidth = max(1000, totalLineLength * 0.3)`（单位：米）；若首次规划无解，自动加宽至 2 倍重试一次。
  ```sql
  SELECT id, name, level, min_height, max_height, is_simulated,
         ST_AsGeoJSON(geom) AS geojson
  FROM no_fly_zones
  WHERE ST_DWithin(
          geom::geography,
          ST_GeomFromText(:routeLineWkt, 4326)::geography,
          :corridorWidth
        )
    AND max_height >= :minFlightAsl
    AND min_height <= :maxFlightAsl;
  ```
- **前端图层加载**：`GET /api/geo/layers` 返回禁飞区、障碍物、路网 GeoJSON，返回前用 `ST_SimplifyPreserveTopology` 简化几何（防止多边形自相交），并携带 `dataVersion` 与 `isSimulated` 元信息。几千要素一次性返回即可；上万改按视野 bbox 加载；十万级才上 MVT（第一期不做）。

---

## 六、规划层设计（核心算法流水线）

### 输入与输出
- **输入**：`from`（WGS84 坐标）、`to`（WGS84 坐标）、`viaRoads[]`、`viaPoints[]`、`avoid[]`（已解析为目标 ID 或类别）、`cruiseHeight`、`heightMode`、`safetyMargin`（默认 30m）、`droneProfile`（默认 `matrice-4td`）
- **输出**：
  - `waypoints[]`：`{ seq, lon, lat, altitude, aslHeight, heightMode, speed, heading, actions[] }`
  - `validationReport`：`{ passed, errors[], warnings[], totalDistanceM, estimatedTimeSec, estimatedBatteryPct, dataVersion, coverageNote, isSimulated, inputHash }`

### 执行步骤
1. **起终点与垂直段预检**：检查起终点本身是否落在禁飞区/障碍物膨胀区内，以及起飞/降落垂直爬升通道在 `[ground, cruiseAsl]` 范围内是否有遮挡。
2. **动态走廊粗筛**：拉取动态走廊内与飞行高度范围有交集的禁飞区、障碍物及 `viaRoads` 道路线。
3. **局部投影与膨胀网格建图**：
   - 将走廊投影到局部平面米制坐标（如 UTM 49N / 太原当地局部 ENU，避免直接用经纬度度算距离变形）。
   - **网格步长规则**：`gridStep <= safetyMargin / 2`（例如安全余量 30m 时，步长取 10~15m），避免「粗网格 + 大膨胀」把窄街道完全封死。若网格规模过大则按距离自适应放大并提示精度变化。
   - 禁飞区/障碍物（仅限与本段飞行高度区间相交的 3D 要素）按 `safetyMargin` 执行 `ST_Buffer` 膨胀后标记不可通行。
   - *无解降级*：若首次 A* 无解，依次尝试 ① 走廊加宽重试一次；② 明确返回阻塞原因（如被哪块禁飞区截断/通道宽度不足），**绝不放宽安全余量硬穿**。
4. **A* 寻路**：
   - 代价函数 = 欧氏/对角距离 + 转弯惩罚（减少锯齿）+ 贴路折扣（若指定 `viaRoads`，靠近道路线的栅格代价乘以折扣系数如 `0.6`）。
   - 存在 `viaPoints` 时按序分段规划再拼接，拼接处检查航向衔接。
5. **防穿障路径简化（修正原顺序缺陷）**：
   - **先**：Douglas-Peucker 抽稀；
   - **必须回查**：对抽稀后的**每一条新航段**做严格碰撞检测（与膨胀区求交）；若某段切入禁飞区/膨胀区，**递归补回原网格路径中偏离最大的点**，直至全部航段无碰撞；
   - **再**：视线（LOS）平滑合并冗余中间点。
6. **高度剖面**：
   - 逐航点及航段采样点从本地 `shanxi_12.5m_4326.tif` 获取地面正高 `groundAsl`。
   - `aslHeight = max(cruiseAsl, groundAsl + groundClearance, nearObstacleTopAsl + verticalMargin)`。
   - 注意计算相邻航点之间的爬升/下降坡度是否超出 Matrice 4TD 性能上限。
7. **强制合规校验（生成后、微调后、导出前均必跑）**：
   - **3D 禁飞区检测**：航段线段在三维高度区间内是否与禁飞区相交（`ST_Intersects` + 高度重叠判断）；
   - **障碍物安全距离**：水平/垂直净距是否满足 `safetyMargin`；
   - **起降垂直段检测**：起飞爬升与降落下降通道是否净空；
   - **航点数与航段限制**：检查总航点数是否超出飞控上限、是否存在过短无效航段或超限急转弯；
   - **续航与电量估算**：按 Matrice 4TD 参数（见第八节）计算总里程、预计时间、**含返航与保守安全余量（如预留 25%~30%）的电量是否充足**；
   - **覆盖范围与模拟数据声明**：在报告中写明 `coverageNote` 与 `isSimulated`。

---

## 七、AI 层设计

- **接口**：`POST /api/route/chat`
- **请求体**：`{ message, sessionId?, context? }`（多轮补全状态建议二选一：第一期由前端回传轻量化 `context` 草稿，后续需要持久化时迁入现有 Redis）
- **模型选型**：复用 `useAgentLlm`（默认智谱 `glm-4-flash` 现有链路）；后续可按需接入本地 Ollama 或 Strata Qwen4（独立协议适配）。
- **受控意图 JSON Schema**（用 `class-validator` 严格白名单校验，**禁止任何 `lon`/`lat`/`coordinates` 字段**）：
  ```json
  {
    "from": { "name": "迎泽公园南门" },
    "to": { "name": "太原站" },
    "viaRoads": ["迎泽大街"],
    "viaPoints": [],
    "avoid": [{ "kind": "type_or_name", "value": "学校" }],
    "cruiseHeight": 120,
    "heightMode": "RELATIVE"
  }
  ```
- **地名解析与防幻觉规则**：
  1. 查 `places` / `roads` 表；
  2. **查不到**：明确回问用户在地图上点选，**绝不编坐标**；
  3. **查出多条候选（重名/模糊）**：返回候选列表（含名称、类型、位置简介）让用户点击确认；
  4. **`avoid` 语义区分**：明确区分「按类别（如 `type='school'`）」与「按具体名称（如某学校禁飞区）」，匹配不到时回问确认；
  5. **结果回复**：回复中的里程、时间、航点数、电量、绕行区名称**全部由后端模板或基于规划层返回对象生成**，杜绝模型二次改写数字。

---

## 八、前端与 DJI Matrice 4TD 导出设计

### 8.1 前端界面（`vue-vite`）
1. **聊天抽屉**：固定在地图侧边或底部，支持消息流、候选地名快捷选择卡片、规划摘要卡片及「定位航线 / 导出 KMZ」按钮（校验未通过时导出按钮置灰并显示阻断原因）。
2. **地图图层**：禁飞区红半透明、障碍物橙色 `extrudedHeight` 拉伸柱体、路网淡线；支持显隐开关；标注文字按缩放级别显隐；顶部/角标常驻显示数据来源、更新时间与「含模拟数据」提示。
3. **航线交互**：航点标记 + 连线，支持拖动航点微调；拖动结束立即调 `POST /api/route/validate`，不合格航段标红并悬浮提示具体原因。
4. **手动模式**：保留纯地图点选起终点 + 参数表单触发规划。

### 8.2 目标机型参考参数：DJI Matrice 4TD
用于规划层续航、速度、爬升/下降坡度与电量估算（实际飞前须结合载荷、风速与低温电池衰减留足余量）：

| 参数 | 官方标称值（参考） | 规划估算建议值（保守） |
| :--- | :--- | :--- |
| 最大续航时间 | 49 min（标准桨/无风）；46 min（低噪桨） | 按可用 **30~32 min**（预留约 30% 返航/抗风余量） |
| 最大航程 | 35 km（无风） | 结合巡航速度与可用时长动态卡控 |
| 最大水平速度 | 21 m/s（前飞，无风海平面） | 默认巡航 **8~12 m/s** |
| 最大上升 / 下降速度 | 10 m/s / 8 m/s | 规划坡度保守按 ≤ 5 m/s |
| 最大抗风 | 12 m/s | 提醒高风速需进一步降低续航估算 |
| 电池容量 / 能量 | 6,768 mAh / 149.9 Wh | 报告按百分比估算，并注明「非实测能耗」 |
| 防护等级 | IP55 | — |

### 8.3 WPML / KMZ 导出规范（关键核对项）
- **压缩包结构**（使用 `adm-zip` 打包，扩展名 `.kmz`）：
  ```text
  route.kmz
  └── wpmz/
      ├── template.kml    # 任务模板（机型、载荷、全局高度模式、航点草稿）
      └── waylines.wpml   # 可执行航线（航点经纬度、高度、速度、偏航角、动作）
  ```
- **导出前必做核对**：
  - **锁定枚举值（待实机样例确认）**：不同版本的 DJI Cloud API / 社区资料中，Matrice 4 系列 `droneEnumValue` 与 `payloadEnumValue` 存在多版本编号（如 `100/1` 与其他文档记录存在差异）。**实现 KMZ 生成器之前，先在 DJI Pilot 2 / 司空 2 中建一条最简 Matrice 4TD 航线导出样例 `.kmz`，解压直接抄录其 `droneEnumValue`、`droneSubEnumValue`、`payloadEnumValue`、`payloadSubEnumValue`、`payloadPositionIndex` 与 WPML 命名空间版本作为唯一准绳**。
  - **高度模式映射**：确保 `executeHeightMode` 与规划输出的 `heightMode` 及数值基准一致。
  - **第一期范围**：基础航点飞行（经纬度、高度、速度、航向）；拍照/热成像/悬停等动作放第三期。
  - **服务端二次校验**：`POST /api/route/export-kmz` 必须重新执行完整合规校验，不信任前端传入的 `passed` 标志，不通过直接返回 HTTP 400。
  - **防误飞文件名水印**：若航线涉及任意 `is_simulated=true` 的数据，导出文件名强制追加 `_SIMULATED.kmz`，并在响应头/前端弹窗中显著提示「仅用于离线演示/软件预览，严禁直接用于真机起飞」。

---

## 九、分期排期与验收标准

按 AI 协作开发节奏预估（实际仍以联调与 WPML 实测时间为准）：

- **第一期：最小闭环（约 3~5 个有效工作日）**
  - 本机 PostgreSQL 18 + PostGIS 3.7 验证通过（`CREATE EXTENSION postgis;`），并在 `my-nest` 挂载 `name: 'geo'` 第二数据源（保留 MySQL）；
  - 导入 OSM 太原路网/地名 + 基于 `shanxi_12.5m_4326.tif` 生成城区密度模拟禁飞区/障碍物（打 `is_simulated`）；
  - 实现规划接口（动态走廊 + 3D 膨胀网格 A* + DP 防穿障 + DEM 高度剖面 + 全维度校验）与 `POST /api/route/validate`；
  - 参考 `useAirspaceRenderer` / `waypointRoute` 在 `vue-vite` 实现空域图层、流动箭头航线、点选起终点生成画线、拖动微调松手重校；
  - 实现 Matrice 4TD KMZ 导出（基于实机样例核对后的枚举）与服务端二次拦截。
  - **验收**：真实太原点位生成航线不穿 3D 禁飞区、满足安全余量；导出的 `.kmz` 可正常导入 DJI Pilot 2 / 司空 2 预览无报错；非法航线导出必被 400 拦截。
- **第二期：AI 自然语言入口（约 2~3 个有效工作日）**
  - 接入 `useAgentLlm` 实现 `POST /api/route/chat` 与 `class-validator` 意图校验；
  - `places` / `roads` 解析、查无回问、重名候选列表、`avoid` 类别/名称解析；
  - 「沿某条路飞」贴路代价打折与 `viaPoints` 分段拼接；
  - 前端聊天抽屉与候选确认交互。
  - **验收**：一句话可生成贴路/绕行航线；查不到或重名地名必回问/出候选，零幻觉编造坐标。
- **第三期：增强能力（按需）**
  - 可飞航路走廊（`corridors`）吸附与优先寻路；
  - Matrice 4TD 专属航点动作（可见光/热成像拍照、悬停、云台俯仰）；
  - 精细化风速/爬升/低温电量模型；
  - 语音输入（Gemini Live 或本地 STT，另议）。

---

## 十、动手前最后确认清单

1. ~~**数据库策略**~~：**已拍板**——第一期保留双库（MySQL 不动 + 新增 `geo` 连接本机 PostgreSQL 18 + PostGIS 3.7）。待确认项：新建的空库名称（建议 `ai_route`）及 PostGIS 3.7 安装后 `SELECT PostGIS_Full_Version();` 验证通过。
2. **Matrice 4TD 样例 KMZ**：手头是否有通过 DJI Pilot 2 / 司空 2 导出的 M4TD 样例 `.kmz`（用于锁定准确的 `droneEnumValue` / `payloadEnumValue` 与 `executeHeightMode`）？
3. **常用起降点清单**：准备在 `places` 表预置哪些太原常用起降点名称与坐标（WGS84）？
4. **前端底图坐标系**：核实 `vue-vite` 当前 Cesium 影像底图是 WGS84（如天地图/Ion/本地切片）还是 GCJ-02（高德/腾讯），决定前端渲染是否需要纠偏展示。
5. **模拟数据范围**：确认先行覆盖区域（默认太原主城区，如迎泽区/小店区/杏花岭区一带）。

---

## 十一、核心风险速查

| 风险 | 影响 | 缓解措施 |
| :--- | :--- | :--- |
| 水平坐标系混用（GCJ-02 vs WGS84） | 航线整体偏 300~500 米 | 全链路 WGS84；OSM 直用、国内源必转；核查底图 |
| 垂直高度基准混用（ASL / HAE / 相对） | 高度差 30~800 米，撞障风险 | 内部统一 ASL，前端 `egm96-universal` 换算，导出前核对 `executeHeightMode` |
| MySQL → PG 强耦合报错 | `logic-flow` / `lowcode-crud` / `menus` / `audit-log` 挂掉 | 按 3.2 节逐项改造或先双数据源隔离 |
| Matrice 4TD WPML 枚举写错 | 飞控软件拒收 KMZ | 从真实样例 KMZ 解压读取枚举，不猜编号 |
| DP 抽稀把航线拉进禁飞区 | 看似避障实则切角穿区 | DP 后强制逐段回查碰撞并递归补点，再 LOS 合并 |
| 模拟数据被误用于真机飞行 | 安全事故 | `is_simulated` 全链路透传 + 导出强制 `_SIMULATED.kmz` 水印 |
| AI 幻觉编造坐标或篡改数字 | 飞错目标点 / 报告失真 | 意图白名单禁 `lon`/`lat`；回复数字全部取自规划层结果 |
| `use-agent-llm.ts` 硬编码 Key | 密钥泄露风险 | 清理兜底硬编码，纯走环境变量 |
