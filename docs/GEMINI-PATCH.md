# GEMINI PATCH — 交接给 ART（js/city.js / js/props.js / js/shapes.js）

> 这些改动**必须由 ART 所有者执行**。GAMEPLAY 侧不改 ART 文件，
> 只在这里写需求。每完成一项就把编号划掉并注明提交号。

## 🔴 URGENT — 绘制调用 843（high）/ 420（low），P2.3 优化**未生效**

在真实硬件（Intel UHD 630 / ANGLE D3D11，1550×737 CSS）上实测
`await NBGame.debug.perf()`（120 帧窗口，逐帧 `info.reset()`）：

| 档位 | 每帧 draw calls | 每帧三角形 | fps | pixelRatio |
|---|---|---|---|---|
| high | **843** | 2 486 898 | **6** | 1.24 |
| low（阴影关） | **420** | 1 155 845 | **12** | 1.00 |
| 目标 | ≤ 400 | — | ≥ 55 | — |

> 注：本轮审计早期报过「1770 calls」。那个数字是**测量假象**——当时把
> `renderer.info.autoReset` 关掉后只 `reset()` 了一次，然后等了两个 rAF，
> 于是两帧的提交量被累加在一起（≈ 2 × 843）。上面这张表才是单帧真值。
> 真值仍然远超目标，结论不变。

`js/city.js` 的 shadow / chunk 优化**完全没有落地**：
- `CHUNK_CELLS = 60`（1800 m 一块，应为 30 / 900 m）→ 视锥剔除几乎不省东西。
- 没有 `sun.shadow.autoUpdate = false` + `needsUpdate` 驱动 → 每帧重渲染
  2048² 阴影贴图，这是这条管线最贵的一项（low 档关阴影后 calls 直接腰斩）。

**必须完成 `B2` + `B4` 才能接近 draw-call 目标：**
- `B2`：`sun.shadow.autoUpdate = false`，玩家移动 >8 m 才置
  `sun.shadow.needsUpdate = true`；夜里 `sun.castShadow = false`。
- `B4`：`CHUNK_CELLS = 30`（900 m 一块）。

验收：同一台机器 `NBGame.debug.perf()` 的 `calls` ≤ 400、`fps` ≥ 55。
改完请回来勾掉本节。

## 🔴 URGENT — 白天不可读（B5 / B6 / B7 未落地）

实测（Intel UHD 630，high 档，`NBGame.setTime(12)`，同样机位）：

| 时段 | 天空 | 结论 |
|---|---|---|
| 12:00 | 淡蓝灰、有日光 | **可读**：路面/人行道/斑马线清楚，建筑有明暗面 |
| 22:00 | 紫红霓虹 | 正常夜景 |

也就是说「白天能看清」这一条**已经成立**，但它是靠 `DAY_KEYS` 里的高位行
（t=9 / t=17，`neon: 0.08~0.15`）硬压出来的，**不是** B5/B6/B7 落地后的结果。
`js/city.js` 仍然是旧光照：

- **没有任何 `palette` 引用**（`grep -c palette js/city.js` → `0`），只有两条 import。
- `DAY_KEYS`（`js/city.js:1134`）仍是 9 行手写表，**夜里两行 `sunCol: '#9eb8ff'`**
  （`js/city.js:1136` t=0 与 `:1143-1144` t=21/t=24）——月亮用天蓝色当阳光。
  B6 要求换成统一的 9 行日照表（`k.neon` / 太阳强度逐行给定），别再各自手写。
- 自发光仍按 `k.neon` 线性放大，白天没有归零：

  ```js
  js/city.js:3836   matWall.emissiveIntensity     = k.neon * 1.15 * gridPow;
  js/city.js:3837   matWall2.emissiveIntensity    = k.neon * 1.05 * gridPow;
  js/city.js:3839   matGlass.emissiveIntensity    = k.neon * 0.95 * gridPow;
  js/city.js:3841   matGround.emissiveIntensity   = (0.16 + k.neon * 0.28) * (1 - blackoutMix * 0.78);
  js/city.js:3843   matRoad.emissiveIntensity     = (0.08 + k.neon * 0.14) * (1 - blackoutMix * 0.85);
  js/city.js:3845   matSidewalk.emissiveIntensity = (0.14 + k.neon * 0.24) * (1 - blackoutMix * 0.80);
  ```

  按 **B7**：任何 `emissiveIntensity` 不得超过当前 `k.neon`；
  **地面 / 路面 / 人行道白天必须是 0**（现在 t=12 仍量到 0.16~0.24 的常量项，
  所以白天路面在发灰光，雨夜泛光也糊在沥青上）。实测 t=12 时场景里仍有
  `MeshStandardMaterial: 0.19` / `MeshPhysicalMaterial: 0.45` 的自发光。

**必须改的地方（全部在 `js/city.js`，ART 所有）：**
1. **B5**：顶部 `import { DAY, DUSK, NIGHT, BLOOM, EXPOSURE, NEON_SHARE, WINDOW_NIGHT, LAMP } from './art/palette.js'`，
   把 `DAY_KEYS` 里所有硬编码十六进制换成从 palettes 取；`renderer.toneMappingExposure` 读 `EXPOSURE`。
2. **B6**：用 9 行等距日照表替换 `DAY_KEYS`（细化 `sampleDay` 的插值端点，
   现在 0/5/21/24 四行完全重复，中间只有 7/9/17/18.5/19.5 五行）。
3. **B7**：上面 6 行的自发光全部夹到 `Math.min(k.neon, …)`，
   并让 `matGround` / `matRoad` / `matSidewalk` 在 `k.neon < 0.2` 时归零。

验收：`NBGame.setTime(12)` 后场景内 `emissiveIntensity > 0.05` 的材质只剩窗户类；
`NBGame.setTime(0)` 天空由 `NIGHT` 调色板决定而不是 `'#9eb8ff'`。

## A 组 — 可以直接做，风险低

### A1 删除死代码 + 导出地标种类表

- `js/city.js` 的 landmark 构建 switch 里有三个**永远不会命中**的分支：
  `case 'seawall':`（约 1491 行）、`case 'tide':`（约 1617 行）、`case 'pump':`（约 1644 行）。
  `js/mapdata.js` 的 `LANDMARKS` 只有 18 种 kind，以上三种都不在其中。
  删掉这三个 case 及它们独占的局部变量。
- 在同一文件导出 `LANDMARK_KINDS`（18 个 kind 的数组），
  让 `_smoke.mjs` 能断言「`LANDMARKS` 的 kind 集合 == 构建器支持的集合」，
  避免以后再出现「数据加了地标、渲染没实现」的静默缺楼。

### A3 夜景窗户自发光封顶

- 窗户材质的 `emissiveIntensity` 不得超过当前时刻的霓虹系数 `k.neon`。
- 白天（`k.sun > 1.2`）必须为 **0**：现在的白天楼面泛白，就是自发光没关。

### A4 props.js 不要再硬编码地图尺寸（✅ 导入改名已由 GAMEPLAY 完成）

- **已完成**：`js/props.js:8` 的导入已由 `import { G, heightAtWorld } from './state.js'`
  改为 `import { G, terrainHeightAt } from './state.js'`，调用点同步改名。
  请不要把旧名字改回来 —— `state.js` 已不再导出旧名，改回会直接让构建失败。
- **待做**：`js/props.js:61` 的 `const W = 120, H = 90, CELL = 30;` 改为
  `import { MAP_W, MAP_H, CELL } from './mapdata.js';`
  并用 `MAP_W/MAP_H` 替换 `W/H`。地图尺寸改一次就够，不该有两份真源。

## B 组 — 与本轮 GAMEPLAY 改动配套，需按顺序做

### B1 桥面必须用 `groundPatch` 构建（不要用 `flatPatch`）

**这是视觉正确性问题，优先级最高。**

本轮 `js/mapdata.js` 的 `stampSpans()` 已重写：桥面高度改为
「两端岸线高度线性插值 + 桥拱」，纵坡上限 12%（每 30 m 最多 3.6 m），
不再是过去的常数 `MAX(h0,h1)+6`。因此桥面**是连续的坡道**。

- 现在桥面走 `flatPatch(roadBuf, x0, z0, x1, z1, deckY, roadColor)`（`js/city.js:2528`），
  水平面片，和新的坡道高度对不上 → 桥会看起来陷进坡里或浮在半空。
- 改成 `groundPatch(roadBuf, x0, z0, x1, z1, 0.02, roadColor, ROAD_SUBDIV)`，
  它内部用 `hAtWorld` 采样，自动贴合新桥高。
- 桥面车道线（`markBuf` 那几处 `flatPatch`）同样改为 `groundPatch`，`yOffset` 保留 `deckY + 0.06` 的量级。

### B2 阴影只在真的需要时更新

- `sun.castShadow = dayShadowOk && k.sun > 1.2`（夜里没有方向光，不该还在渲染阴影贴图）。
- `sun.shadow.autoUpdate = false`，只在「玩家移动超过 8 m」时置 `sun.shadow.needsUpdate = true`。
  开放世界的阴影贴图每帧重渲染是整个渲染管线最贵的一项。

### B3 街道剖面读 `js/world/streets.js`

- 新增了唯一真源 `js/world/streets.js`：
  `ROAD_W = 12`、`WALK_W = 4.5`、`CURB_H = 0.13`、`ASPHALT_LIFT = 0.02`、`WALK_LIFT = 0.10`、
  `ASPHALT_HALF = 6`、`LANE_OFFSET ≈ 2.5`、`PARK_OFFSET ≈ 5.2`。
- `js/city.js` 里所有 `ROAD_W` / `WALK_W` 的本地常量改为从这里 import。
- 斑马线宽度、车道虚线间距按 `LANE_OFFSET` / `PARK_OFFSET` 重新标定：
  斑马线总宽不应超过 `ASPHALT_HALF * 2`，虚线中心线固定在 `PARK_OFFSET` 之内。
- **理由**：`state.js` 的 `surfaceHeightAt()` 现在按同一组常量算人车脚下的高度
  （沥青 +0.02、人行道 +0.10）。两边不一致 = 角色浮空或陷进路面。

### B4 分块粒度

- `CHUNK_CELLS = 30`（30 格 × 30 m = 900 m 一块）。
  现在的地形/路面 chunk 更大，导致单个 chunk 的三角形数过高、
  视锥剔除的收益被吃掉。

### B5 调色板集中到 `js/art/palette.js`

- 新增 `js/art/palette.js`，导出 `DAY` / `DUSK` / `NIGHT` 三套
  `{skyTop, skyMid, skyHor, fog, fogD, hemiSky, hemiGnd, sun}`，
  以及 `NEON_SHARE = 0.15`、`WINDOW_NIGHT = 0.40`、
  `BLOOM = {strength: 0.18, radius: 0.40, threshold: 1.15}`、`EXPOSURE = 1.0`、
  `LAMP = {sodium:'#ffb257', led:'#dfe9ff', mix:0.75}`。
- `js/city.js` 的天空/雾/半球光/太阳颜色、bloom 参数、色调映射曝光全部改为读这里。
  不要再各自硬编码十六进制。

### B6 用 9 行日照表替换 `DAY_KEYS`

现在的 `DAY_KEYS` 是稀疏关键帧，日出日落过渡会跳。改为等距 9 行：

| t (h) | 说明 | neon 上限 | 太阳强度 |
|---|---|---|---|
| 0 | 深夜 | 0.55 | 0.06 |
| 5 | 拂晓前 | 0.50 | 0.10 |
| 6.6 | 日出（玩家起始时刻） | 0.30 | 0.90 |
| 9 | 上午 | 0.06 | 2.30 |
| 15 | 下午 | 0.05 | 2.35 |
| 18.2 | 日落 | 0.28 | 1.10 |
| 19.6 | 蓝调 | 0.45 | 0.30 |
| 21 | 入夜 | 0.55 | 0.08 |
| 24 | 回到深夜 | 0.55 | 0.06 |

- 相邻行之间线性插值；白天太阳强度落在 2.30–2.35 区间。
- 起始时刻已改为 **6.6（清晨）**，第一眼看到的是能见度最好的城市，而不是霓虹夜。

### B7 自发光上限

- 任何材质的 `emissiveIntensity` 不得超过当前 `k.neon`。
- 地面、路面、人行道的自发光必须是 **0**：夜里路面泛光会毁掉沥青质感。

### B8 暴露建筑高度表（`city.buildingHeights`）

- 生成每栋建筑时，把 `{ x, z, h }`（世界坐标 + 高度米）推进一个
  `buildingHeights` 数组，并挂到 `buildCity()` 返回的 city 对象上。
- 用途：调试入口 `NBGame.debug.tallest(cx, cy, r)` 要在某格半径内找最高建筑，
  现在因为拿不到高度表而返回 `null`。有了这张表就能直接算。

---

## 已由 GAMEPLAY 侧完成、ART 侧无需改动的部分

- **全局函数改名（2026-11-22）**：`heightAtWorld(x,z)` → `terrainHeightAt(x,z)`，
  `hasLineOfSight(x0,z0,x1,z1)` → `lineOfSight(x0,y0,z0,x1,y1,z1)`（3D、带眼高）。
  所有 ART 文件里的引用已一并改好（含 `js/props.js`）。旧名不再导出。

- `mapdata.js`：17/17 区域覆盖（小区域优先占位）、桥面连续坡道、
  道路单连通（`roadStats.components === 1`）、`BRIDGE_CELLS` 导出。
- `state.js`：`terrainHeightAt` 与 `groundPatch` 三角面逐点一致（误差 < 0.002 m）、
  `surfaceHeightAt`、`lineOfSight(x0,y0,z0,x1,y1,z1)`、`isInViewFrustum`、
  复用式碰撞 `query()`。
- `js/world/roadnet.js`：路网图（566 节点 / 901 路段 / 全部连通）、信号灯、寻路。
- `js/world/weather.js` + `js/atmosphere.js`：雨由天气驱动，雨丝位置改在顶点着色器计算。
