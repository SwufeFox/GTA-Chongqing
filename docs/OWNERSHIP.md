# 文件所有权（OWNERSHIP）

并发协作时**只有所有者可以写入**对应文件。跨区改动通过 `docs/GEMINI-PATCH.md` 交接。

## 所有权表

| 区域 | 文件 | 所有者 |
|---|---|---|
| GAMEPLAY | `js/main.js` `js/state.js` `js/mapdata.js` `js/player.js` `js/vehicles.js` `js/npc.js` `js/combat.js` `js/wanted.js` `js/police.js` `js/jobs.js` `js/missions.js` `js/minimap.js` `js/save.js` `js/audio.js` `js/pickups.js` `js/street.js` `js/paint.js` `js/physics.js` `js/core.js` `index.html` `styles.css` `tools/**` `js/_*.mjs` `package.json` `js/world/**` `js/art/**` `js/mission/**` `js/police/**` `docs/**` | GAMEPLAY |
| ART | `js/city.js` `js/props.js` `js/shapes.js` `vendor/**` `assets/**` | ART / Gemini |
| 共享 | `js/world/streets.js` `js/art/palette.js` | GAMEPLAY + ART（只读常量，改动需双方确认） |

## 规则

1. **不得在未 acquire 的情况下修改 ART 文件。**
2. ART 的改动必须**批量提交**，单次窗口控制在 **20 分钟**以内。
3. **禁止对 ART 文件执行 `git checkout --`**（会吞掉对方未提交的成果）。
4. 若某项 GAMEPLAY 改动必须触及 ART 文件，不要直接改：把需求写进 `docs/GEMINI-PATCH.md`，由 ART 所有者执行。
5. 需要长时间编辑某文件时先加锁：
   - `node tools/lock.mjs acquire js/city.js --owner=gemini`
   - `node tools/lock.mjs release js/city.js`
   - `node tools/lock.mjs status`
   锁 30 分钟过期；release 时若文件 mtime 晚于上锁时刻会告警（退出码 3）。
