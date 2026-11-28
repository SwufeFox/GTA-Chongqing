/**
 * shot.mjs — 无头 Chrome 截图 / 探针工具（不碰用户浏览器）
 *
 * 用法：
 *   node tools/shot.mjs <out.png> [--url=...] [--eval="js"] [--wait=ms] [--w=1600] [--h=900]
 *                       [--quality=high] [--time=12] [--yaw=0.25] [--pitch=0.2]
 *                       [--aerial=x,y,z,lookY] [--play]
 *
 * 默认会在页面加载后进入 play 模式、开 high 画质、设正午，然后可选地跑一段求值脚本。
 * 失败时以非零码退出，并把页面 console 错误打到 stderr。
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const args = process.argv.slice(2);
const out = args.find((a) => !a.startsWith('--'));
const opt = (name, dflt) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? dflt : hit.slice(name.length + 3);
};
const flag = (name) => args.includes(`--${name}`);

if (!out) {
  console.error('usage: node tools/shot.mjs <out.png> [--url=...] [--eval="js"] ...');
  process.exit(2);
}

const ENDPOINT = opt('cdp', 'http://127.0.0.1:9333');
const url = opt('url', 'http://127.0.0.1:8123/');
const width = Number(opt('w', 1600));
const height = Number(opt('h', 900));
const waitMs = Number(opt('wait', 3000));
const playMode = !flag('no-play');
const quality = opt('quality', 'high');
const timeOfDay = Number(opt('time', 12));
const yaw = opt('yaw', null);
const pitch = opt('pitch', null);
const aerial = opt('aerial', null);
const script = opt('eval', '');

const targets = await (await fetch(`${ENDPOINT}/json/list`)).json();
let page = targets.find((t) => t.type === 'page');
if (!page) {
  page = await (await fetch(`${ENDPOINT}/json/new?about:blank`, { method: 'PUT' })).json();
}

const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
const errors = [];
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails;
    errors.push(d.exception?.description || d.text);
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
  }
};
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });

const send = (method, params = {}) => new Promise((res, rej) => {
  const mid = ++id;
  pending.set(mid, (m) => (m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result)));
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const evaluate = async (expression, awaitPromise = true) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url });

for (let i = 0; i < 120; i++) {
  const ready = await evaluate('typeof window.NBGame === "object" && !!NBGame.G && !!NBGame.G.map').catch(() => false);
  if (ready) break;
  await sleep(500);
}
await sleep(2000);

if (playMode) {
  const mode = await evaluate('NBGame.G.mode').catch(() => 'title');
  if (mode === 'title') {
    const box = await evaluate(`(()=>{const b=document.querySelector('[data-act="start"]');if(!b)return null;const q=b.getBoundingClientRect();return {x:q.x+q.width/2,y:q.y+q.height/2}})()`);
    if (box) {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await sleep(1500);
    }
  }
  await evaluate(`(()=>{
    NBGame.G.mode='play';
    document.querySelectorAll('.screen').forEach((e)=>e.classList.add('hidden'));
    const hud=document.getElementById('hud'); if(hud) hud.classList.remove('hidden');
    return true;
  })()`);
}

await evaluate(`NBGame.setTime(${timeOfDay})`);
if (yaw !== null || pitch !== null) {
  await evaluate(`NBGame.cam(${yaw ?? 0}, ${pitch ?? 0.2})`);
}
if (aerial) {
  const [ax, ay, az] = aerial.split(',').map(Number);
  await evaluate(`(()=>{
    const T=NBGame.THREE,G=NBGame.G,p=G.player;
    const cam=new T.PerspectiveCamera(52,G.renderer.domElement.width/G.renderer.domElement.height,1,12000);
    cam.position.set(p.x+${ax},p.y+${ay},p.z+${az});
    cam.lookAt(p.x,p.y+${Number(opt('looky', 0))},p.z);
    G.renderer.render(G.scene,cam);
    G.renderer.render=()=>{};
    return true;
  })()`);
}
if (quality) await evaluate(`NBGame.setQuality('${quality}')`);

if (script) {
  const r = await evaluate(script);
  console.log('EVAL', typeof r === 'object' ? JSON.stringify(r) : r);
}

await sleep(waitMs);

const shot = await send('Page.captureScreenshot', { format: 'png' });
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, Buffer.from(shot.data, 'base64'));
console.log(`shot ${out}`);
if (errors.length) {
  console.error('page errors:\n  ' + errors.slice(0, 8).join('\n  '));
  process.exitCode = 1;
}
ws.close();
