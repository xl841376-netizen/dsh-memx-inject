/**
 * memx-inject —— 每轮第一步自动把 memx 的记忆候选推给模型。
 *
 * 机制：监听 agent/pre-step，用当前消息 + 会话历史向 memcand（本地向量，零 API）
 * 查询候选，命中就拼成一条 user 消息插到这一步的消息里。
 * 任何异常/超时都原样放行（fail-open），绝不影响正常对话。
 */
import { spawn } from 'node:child_process';
import { applyV2 } from './v2/index.js';

export const name = 'memx-inject';
// 服务名是 agentLoop（dsh-agent-loop: super(ctx,"agentLoop")）；
// 之前写 'agent' → 插件永远 pending（日志 waiting for service: agent）。
export const inject = ['agentLoop'];

// 候选服务 CLI：须实现 `cand_cli <query> <k>` 并输出 {memory:[{id,t,v,snip?}], pinned:[{id,t}]}
// 默认值是本机路径，部署时用 config.cli 覆盖。
const DEFAULT_CLI = '/opt/dsh-mcp/cand_cli.py';

// 默认只把这些环境变量传给候选 CLI；其余（包括 API key）不继承。
const DEFAULT_ENV_ALLOW = Object.freeze([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TZ',
  'LANG', 'LC_ALL', 'LC_CTYPE',
  'TMPDIR', 'TMP', 'TEMP',
  'PYTHONPATH', 'PYTHONIOENCODING', 'PYTHONUTF8', 'VIRTUAL_ENV',
  'XDG_RUNTIME_DIR',
]);

const MAX_TITLE_CHARS = 160;
const MAX_SNIPPET_CHARS = 320;
const MAX_EVIDENCE_CHARS = 32;
const MAX_ID_CHARS = 128;
const MAX_TRACKED_SESSIONS = 200;
const MAX_QUERY_CHARS = 1400;
const MAX_BASE_CHARS = 600;
const MAX_ASSIST_CHARS = 400;
const MAX_ANCHOR_CHARS = 300;
const MAX_STDERR_CHARS = 2000;
const MAX_LOG_STDERR_CHARS = 500;

function sanitizeInline(value, maxChars) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    // 防止候选文本伪造/闭合我们自己的注入块。
    .replace(/<\s*\/?\s*memory-candidates\s*>/gi, '[memory-candidates]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

function scoreOf(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function idOf(item) {
  if (item === null || item === undefined) return '';
  const id = item.id;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : '';
}

function childEnv(config) {
  if (config.inheritEnv === true) return process.env;
  const allow = Array.isArray(config.passEnv)
    ? config.passEnv.filter((name) => typeof name === 'string' && name.length > 0)
    : DEFAULT_ENV_ALLOW;
  const env = {};
  for (const name of allow) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  // MEMX_* 默认透传（例如后端自己的模型路径/开关）。
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith('MEMX_') && env[name] === undefined) env[name] = value;
  }
  return env;
}

/** 可见的 Session surface 节点（只关心最近 from 之后的部分）。 */
function recentSurface(session, from) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes)) return null;
  const visible = new Set();
  for (let i = nodes.length - 1; i >= 0; i--) {
    const seq = nodes[i];
    if (typeof seq !== 'number' || seq < from) break;
    visible.add(seq);
  }
  return visible;
}

/**
 * pre-step 的 payload.messages 只有本轮认领的新消息，不含会话历史。
 * 这里从 Session 读取最近事件，补出上一轮的 assistant 结论与真人消息。
 */
async function readRecentHistory(agent, maxEvents, log) {
  const session = agent?.session;
  if (!session || typeof session.readEvents !== 'function') return [];
  try {
    const end = Number.isSafeInteger(session.seq) ? session.seq : undefined;
    const from = end === undefined ? 0 : Math.max(0, end - maxEvents);
    const events = await session.readEvents(from);
    if (!Array.isArray(events)) return [];
    const visible = recentSurface(session, from);
    const messages = [];
    for (const event of events) {
      if (!event || typeof event.seq !== 'number') continue;
      if (visible !== null && !visible.has(event.seq)) continue;
      if (event.type === 'user/message' && event.data) messages.push(event.data);
      else if (event.type === 'assistant/message' && event.data?.message) messages.push(event.data.message);
    }
    return messages;
  } catch (e) {
    log?.('read history failed:', e?.message ?? String(e));
    return [];
  }
}

function runCandidates(text, k, options) {
  const { cli, timeoutMs, signal, queryTransport, env, maxOutputBytes, log } = options;
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    let child;
    const chunks = [];
    let bytes = 0;
    let stderr = '';
    const wantStderr = typeof log === 'function';
    const failure = (reason) => {
      const detail = stderr.trim().slice(0, MAX_LOG_STDERR_CHARS);
      log?.(reason + (detail ? ` stderr=${JSON.stringify(detail)}` : ''));
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      try { child?.kill('SIGKILL'); } catch {}
      resolve(value);
    };
    const onAbort = () => {
      failure('candidate CLI aborted');
      finish(null);
    };
    if (signal?.aborted) { resolve(null); return; }
    try {
      const viaStdin = queryTransport === 'stdin';
      // argv 模式是老协议；stdin 模式把 query 从命令行挪走，k 仍走 argv。
      child = spawn(cli, viaStdin ? [String(k)] : [text, String(k)], {
        stdio: [viaStdin ? 'pipe' : 'ignore', 'pipe', wantStderr ? 'pipe' : 'ignore'],
        env,
        windowsHide: true,
      });
    } catch (e) {
      failure('candidate CLI spawn failed: ' + (e?.message ?? String(e)));
      resolve(null);
      return;
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (wantStderr) {
      child.stderr.on('data', (d) => {
        if (stderr.length < MAX_STDERR_CHARS) stderr += d.toString();
      });
    }
    if (queryTransport === 'stdin') {
      child.stdin.on('error', () => {});
      child.stdin.end(text);
    }
    timer = setTimeout(() => {
      failure(`candidate CLI timed out after ${timeoutMs}ms`);
      finish(null);
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      if (settled) return;
      bytes += d.length;
      if (maxOutputBytes > 0 && bytes > maxOutputBytes) {
        failure(`candidate CLI stdout exceeded ${maxOutputBytes} bytes`);
        finish(null);
        return;
      }
      chunks.push(d);
    });
    child.on('error', (e) => {
      if (settled) return;
      failure('candidate CLI spawn failed: ' + (e?.message ?? String(e)));
      finish(null);
    });
    child.on('close', (code, closeSignal) => {
      if (settled) return;
      // 非零退出视为失败；不能把半截/失败输出当成候选。
      if (code !== 0) {
        failure(`candidate CLI failed (${code !== null ? `code ${code}` : `signal ${closeSignal ?? 'unknown'}`})`);
        finish(null);
        return;
      }
      try {
        // 先拼 Buffer 再整体解码，避免多字节 UTF-8 被 chunk 边界切断。
        finish(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        failure('candidate CLI returned invalid JSON: ' + (e?.message ?? String(e)));
        finish(null);
      }
    });
  });
}

export function apply(ctx, config = {}) {
  const mode = typeof config.mode === 'string'
    ? config.mode
    : (config.serviceUrl || config.serviceSocket || config.service ? 'v2' : 'legacy');
  if (mode === 'v2') {
    applyV2(ctx, config);
    return;
  }
  const enabled = config.enabled !== false;
  // 2026-11-09：topK 2→10。旧值让 memcand 已算好的同族条目在最后一层被砍掉
  // （实测 npu 族前 12 条分数连续 0.682→0.539，全是有用的）。真正决定"推几条"
  // 的是 memcand 里的自适应断崖截断，这里只做上限兜底。
  const cli = config.cli || process.env.MEMX_CAND_CLI || DEFAULT_CLI;
  const topK = config.topK ?? 10;
  const timeoutMs = config.timeoutMs ?? 6000;
  const minScore = config.minScore ?? 0.42;
  const strongScore = config.strongScore ?? 0.45;
  const maxChars = config.maxChars ?? 1600;  // 加了块级 snippet 行，正文上限放宽
  const minMargin = config.minMargin ?? 0.005;
  const queryTransport = config.queryTransport === 'stdin' ? 'stdin' : 'argv';
  const maxOutputBytes = config.maxOutputBytes ?? 512 * 1024;
  const historyEvents = config.historyEvents ?? 400;
  const maxSeenPerSession = config.maxSeenPerSession ?? 2000;
  const debug = config.debug === true || Boolean(process.env.MEMX_DEBUG);
  const log = debug ? (...args) => console.error('[memx-inject]', ...args) : undefined;
  const env = childEnv(config);

  // 每个会话推过哪些条目：推过的不再重复，避免“我知道的事还来提醒我”。
  // Map 按 LRU 限制会话数，Set 限制条目数，防止长驻进程里无限增长。
  // 状态里同时记录上次看到的 surface replaceGeneration：compaction 重写 surface
  // 后只保留仍然可见的已推 id，被替换掉的记忆之后可以再次推送。
  const pushed = new Map();
  const commitState = (sid, state) => {
    if (pushed.has(sid)) pushed.delete(sid);
    pushed.set(sid, state);
    while (pushed.size > MAX_TRACKED_SESSIONS) {
      const oldest = pushed.keys().next().value;
      if (oldest === sid) break;
      pushed.delete(oldest);
    }
  };
  const remember = (seen, id) => {
    if (seen.has(id)) return;
    seen.add(id);
    while (seen.size > maxSeenPerSession) {
      const oldest = seen.values().next().value;
      seen.delete(oldest);
    }
  };

  ctx.effect(() => {
    const off = ctx.on('agent/pre-step', async (payload, next) => {
      const base = await next();
      if (!enabled || !base || base.kind !== 'enter') return base;
      if (payload.step !== 1) return base;
      if (payload.signal?.aborted) return base;
      try {
        // 只用「最近一条/两条真人消息」+ 上一条 assistant 结论做查询向量。
        // 旧实现只读 payload.messages（本轮新消息），既看不到历史也永远看不到
        // assistant；历史必须从 Session 事件里读。
        const claimed = payload.messages || [];
        const history = await readRecentHistory(payload.agent, historyEvents, log);
        const knownIds = new Set(history.map(idOf).filter(Boolean));
        const msgs = [...history, ...claimed.filter((m) => !knownIds.has(idOf(m)))];
        const human = msgs.filter((m) => m.role === 'user' && (!m.source || m.source.kind === 'user'));
        const textOf = (m) => (typeof m.content === 'string' ? m.content
          : (m.content || []).map((c) => c.text || '').join(''));
        const textBaseFull = (human.length ? human.slice(-2) : msgs.slice(-2))
          .map(textOf).join('\n').trim();
        // 用户常只回「要」「继续」，单靠人类消息 query 几乎没有信息量。
        // 补两样：最近一条有文本的 assistant 回复的结论段（尾部 400 字）+ 路径/
        // 长标识符锚点（setup_input_layout、/root/npu_test/re 这类），让这种轮次
        // 也能命中。最后一条 assistant 可能是纯 tool-call（无文本），要跳过。
        const lastAssistFull = msgs.filter((m) => m.role === 'assistant')
          .map(textOf).map((text) => text.trim()).filter(Boolean).slice(-1)[0] || '';
        const anchorRe = /(?:\/(?:root|opt|var|etc|usr|home)\/[\w./-]+|[A-Za-z_]\w{8,})/g;
        const anchors = [...new Set(((textBaseFull + ' ' + lastAssistFull).match(anchorRe)) || [])]
          .slice(0, 12).join(' ').slice(0, MAX_ANCHOR_CHARS);
        // 各段分别限长，锚点不再排在最后被统一的截断丢掉。
        const text = [
          textBaseFull.slice(-MAX_BASE_CHARS),
          lastAssistFull.slice(-MAX_ASSIST_CHARS),
          anchors,
        ].filter(Boolean).join('\n').slice(0, MAX_QUERY_CHARS);
        if (text.length < 4) return base;
        const session = payload.agent?.session;
        const generation = typeof session?.surface?.replaceGeneration === 'number'
          ? session.surface.replaceGeneration : undefined;
        const sid = idOf({ id: session?.id }) || 'default';
        // 从历史里仍可见的 memory-candidates 消息恢复已推 id（source.ids），
        // 这样 DSH 重启/插件重载后不会把同一批候选再推一次。
        const visibleIds = new Set();
        for (const m of msgs) {
          if (m?.source?.kind !== 'memory-candidates' || !Array.isArray(m.source.ids)) continue;
          for (const raw of m.source.ids) {
            const id = typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '';
            if (id) visibleIds.add(id);
          }
        }
        const state = pushed.get(sid);
        let seen;
        if (!state) {
          seen = new Set(visibleIds);
        } else if (state.generation !== generation) {
          // surface 被重写（compaction/rewind）：只保留仍然可见的已推 id，
          // 被替换掉的记忆之后可以重新推送。
          log?.(`surface replaced for ${sid}; rebuilding dedupe set`);
          seen = new Set(visibleIds);
        } else {
          seen = state.seen;
          for (const id of visibleIds) remember(seen, id);
        }
        const res = await runCandidates(text, topK + 2, {
          cli, timeoutMs, signal: payload.signal, queryTransport, env, maxOutputBytes, log,
        });
        if (payload.signal?.aborted) return base;
        const mem = Array.isArray(res?.memory) ? res.memory : [];
        // pinned：记忆里带 `> pin:` 且关键词命中 → 无条件推送，绕过分数/名次/去重
        const pins = (Array.isArray(res?.pinned) ? res.pinned : [])
          .filter((p) => { const id = idOf(p); return id.length > 0 && !text.includes(id); });
        // 候选必须：id 可用、分数够高、和当前消息里已提到的不重复、以前没推过
        const fresh = mem
          .filter((m) => {
            const id = idOf(m);
            return id.length > 0
              && scoreOf(m.v) >= minScore
              && !seen.has(id)
              && !text.includes(id);
          })
          .sort((a, b) => scoreOf(b.v) - scoreOf(a.v));
        // 名次要区分度：top1 与 top2 差距太小时说明语义不聚焦，不打扰；
        // 但 top1 本身够强（>= strongScore）时放行 —— 内核/驱动类问题常是
        // 三五条同分条目挤在一起，旧逻辑在这里静默不推，正好漏掉仓库地图。
        const margin = fresh.length >= 2 ? (scoreOf(fresh[0].v) - scoreOf(fresh[1].v)) : 1;
        const confident = fresh.length > 0 && scoreOf(fresh[0].v) >= strongScore;
        // 只有 1 条命中时没有“名次”可比，要求它本身够强，否则就是弱噪声
        const ok = fresh.length === 1 ? confident : (margin >= minMargin || confident);
        const hits = (fresh.length && ok) ? fresh.slice(0, topK) : [];
        log?.('query', text.length, 'chars; memory', mem.length, 'pinned', pins.length, 'hits', hits.length);
        if (!hits.length && !pins.length) return base;
        // 状态标记只用 1 个 ASCII 字符（! 已证伪 / ? 存疑），图例只在真出现时加一次
        const marks = { refuted: '!', uncertain: '?', set: '!' };
        const omarks = { success: '+', failure: '×' };
        const hasOwn = (obj, key) => typeof key === 'string' && Object.hasOwn(obj, key);
        const pinLines = pins.map((p) => {
          const id = idOf(p);
          return { hit: null, id, line: `- ★[${sanitizeInline(id, MAX_ID_CHARS)}] ${sanitizeInline(p.t, MAX_TITLE_CHARS)}` };
        });
        const hitLines = hits.map((m) => {
          const id = idOf(m);
          const st = hasOwn(marks, m.s) ? marks[m.s] : '';
          const oc = hasOwn(omarks, m.o) ? omarks[m.o] : '';
          const tag = (st + oc) ? st + oc + ' ' : '';
          const ev = m.e ? ` e=${sanitizeInline(m.e, MAX_EVIDENCE_CHARS)}` : '';
          const head = `- ${tag}[${sanitizeInline(id, MAX_ID_CHARS)}] ${sanitizeInline(m.t, MAX_TITLE_CHARS)} (v=${scoreOf(m.v)}${ev})`;
          // 块级定位：只给"这段在回答什么"，不再让我去读整条 1900 字。
          // 空 snip 不占行（短条目或首行是残句时宁可省略）。
          const line = m.snip ? `${head}\n    › ${sanitizeInline(m.snip, MAX_SNIPPET_CHARS)}` : head;
          return { hit: m, id, line };
        });
        const needLegend = pins.length > 0 || hits.some((m) => hasOwn(marks, m.s) || hasOwn(omarks, m.o));
        const legend = needLegend
          ? '（★=本地事实/长期约定；+ 已验证有效；× 失败原因别重走；! 已证伪；? 待复核；e=证据累计）'
          : '';
        // 按条目整行累积，超预算就停 —— 旧的 body.slice(0,maxChars) 会把最后一条
        // 切成半行（实测截在 "- [41-crux-firmware-services] firmware s"）。
        const open = `<memory-candidates>memx 自动推送，非用户输入${legend}\n`;
        const close = '</memory-candidates>';
        let body = open;
        const includedHits = [];
        const includedIds = [];
        let includedCount = 0;
        for (const entry of [...pinLines, ...hitLines]) {
          if ((body.length + entry.line.length + close.length) > maxChars) break;
          body += entry.line + '\n';
          includedCount += 1;
          if (entry.hit) {
            includedHits.push(entry);
            includedIds.push(entry.id);
          }
        }
        // 一条都放不下时宁可不注入，也不发一个只有空壳的块。
        if (includedCount === 0) return base;
        body += close;
        for (const entry of includedHits) remember(seen, entry.id);
        commitState(sid, { seen, generation });
        // 注意：source.kind 绝不能是 'user'。客户端把 source.kind !== 'user' 的
        // 注入消息归成 context 节点（当前 DSH 0.3.0-rc.3 会以可折叠的 context
        // 行显示；更早版本可能隐藏它），不要把它当成真正的人类输入。
        const msg = {
          id: `memc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
          role: 'user',
          content: [{ type: 'text', text: body.slice(0, maxChars) }],
          source: {
            kind: 'memory-candidates',
            form: 'notice',
            summary: `memx: ${includedHits.length} 条候选${includedCount > includedHits.length ? ` + ${includedCount - includedHits.length} pinned` : ''}`,
            // 供下次 pre-step 从历史恢复去重状态；只记命中过（非 pinned）的 id。
            ids: includedIds,
          },
        };
        // 注入位置决定缓存命中率（2026-11-09 大修）：
        // 官方硬盘缓存规则是「从第 0 个 token 开始相同」才算重复，命中 0.02 元/M、
        // 未命中 1 元/M（差 50 倍）。旧代码 `[msg, ...base.messages]` 把每轮都变的
        // 候选塞到最前面 → 第 0 个 token 就变 → 整个前缀缓存全废，等于每轮按 1 元计。
        // 改为插在「最新一条真人消息之前」：系统+工具+历史前缀稳定，只有末尾新增
        // 几百 token 未命中；下一轮的前缀又包含这条，继续命中。
        const arr = base.messages || [];
        let at = arr.length;
        for (let i = arr.length - 1; i >= 0; i--) {
          const m2 = arr[i];
          if (m2 && m2.role === 'user' && (!m2.source || m2.source.kind === 'user')) { at = i; break; }
        }
        return { ...base, messages: [...arr.slice(0, at), msg, ...arr.slice(at)] };
      } catch (e) {
        log?.('hook error:', e?.message ?? String(e));
        return base;
      }
    });
    return () => { try { off(); } catch {} };
  }, 'memx-inject lifecycle');
}
