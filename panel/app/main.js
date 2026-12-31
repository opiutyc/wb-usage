'use strict';

// WorkBuddy 用量面板 · 桌面悬浮小胶囊（B 方案）
// 自带 Electron 运行时，独立读本地会话日志；不用 WorkBuddy 的任何调试端口 / hook。

const { app, BrowserWindow, ipcMain, screen, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

const PANEL_DIR = path.join(__dirname, '..', '..', '..'); // wb-usage/panel
const LOG_FILE = path.join(PANEL_DIR, 'panel.log');
function log() {
  try {
    fs.appendFileSync(LOG_FILE, new Date().toISOString().slice(0, 19).replace('T', ' ') + ' ' +
      Array.prototype.slice.call(arguments).map(String).join(' ') + '\n');
  } catch (e) {}
}
// panel.log 只增不减：启动时超过 2MB 就滚一份 panel.log.1（覆盖旧的），避免无限长
try {
  if (fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) {
    try { fs.unlinkSync(LOG_FILE + '.1'); } catch (e) {}
    fs.renameSync(LOG_FILE, LOG_FILE + '.1');
  }
} catch (e) {}
process.on('uncaughtException', (e) => log('[uncaught]', e && (e.stack || e.message)));
process.on('unhandledRejection', (e) => log('[rejection]', e && (e.stack || e.message)));
if (process.env.WB_PANEL_DEBUG_PORT) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env.WB_PANEL_DEBUG_PORT);
}

app.setPath('userData', path.join(PANEL_DIR, 'userdata'));

if (!app.requestSingleInstanceLock()) {
  log('已有实例，退出');
  app.quit();
  process.exit(0);
}

// ---------- 几何常量（与 panel.html 的 CSS 对齐）----------
const CW = 236;        // 折叠时窗口宽
const CH = 46;         // 折叠时窗口高
const EW = 308;        // 展开时窗口宽（= 卡片宽，贴合避免模糊框外露）
const PAD_LR = 0;      // 展开时左右内边距（胶囊贴卡片右/左缘）
const PAD_TB = 8;      // 展开时上下内边距
const CARD_MAX = 680;  // 卡片最大高度（实测内容 679px，刚好不露空隙）
const EXPAND_PAD = 56; // 展开窗口 = 卡片高 + 8(上) + 32(胶囊) + 8(间距) + 8(下)

const ENGINE_FILE = path.join(__dirname, '..', '..', '..', '..', 'engine.js');
const STATE_FILE = path.join(PANEL_DIR, 'panel-state.json');
const BLUR_PY = path.join(PANEL_DIR, 'blurwin.py');

let win = null;
let latestPayload = null;
let lastSig = null;
let expanded = false;

// ---------- 小工具 ----------
function clamp(v, lo, hi) {
  if (hi < lo) return lo;
  return Math.min(Math.max(v, lo), hi);
}
function workAreaForRect(x, y, w, h) {
  return screen.getDisplayMatching({ x: Math.round(x), y: Math.round(y), width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) }).workArea;
}
// 胶囊在窗口内的矩形（DIP）+ 窗口 bounds → 胶囊的屏幕矩形
function pillToScreen(b, pr) {
  return {
    left: b.x + pr.left,
    top: b.y + pr.top,
    right: b.x + pr.left + pr.width,
    bottom: b.y + pr.top + pr.height,
  };
}
// 窗口当前应有的尺寸（折叠 / 展开）
function targetSize() {
  return expanded ? { w: EW, h: expandedH } : { w: CW, h: CH };
}
function defaultState() {
  const d = screen.getPrimaryDisplay().workArea;
  return { x: Math.round(d.x + d.width - CW - 12), y: Math.round(d.y + d.height - CH - 12) };
}
function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (s && Number.isFinite(s.x) && Number.isFinite(s.y)) return { x: Math.round(s.x), y: Math.round(s.y) };
  } catch (e) {}
  return null;
}
function saveState(st) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(st), 'utf8'); } catch (e) {}
}

// ---------- 桌面背景模糊 + 窗口形状裁剪（blurwin.py 常驻助手）----------
// 模糊只在"展开"时开；Win10 的模糊作用于整个窗口矩形，所以再用 SetWindowRgn 把窗口
// 裁成"卡片 ∪ 胶囊"的形状（页面每帧把卡片/胶囊的矩形发过来），顶边缝隙和圆角外不再漏模糊。
let blurProc = null;
let blurRestartTimer = null;

// ---------- Python 解释器定位 ----------
// 从计划任务等"干净"环境启动时，PATH 里往往只有 WindowsApps 的 python 占位符（或干脆没有），
// spawn('python') 会静默失败，模糊/前台监视助手都起不来。这里按优先级找真实解释器，
// 也可用环境变量 WB_PANEL_PYTHON 显式指定。
let PY_EXE = null;
function resolvePython() {
  if (PY_EXE) return PY_EXE;
  if (process.env.WB_PANEL_PYTHON && fs.existsSync(process.env.WB_PANEL_PYTHON)) return (PY_EXE = process.env.WB_PANEL_PYTHON);
  const cands = [];
  const pushFrom = (base, tail) => {
    try {
      for (const name of fs.readdirSync(base).sort().reverse()) {
        const p = path.join(base, name, tail);
        if (fs.existsSync(p)) cands.push(p);
      }
    } catch (e) {}
  };
  const local = process.env.LOCALAPPDATA || '';
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  pushFrom(path.join(os.homedir(), '.workbuddy', 'binaries', 'python', 'versions'), 'python.exe');
  pushFrom(path.join(local, 'Programs', 'Python'), 'python.exe');
  for (const base of ['C:\\', pf]) {
    try {
      for (const name of fs.readdirSync(base).sort().reverse()) {
        if (/^Python3/i.test(name)) {
          const p = path.join(base, name, 'python.exe');
          if (fs.existsSync(p)) cands.push(p);
        }
      }
    } catch (e) {}
  }
  PY_EXE = cands[0] || 'python';
  return PY_EXE;
}

function scheduleBlurRestart() {
  if (quitting || blurRestartTimer || !fs.existsSync(BLUR_PY)) return;
  blurRestartTimer = setTimeout(() => {
    blurRestartTimer = null;
    if (quitting || blurProc) return;
    log('blur helper restart');
    startBlurHelper();
    // 新助手是空状态：重新绑定 hwnd、恢复当前展开态模糊，并让页面补发一次窗口区域
    const h = winHwnd();
    if (h) {
      blurCmd('hwnd ' + h);
      blurCmd('toolwin ' + h);
      if (expanded) setBlur(true);
      try { if (win && !win.isDestroyed() && win.webContents) win.webContents.send('resend-rgn'); } catch (e) {}
    }
  }, 2000);
}

function startBlurHelper() {
  if (!fs.existsSync(BLUR_PY)) { log('blur helper missing'); return; }
  try {
    blurProc = spawn(resolvePython(), ['-u', BLUR_PY, '--daemon'], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    blurProc.stderr.on('data', (d) => log('blur helper err', String(d).trim().slice(0, 200)));
    blurProc.on('error', (e) => { log('blur helper spawn err', e && e.message); blurProc = null; scheduleBlurRestart(); });
    blurProc.on('exit', (code, signal) => {
      log('blur helper exit code=' + code + ' signal=' + signal);
      blurProc = null;
      scheduleBlurRestart();
    });
  } catch (e) {
    log('blur helper err', e && e.message);
    scheduleBlurRestart();
  }
}

function blurCmd(line) {
  if (blurProc && blurProc.stdin && blurProc.stdin.writable) {
    try { blurProc.stdin.write(line + '\n'); return true; } catch (e) {}
  }
  return false;
}

function winHwnd() {
  if (!win || win.isDestroyed()) return null;
  const buf = win.getNativeWindowHandle();
  return (buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0))).toString();
}

function setBlur(on) {
  const h = winHwnd();
  if (!h) return;
  // 3 = ACCENT_ENABLE_BLURBEHIND（稳定；4 亚克力在 Win10 上拖动时模糊区域不跟随，不用）；0 = 关闭
  blurCmd('blur ' + h + ' ' + (on ? '3' : '0') + ' ' + (on ? '0x44FFFFFF' : '0'));
  if (!on) blurCmd('rgnclear');
  log(on ? 'blur on' : 'blur off');
}

// 页面把卡片/胶囊在窗口内的矩形（DIP，含边框）发来 → 换算成物理像素 → 交给助手设窗口区域。
// 这个区域同时决定两件事：Win10 模糊只画在区域内；区域之外鼠标点击自然穿透到下面的窗口
// （不再用 Electron 的 setIgnoreMouseEvents 转发鼠标，非置顶状态下那套转发不可靠）。
ipcMain.on('rgn', (e, d) => {
  if (!win || win.isDestroyed() || !d || !d.pill) return;
  try {
    const b = win.getBounds();
    const scale = screen.getDisplayMatching(b).scaleFactor || 1;
    const pw = Math.round(b.width * scale);
    const ph = Math.round(b.height * scale);
    const toPx = (r, rad) => {
      const x1 = Math.max(0, Math.floor(r[0] * scale));
      const y1 = Math.max(0, Math.floor(r[1] * scale));
      const x2 = Math.min(pw, Math.ceil(r[2] * scale));
      const y2 = Math.min(ph, Math.ceil(r[3] * scale));
      if (x2 - x1 < 2 || y2 - y1 < 2) return null;
      return [x1, y1, x2, y2, Math.round(rad * scale)];
    };
    const rects = [d.card ? toPx(d.card, 14) : null, toPx(d.pill, 15)].filter(Boolean);
    if (!rects.length) return;
    blurCmd('rgn ' + rects.length + ' ' + rects.map((v) => v.join(' ')).join(' '));
  } catch (err) {}
});

ipcMain.on('rgnclear', () => { blurCmd('rgnclear'); });

ipcMain.on('dbg', (e, m) => log('dbg', String(m).slice(0, 200)));

// ---------- 输入卡死自愈 ----------
// 症状：偶发之后点胶囊只收到 pointerup、收不到 pointerdown（Chromium 输入状态卡死，重载页面/各种软复位都救不回，
// 只有全新进程正常）。页面检测到"没有按下的抬起"就发 deadclick：
// 第 1 次先试软复位（重置鼠标穿透），15 秒内第 2 次就直接重启自己（app.relaunch，位置/状态保留在文件里）。
const RECOVER_FILE = path.join(PANEL_DIR, 'panel-recover.ts');
let deadClickTimes = [];

let quitting = false;
function quitHelpers() {
  quitting = true;
  try { blurCmd('quit'); } catch (e) {}
  try { if (fgProc) fgProc.kill(); } catch (e) {}
}

function recoverRelaunch() {
  try {
    let last = 0;
    try { last = parseInt(fs.readFileSync(RECOVER_FILE, 'utf8'), 10) || 0; } catch (e) {}
    if (Date.now() - last < 60000) { log('recover skipped (recent)'); return; }
    fs.writeFileSync(RECOVER_FILE, String(Date.now()));
  } catch (e) {}
  log('recover: relaunch');
  quitHelpers();
  try { app.relaunch(); } catch (e) {}
  try { app.exit(0); } catch (e) {}
}

ipcMain.on('deadclick', (e, info) => {
  const now = Date.now();
  deadClickTimes = deadClickTimes.filter((t) => now - t < 15000);
  deadClickTimes.push(now);
  let b = '';
  try { b = JSON.stringify(win && win.getBounds()); } catch (err) {}
  log('deadclick', JSON.stringify(info), 'n=' + deadClickTimes.length, 'bgHidden=' + bgHidden, 'expanded=' + expanded, 'bounds=' + b);
  if (deadClickTimes.length >= 2) { recoverRelaunch(); return; }
  // 第一次：软复位 — 重置鼠标穿透状态，看能不能救回来
  try {
    if (win && !win.isDestroyed()) {
      win.setIgnoreMouseEvents(true);
      setTimeout(() => { try { if (win && !win.isDestroyed() && !bgHidden) win.setIgnoreMouseEvents(false); } catch (err) {} }, 120);
    }
  } catch (err) {}
});

// ---------- 只在 WorkBuddy 为前台应用时显示（fgwatch.py 监视前台窗口）----------
// 注意：不能用 win.hide()/win.showInactive() 来隐藏，也不能把窗口挪走再挪回——实测
// 这两种"消失再回来"都会让真实鼠标按下打不进页面（只收到 pointerup，收不到
// pointerdown / click，胶囊点不开）。改用不改变窗口可见性的 win.setOpacity(0)
// 隐藏：窗口始终 shown、位置尺寸不变，输入链路完全不受影响；隐藏期间强制鼠标穿透，
// 显示时让页面重新判定一次 hover，避免隐藏期间残留的 hit 状态导致点不动。
const FG_PY = path.join(PANEL_DIR, 'fgwatch.py');
let fgProc = null;
let fgOn = true;
let winReady = false;
let hidePending = false;
let bgHidden = false;

function setBgHidden(hide) {
  if (!win || win.isDestroyed() || !winReady) return;
  if (hide === bgHidden) return;
  bgHidden = hide;
  if (hide) {
    win.setOpacity(0);
    win.setIgnoreMouseEvents(true); // 隐藏期间完全不接收鼠标
    log('fg hide');
  } else {
    win.setOpacity(1);
    // 不再用 ignoreMouseEvents 转发：窗口区域（SetWindowRgn）之外自然穿透，区域之内直接命中
    win.setIgnoreMouseEvents(false);
    keepOnTop();
    log('fg show');
  }
}

function applyForeground(on) {
  fgOn = on;
  if (!win || win.isDestroyed() || !winReady) return;
  if (on) {
    hidePending = false;
    setBgHidden(false);
    return;
  }
  if (drag) { hidePending = true; return; } // 拖动中先别消失，松手后再处理
  setBgHidden(true);
}

function maybeHideAfterDrag() {
  if (!hidePending || fgOn) return;
  hidePending = false;
  setBgHidden(true);
}

let fgRestartTimer = null;
function scheduleFgRestart() {
  if (quitting || fgRestartTimer) return;
  fgRestartTimer = setTimeout(() => {
    fgRestartTimer = null;
    if (!quitting && !fgProc) { log('fgwatch restart'); startFgWatch(); }
  }, 1500);
}

function startFgWatch() {
  if (!fs.existsSync(FG_PY)) { log('fgwatch missing'); return; }
  try {
    fgProc = spawn(resolvePython(), ['-u', FG_PY, String(process.pid)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let buf = '';
    fgProc.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line === '1') applyForeground(true);
        else if (line.startsWith('0')) {
          log('fg lost:', line.slice(1).trim());
          applyForeground(false);
        }
      }
    });
    fgProc.stderr.on('data', (d) => log('fgwatch err', String(d).trim().slice(0, 300)));
    fgProc.on('error', (e) => { log('fgwatch spawn err', e && e.message); fgProc = null; scheduleFgRestart(); });
    fgProc.on('exit', (code, signal) => {
      log('fgwatch exit code=' + code + ' signal=' + signal);
      fgProc = null;
      scheduleFgRestart();
    });
  } catch (e) {
    log('fgwatch err', e && e.message);
    scheduleFgRestart();
  }
}

// ---------- 保持顶置（z-order 守护）----------
// 遇到 Win+D/显示桌面、睡眠唤醒、其他置顶窗口等，窗口可能还带着 WS_EX_TOPMOST
// 标志却掉出了置顶 z 序（实测：z 序排到普通窗口后面，被别的窗口盖住 = 看起来"消失"）。
// 定时用 blurwin 的 ontop 重新 SetWindowPos(HWND_TOPMOST)，不抢焦点。
function keepOnTop() {
  if (!win || win.isDestroyed() || !winReady) return;
  if (!blurCmd('ontop')) {
    try { win.setAlwaysOnTop(true, 'screen-saver'); } catch (e) {}
  }
}
let keepTopTimer = null;

// ---------- 跟随「WorkBuddy 当前选中的会话」----------
// WorkBuddy 渲染层每 ≈5s 往 ~/.workbuddy/logs/renderer.log 写心跳：
// [perf] [heartbeat] appState {... "currentConversationId":"<uuid>" ...}
// 增量监听这个日志，取出最新的 currentConversationId 给面板当"当前会话"。
const RENDERER_LOG = path.join(os.homedir(), '.workbuddy', 'logs', 'renderer.log');
// 日志行里是 JSON 转义过的：\"currentConversationId\":\"<uuid>\"
const FOCUS_RE = /currentConversationId\\*":\\*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/g;
let focusId = null;
let focusOffset = 0;
let focusCarry = '';

function scanFocus(text) {
  let m, last = null;
  FOCUS_RE.lastIndex = 0;
  while ((m = FOCUS_RE.exec(text))) last = m[1];
  return last;
}

function readFocusFromFile() {
  try {
    const st = fs.statSync(RENDERER_LOG);
    if (st.size < focusOffset) { focusOffset = 0; focusCarry = ''; }
    if (st.size === focusOffset) return;
    const fd = fs.openSync(RENDERER_LOG, 'r');
    const start = Math.max(focusOffset, st.size - 2 * 1024 * 1024);
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    fs.closeSync(fd);
    focusOffset = st.size;
    const text = focusCarry + buf.toString('utf8');
    focusCarry = text.slice(-300);
    const id = scanFocus(text);
    if (id && id !== focusId) {
      focusId = id;
      log('focus change', id);
      if (latestPayload) {
        latestPayload.focus = focusId;
        broadcast(latestPayload);
      }
    }
  } catch (e) {
    log('focus read err', e && e.message);
  }
}

function startFocusWatch() {
  try {
    const st = fs.statSync(RENDERER_LOG);
    focusOffset = Math.max(0, st.size - 300000);
    readFocusFromFile();
    if (!focusId) readFocusFromFile();
    log('focus init', focusId);
  } catch (e) {
    log('focus init err', e && e.message);
  }
  let timer = null;
  try {
    fs.watch(RENDERER_LOG, () => {
      if (timer) return;
      timer = setTimeout(() => { timer = null; readFocusFromFile(); }, 150);
    });
  } catch (e) {
    log('focus watch err', e && e.message);
  }
}

// ---------- 数据 ----------
function collect(state) {
  const list = (state && state.conversations) || [];
  return {
    now: (state && state.server_time) || 0,
    focus: focusId || '',
    convs: list.slice(0, 40).map((c) => ({
      id: c.id,
      t: c.title || '',
      m: c.model || '',
      total: c.total_tokens,
      ctx: c.ctx_used,
      lim: c.ctx_limit,
      rate: c.cache_rate,
      miss: c.miss,
      cr: c.cache_read,
      out: c.output,
      think: c.think,
      rounds: c.rounds,
      steps: c.steps,
      mms: c.model_ms,
      tms: c.tool_ms,
      ttft: c.ttft_avg,
      tps: c.tps,
      lr: c.last_round || null,
      ts: c.last_ts,
      calls: (c.recent || []).slice(-12).reverse().map((x) => ({
        ts: x.ts, ttft: x.ttft, out: x.out, cache: x.cache, dur: x.dur, rid: x.rid || '',
      })),
    })),
  };
}

function broadcast(payload) {
  latestPayload = payload;
  if (win && !win.isDestroyed()) win.webContents.send('state', payload);
}

function startEngine() {
  const engine = require(ENGINE_FILE);
  const initial = engine.start({
    onUpdate: (state) => {
      const payload = collect(state);
      const sig = JSON.stringify(payload.convs);
      if (sig === lastSig) return;
      lastSig = sig;
      broadcast(payload);
    },
  });
  const p0 = collect(initial);
  lastSig = JSON.stringify(p0.convs);
  latestPayload = p0;
}

// ---------- 窗口 ----------
function createWindow() {
  const st = loadState() || defaultState();
  const d = screen.getPrimaryDisplay().workArea;
  st.x = Math.round(clamp(st.x, d.x, d.x + d.width - CW));
  st.y = Math.round(clamp(st.y, d.y, d.y + d.height - CH));

  win = new BrowserWindow({
    x: st.x,
    y: st.y,
    width: CW,
    height: CH,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    focusable: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      backgroundThrottling: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  // 构造时的 125% 缩放取整会让窗口偏大几个像素，这里用 setBounds 校正成精确的折叠尺寸
  win.setBounds({ x: st.x, y: st.y, width: CW, height: CH });
  win.loadFile(path.join(__dirname, 'panel.html'));
  blurCmd('hwnd ' + winHwnd());

  win.webContents.once('did-finish-load', () => {
    if (latestPayload) win.webContents.send('state', latestPayload);
  });
  win.once('ready-to-show', () => {
    winReady = true;
    win.showInactive();
    blurCmd('toolwin ' + winHwnd());
    keepOnTop();
    if (fgOn) win.setIgnoreMouseEvents(false);
    else setBgHidden(true);
  });

  win.on('closed', () => { win = null; });
  win.on('maximize', () => {
    log('win maximize event -> undo');
    try { win.unmaximize(); } catch (e) {}
  });
  win.on('resize', () => {
    if (!win || win.isDestroyed()) return;
    if (Date.now() - selfMoveTs < 150) return;
    const b = win.getBounds();
    const sz = targetSize();
    if (Math.abs(b.width - sz.w) > 2 || Math.abs(b.height - sz.h) > 2) {
      log('external resize', b.width, b.height, '-> restore', sz.w, sz.h);
      restoreBounds();
    }
  });
}

// ---------- IPC ----------
let drag = null;
let expandedH = CARD_MAX + EXPAND_PAD;
let expTop = false;
let expLeft = false;
let selfMoveTs = 0;

// 所有自己发起的 setBounds 都走这里，打上"自己动的"时间戳，避免跟 resize 守护打架
function setWinBounds(x, y, w, h) {
  if (!win || win.isDestroyed()) return;
  selfMoveTs = Date.now();
  win.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(w), height: Math.round(h) });
}

// 外部把窗口改大/改了尺寸（比如 Windows 贴靠/最大化）时，立刻收回既定尺寸并夹回屏幕内
function restoreBounds() {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  const sz = targetSize();
  const wantW = sz.w;
  const wantH = sz.h;
  const wa = workAreaForRect(b.x + b.width / 2, b.y + b.height / 2, 1, 1);
  const nx = clamp(b.x, wa.x, wa.x + wa.width - wantW);
  const ny = clamp(b.y, wa.y, wa.y + wa.height - wantH);
  setWinBounds(nx, ny, wantW, wantH);
  if (!expanded) saveState({ x: Math.round(nx), y: Math.round(ny) });
}

ipcMain.on('drag-start', (e, pr) => {
  if (!win || win.isDestroyed()) return;
  const c = screen.getCursorScreenPoint();
  const b = win.getBounds();
  if (drag) {
    clearInterval(drag.timer);
    if (drag.watch) { try { drag.watch.kill(); } catch (e) {} }
  }
  // 展开状态下拖动：记住胶囊当前的屏幕矩形（之后按光标位移平移它，再重新布局）
  let ps0 = null;
  if (expanded && pr && Number.isFinite(pr.width)) {
    ps0 = pillToScreen(b, pr);
  }
  // 重要：每帧必须连宽高一起给（setBounds），绝不能用 setPosition。
  // 125% 缩放下 setPosition 只改位置、内部会按当前物理宽折算 DIP 再向上取整写回，
  // 每调一次宽高就涨 1px，拖动 1 秒窗口能胖 60px（就是"模糊框越拖越大/浮窗越跑越大"的根源）。
  const sz = targetSize();
  const dw = sz.w;
  const dh = sz.h;
  drag = {
    cx: c.x, cy: c.y, wx: b.x, wy: b.y, ps0: ps0, last: null,
    timer: setInterval(() => {
      if (!win || win.isDestroyed() || !drag) return;
      const p = screen.getCursorScreenPoint();
      selfMoveTs = Date.now();
      if (expanded && drag.ps0) {
        // 展开态拖动：胶囊跟着光标平移，窗口按胶囊的新位置自动重排
        // （靠近顶边就翻成向下展开、贴近边缘时卡片自动缩短，不会跑出屏幕）
        const dx = p.x - drag.cx;
        const dy = p.y - drag.cy;
        const r = layoutFromPill({
          left: drag.ps0.left + dx, top: drag.ps0.top + dy,
          right: drag.ps0.right + dx, bottom: drag.ps0.bottom + dy,
        });
        drag.last = r;
        expandedH = r.h;
        win.setBounds({ x: r.x, y: r.y, width: r.w, height: r.h });
        if (r.top !== expTop || r.left !== expLeft) {
          expTop = r.top; expLeft = r.left;
          if (win.webContents) win.webContents.send('anchor', { top: r.top, left: r.left });
        }
        return;
      }
      win.setBounds({
        x: Math.round(drag.wx + (p.x - drag.cx)),
        y: Math.round(drag.wy + (p.y - drag.cy)),
        width: dw, height: dh,
      });
    }, 16),
    watch: null,
  };
  // 兜底：万一松手事件丢了（光标一瞬间跑出窗口），用 Win32 左键状态判断已经抬起 → 停止跟随
  try {
    const code = "import ctypes,time,sys\nu=ctypes.windll.user32\ntime.sleep(0.12)\nwhile u.GetAsyncKeyState(1)&0x8000: time.sleep(0.02)\nsys.stdout.write('up')";
    const w = spawn(resolvePython(), ['-c', code], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    w.stdout.on('data', () => {
      if (drag) { clearInterval(drag.timer); drag = null; log('drag watch end'); maybeHideAfterDrag(); }
    });
    w.on('error', () => {});
    if (drag) drag.watch = w;
  } catch (e) {}
});

// 给定胶囊在屏幕上的矩形（DIP），算出展开窗口应该摆在哪：向上/向下、向左/向右、卡片多高
function layoutFromPill(ps) {
  const pw = ps.right - ps.left;
  const wa = workAreaForRect(ps.left, ps.top, pw, ps.bottom - ps.top);
  const waBottom = wa.y + wa.height;
  const spaceAbove = ps.top - wa.y;
  const spaceBelow = waBottom - ps.bottom;
  const openUp = spaceAbove >= spaceBelow;
  let cardH = Math.min(CARD_MAX, (openUp ? spaceAbove : spaceBelow) - 16);
  cardH = Math.max(120, Math.round(cardH));
  const H = cardH + EXPAND_PAD;
  const left = (ps.left + pw / 2) < (wa.x + wa.width / 2);

  let nx = left ? ps.left - PAD_LR : ps.right + PAD_LR - EW;
  let ny = openUp ? ps.bottom + PAD_TB - H : ps.top - PAD_TB;
  nx = Math.round(clamp(nx, wa.x, wa.x + wa.width - EW));
  ny = Math.round(clamp(ny, wa.y, wa.y + wa.height - H));
  return { x: nx, y: ny, w: EW, h: H, top: !openUp, left: left, cardH: cardH };
}

// 给定窗口当前位置与胶囊在窗口内的矩形，算出展开后窗口应该摆在哪
function computeExpanded(bounds, pr) {
  return layoutFromPill(pillToScreen(bounds, pr));
}

ipcMain.on('drag-end', (e, pr) => {
  if (!drag) return;
  const dl = drag.last || null;
  clearInterval(drag.timer);
  if (drag.watch) { try { drag.watch.kill(); } catch (err) {} }
  drag = null;
  if (!win || win.isDestroyed()) return;
  if (expanded) {
    const b = win.getBounds();
    if (dl) {
      // 拖动过程中已经按胶囊位置实时重排过了，这里只是把最终位置/尺寸对齐一次
      if (b.x !== dl.x || b.y !== dl.y || Math.abs(b.width - dl.w) > 2 || Math.abs(b.height - dl.h) > 2) {
        setWinBounds(dl.x, dl.y, dl.w, dl.h);
      }
    } else {
      // 兜底：没有布局记录时退回到"夹回屏内"
      const cur = screen.getCursorScreenPoint();
      const wa = screen.getDisplayNearestPoint(cur).workArea;
      const nx = Math.round(clamp(b.x, wa.x, wa.x + wa.width - EW));
      const ny = Math.round(clamp(b.y, wa.y, wa.y + wa.height - expandedH));
      if (Math.abs(b.width - EW) > 2 || Math.abs(b.height - expandedH) > 2 || nx !== b.x || ny !== b.y) {
        setWinBounds(nx, ny, EW, expandedH);
      }
    }
    maybeHideAfterDrag();
    return;
  }
  const b = win.getBounds();
  const cur = screen.getCursorScreenPoint();
  const wa = screen.getDisplayNearestPoint(cur).workArea;
  const nx = Math.round(clamp(b.x, wa.x, wa.x + wa.width - CW));
  const ny = Math.round(clamp(b.y, wa.y, wa.y + wa.height - CH));
  setWinBounds(nx, ny, CW, CH);
  saveState({ x: nx, y: ny });
  maybeHideAfterDrag();
});

ipcMain.handle('expand', (e, payload) => {
  if (!win || win.isDestroyed()) return { ok: false };
  const pr = payload && payload.pill;
  if (!pr) return { ok: false };
  const r = computeExpanded(win.getBounds(), pr);
  expanded = true;
  expandedH = r.h;
  expTop = r.top;
  expLeft = r.left;
  setWinBounds(r.x, r.y, r.w, r.h);
  setBlur(true);
  log('expand', r.top ? 'down' : 'up', r.left ? 'left' : 'right', 'cardH=' + r.cardH, 'bounds=', r.x, r.y, r.w, r.h);
  return { ok: true, top: r.top, left: r.left, cardH: r.cardH };
});

ipcMain.handle('collapse', (e, payload) => {
  if (!win || win.isDestroyed()) return { ok: false };
  log('collapse');
  const b = win.getBounds();
  const pr = payload && payload.pill;
  if (!pr) return { ok: false };
  const ps = pillToScreen(b, pr);
  const wa = workAreaForRect(ps.left, ps.top, pr.width, pr.height);
  let nx = Math.round(clamp(ps.right + 6 - CW, wa.x, wa.x + wa.width - CW));
  let ny = Math.round(clamp(ps.bottom + 6 - CH, wa.y, wa.y + wa.height - CH));
  expanded = false;
  setWinBounds(nx, ny, CW, CH);
  setBlur(false);
  saveState({ x: nx, y: ny });
  return { ok: true };
});

function resetPos() {
  if (!win || win.isDestroyed()) return;
  log('reset-pos');
  const d = screen.getPrimaryDisplay().workArea;
  const st = defaultState();
  st.x = Math.round(clamp(st.x, d.x, d.x + d.width - CW));
  st.y = Math.round(clamp(st.y, d.y, d.y + d.height - CH));
  const wasExpanded = expanded;
  expanded = false;
  setWinBounds(st.x, st.y, CW, CH);
  // 折叠态复位时不要再 rgnclear：会把胶囊的窗口区域清掉，而页面因矩形签名没变不会再补发
  if (wasExpanded) setBlur(false);
  saveState(st);
  win.webContents.send('anchor', { reset: true });
}

ipcMain.on('reset-pos', resetPos);

ipcMain.on('menu', () => {
  if (!win || win.isDestroyed()) return;
  const menu = Menu.buildFromTemplate([
    { label: '复位位置', click: resetPos },
    { type: 'separator' },
    { label: '退出面板', click: () => app.quit() },
  ]);
  menu.popup({ window: win });
});

// ---------- 生命周期 ----------
app.whenReady().then(() => {
  log('app ready');
  startFocusWatch();
  try {
    startEngine();
    log('engine started, convs=', latestPayload ? latestPayload.convs.length : -1);
  } catch (err) {
    log('[engine 启动失败]', err && (err.stack || err.message));
  }
  log('python', resolvePython());
  startBlurHelper();
  createWindow();
  log('window created', JSON.stringify(win.getBounds()));
  startFgWatch();
  keepTopTimer = setInterval(keepOnTop, 8000);
});

app.on('will-quit', () => {
  quitHelpers();
});

app.on('window-all-closed', () => { app.quit(); });
