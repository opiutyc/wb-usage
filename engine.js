'use strict';
/**
 * WorkBuddy 用量聚合引擎（事件驱动版）
 * ---------------------------------------------------------------
 * 只监听 ~/.workbuddy/logs/<日期>/ 下的会话日志文件（文件名形如
 *   2026-12-14-20-28-42__<32位hash>.log
 * ），收到 fs.watch 事件后 debounce 80ms 再增量解析，数据有变化才回调。
 * 另每 30s 做一次全量对齐，防止 Windows fs.watch 偶发漏事件。
 * 不轮询、不起 HTTP 服务、不写任何文件。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const LOG_ROOT = process.env.WB_LOG_ROOT || path.join(os.homedir(), '.workbuddy', 'logs');
const DB_PATH = process.env.WB_DB || path.join(os.homedir(), '.workbuddy', 'workbuddy.db');
const SESSION_RE = /^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}__[0-9a-f]{32}\.log$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TS_RE = /^\[(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})\]/;
const SKIP_MODELS = { 'wb-lite': 1, 'wb-lite-pro': 1 };
const DEBOUNCE_MS = 80;
const ALIGN_MS = 30000;

let DatabaseSync = null;
try {
  DatabaseSync = require('node:sqlite').DatabaseSync;
} catch (e) {}

const convs = new Map();
const tails = new Map();
const dirty = new Set();
let titles = {};
let titlesAt = 0;
let onUpdate = null;
let debounceTimer = null;
let started = false;

// ---------- 标题（只读数据库） ----------
function loadTitles(force) {
  if (!force && Date.now() - titlesAt < ALIGN_MS) return false;
  titlesAt = Date.now();
  if (!DatabaseSync) return false;
  let db = null;
  try {
    db = new DatabaseSync(DB_PATH, { readOnly: true });
    const rows = db.prepare("select id, coalesce(custom_title, title, '') as t from sessions").all();
    const next = {};
    for (const r of rows) next[r.id] = r.t || '';
    const changed = JSON.stringify(next) !== JSON.stringify(titles);
    titles = next;
    return changed;
  } catch (e) {
    return false;
  } finally {
    if (db) {
      try { db.close(); } catch (e) {}
    }
  }
}

// ---------- 聚合状态 ----------
function newConv(id) {
  return {
    id: id,
    model: '',
    last_ts: 0,
    calls: 0,
    input: 0,
    cache_read: 0,
    cache_write: 0,
    miss: 0,
    output: 0,
    think: 0,
    model_ms: 0,
    ttft_sum: 0,
    ttft_n: 0,
    tools: 0,
    tool_ms: 0,
    reqs: new Set(),
    ctx: 0,
    recent: [],
    pending: null,
    lastComplete: null,
  };
}

function finalizeRound(p) {
  if (!p) return null;
  const gen = Math.max(0, p.dur - p.ttftSum);
  return {
    ttft: p.ttftN ? p.ttftSum / p.ttftN : 0,
    tps: gen > 300 ? p.out / (gen / 1000) : 0,
    dur: p.dur,
    out: p.out,
    cache: p.cache,
    n: p.n,
  };
}

function getConv(cid) {
  let c = convs.get(cid);
  if (!c) {
    c = newConv(cid);
    convs.set(cid, c);
  }
  return c;
}

function parseTs(line) {
  const m = TS_RE.exec(line);
  if (!m) return 0;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]).getTime() / 1000;
}

function handleModelCall(d, ts) {
  const model = d.model || '';
  if (SKIP_MODELS[model]) return false;
  const cid = d.conversation_id || '';
  if (!cid) return false;
  const c = getConv(cid);
  if (model) c.model = model;

  const inp = +d.input_tokens || 0;
  const out = +d.output_tokens || 0;
  const cr = +d.cached_read_tokens || 0;
  const cw = +d.cached_write_tokens || 0;
  const dur = +d.duration_ms || 0;
  const ttft = +d.time_to_first_token_ms || 0;
  const step = +d.step || 0;
  const rid = d.conversation_request_id || '';

  c.calls += 1;
  c.input += inp;
  c.cache_read += cr;
  c.cache_write += cw;
  c.miss += Math.max(0, inp - cr);
  c.output += out;
  c.model_ms += dur;
  if (ttft > 0) {
    c.ttft_sum += ttft;
    c.ttft_n += 1;
  }
  if (rid) c.reqs.add(rid);
  if (inp) c.ctx = inp;
  if (ts > c.last_ts) c.last_ts = ts;

  // 「最新一轮」按 conversation_request_id 归组，整轮结束（finish 不是 tool_calls）才结算
  const fin = d.finish_reason || '';
  if (rid) {
    if (!c.pending || c.pending.rid !== rid) {
      if (c.pending) c.lastComplete = finalizeRound(c.pending);
      c.pending = { rid: rid, out: 0, cache: 0, dur: 0, ttftSum: 0, ttftN: 0, n: 0 };
    }
    const p = c.pending;
    p.out += out;
    p.cache += cr;
    p.dur += dur;
    if (ttft > 0) {
      p.ttftSum += ttft;
      p.ttftN += 1;
    }
    p.n += 1;
    if (fin && fin !== 'tool_calls') {
      c.lastComplete = finalizeRound(p);
      c.pending = null;
    }
  }

  c.recent.push({
    ts: ts,
    model: model,
    ttft: ttft,
    out: out,
    cache: cr,
    miss: Math.max(0, inp - cr),
    dur: dur,
    rid: rid,
    finish: d.finish_reason || '',
    step: step,
  });
  if (c.recent.length > 60) c.recent = c.recent.slice(-60);
  return true;
}

function handleToolCall(d, ts) {
  const cid = d.conversation_id || '';
  if (!cid) return false;
  const c = getConv(cid);
  c.tools += 1;
  c.tool_ms += +d.duration_ms || 0;
  if (ts > c.last_ts) c.last_ts = ts;
  return true;
}

function parseLine(line) {
  if (line.length < 20 || line.indexOf('{') < 0) return false;
  const i = line.indexOf('{');
  let d;
  try {
    d = JSON.parse(line.slice(i));
  } catch (e) {
    return false;
  }
  if (!d || typeof d !== 'object') return false;
  const en = d.event_name;
  const ts = parseTs(line);
  if (en === 'agent.model_call.completed') return handleModelCall(d, ts);
  if (en === 'tool.call.completed') return handleToolCall(d, ts);
  return false;
}

// ---------- 文件增量读取 ----------
class FileTail {
  constructor(p) {
    this.path = p;
    this.offset = 0;
    this.buf = '';
  }
  readNew() {
    let size = 0;
    try {
      size = fs.statSync(this.path).size;
    } catch (e) {
      return [];
    }
    if (size < this.offset) {
      this.offset = 0;
      this.buf = '';
    }
    if (size === this.offset) return [];
    let chunk = null;
    try {
      const len = size - this.offset;
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(this.path, 'r');
      try {
        fs.readSync(fd, buf, 0, len, this.offset);
      } finally {
        fs.closeSync(fd);
      }
      this.offset = size;
      chunk = buf.toString('utf8');
    } catch (e) {
      return [];
    }
    const text = this.buf + chunk;
    const lines = text.split('\n');
    this.buf = lines.pop();
    return lines;
  }
}

function readFile(p) {
  let tail = tails.get(p);
  if (!tail) {
    tail = new FileTail(p);
    tails.set(p, tail);
  }
  const lines = tail.readNew();
  let changed = false;
  for (const line of lines) {
    if (parseLine(line)) changed = true;
  }
  return changed;
}

function isSessionFile(p) {
  const b = path.basename(p);
  const d = path.basename(path.dirname(p));
  return SESSION_RE.test(b) && DATE_RE.test(d);
}

function flush() {
  let changed = false;
  for (const p of dirty) {
    if (!isSessionFile(p)) continue;
    if (readFile(p)) changed = true;
  }
  dirty.clear();
  if (loadTitles(false)) changed = true;
  if (changed && onUpdate) onUpdate(getState());
}

function schedule() {
  if (debounceTimer) return;
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    flush();
  }, DEBOUNCE_MS);
}

function alignAll() {
  if (debounceTimer) return;
  let changed = false;
  let dirs = [];
  try {
    dirs = fs.readdirSync(LOG_ROOT);
  } catch (e) {
    return;
  }
  for (const d of dirs) {
    if (!DATE_RE.test(d)) continue;
    let files = [];
    try {
      files = fs.readdirSync(path.join(LOG_ROOT, d));
    } catch (e) {
      continue;
    }
    for (const f of files) {
      if (!SESSION_RE.test(f)) continue;
      if (readFile(path.join(LOG_ROOT, d, f))) changed = true;
    }
  }
  if (loadTitles(false)) changed = true;
  if (changed && onUpdate) onUpdate(getState());
}

// ---------- 对外状态 ----------
function getState() {
  const list = [];
  for (const c of convs.values()) {
    if (!c.calls) continue;
    const inp = c.input;
    const cr = c.cache_read;
    const cacheRate = inp ? (cr / inp) * 100 : 0;
    const gen = Math.max(0, c.model_ms - c.ttft_sum);
    const tps = gen > 500 ? c.output / (gen / 1000) : 0;
    const ttft = c.ttft_n ? c.ttft_sum / c.ttft_n : 0;
    list.push({
      id: c.id,
      title: titles[c.id] || '',
      model: c.model,
      last_ts: c.last_ts,
      total_tokens: c.miss + c.cache_read + c.output,
      ctx_used: c.ctx,
      ctx_limit: 1000000,
      cache_rate: Math.round(cacheRate * 100) / 100,
      miss: c.miss,
      cache_read: c.cache_read,
      cache_write: c.cache_write,
      output: c.output,
      think: c.think,
      rounds: c.reqs.size,
      steps: c.calls,
      model_ms: c.model_ms,
      tool_ms: c.tool_ms,
      tools: c.tools,
      ttft_avg: Math.round(ttft),
      tps: Math.round(tps),
      // 实时版：进行中的一轮实时显示；没有进行中的就显示最近完成的
      last_round: c.pending ? finalizeRound(c.pending) : c.lastComplete,
      recent: c.recent.slice(-24),
    });
  }
  list.sort((a, b) => b.last_ts - a.last_ts);
  return { conversations: list, server_time: Date.now() / 1000 };
}

function start(options) {
  onUpdate = options && options.onUpdate;
  if (started) return getState();
  started = true;
  loadTitles(true);
  alignAll();

  try {
    const w = fs.watch(LOG_ROOT, { recursive: true }, (ev, filename) => {
      if (!filename) return;
      const p = path.join(LOG_ROOT, filename);
      if (!isSessionFile(p)) return;
      dirty.add(p);
      schedule();
    });
    w.on('error', (e) => {
      console.log('[wb-panel] watch error:', e && e.message);
    });
  } catch (e) {
    console.log('[wb-panel] fs.watch 不可用，退化为 30s 对齐:', e && e.message);
  }

  setInterval(alignAll, ALIGN_MS);
  return getState();
}

module.exports = { start: start, getState: getState };
