// ==UserScript==
// @name         微博主页采集器
// @name:en      Weibo Profile Collector
// @namespace    https://github.com/lijkop/xxs-userscript-engineer
// @version      1.0.3
// @description  采集微博用户主页的公开微博：正文、发布时间、互动数、原文链接与图片地址；可手动滚动或低速自动滚动，自动去重后导出 JSON / CSV / Markdown。
// @description:zh-CN 采集微博用户主页的公开微博：正文、发布时间、互动数、原文链接与图片地址；可手动滚动或低速自动滚动，自动去重后导出 JSON / CSV / Markdown。
// @description:en Collect public posts from a Weibo profile: text, time, interaction counts, permalinks and image URLs. Collect while you scroll or with slow auto-scroll, de-duplicate and export JSON / CSV / Markdown.
// @author       小小薯 (XXS)
// @homepage     https://github.com/lijkop/xxs-userscript-engineer
// @supportURL   https://github.com/lijkop/xxs-userscript-engineer/issues
// @updateURL    https://raw.githubusercontent.com/lijkop/xxs-userscript-engineer/main/scripts/weibo-profile-collector.user.js
// @downloadURL  https://raw.githubusercontent.com/lijkop/xxs-userscript-engineer/main/scripts/weibo-profile-collector.user.js
// @match        https://weibo.com/u/*
// @match        https://www.weibo.com/u/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_setClipboard
// @license      MIT
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * 安全边界（不要在未确认的情况下改动）
 * - 只读取当前页面已经渲染的 DOM，不调用微博接口、不发 fetch/XHR。
 * - 只滚动页面，不点击、不点赞、不转发、不关注、不发送任何内容。
 * - 自动滚动默认关闭；开启后强制最低 3 秒间隔，并带随机抖动与阶段性休息。
 * - 每次运行都有目标条数与最多滚动屏数双重上限，随时可暂停。
 */
(function () {
  "use strict";

  /* ============================================================
   * 1. 常量与选择器
   * 微博新版信息流是 Vue 虚拟列表，类名带哈希但保留语义词：
   *   .vue-recycle-scroller__item-view / article[class*="_wrap_"]
   * 选择器取自本项目 weibo-content-blocker.user.js 的现有实现。
   * ============================================================ */

  const SEL = {
    scrollerItem: ".vue-recycle-scroller__item-view, .wbpro-scroller-item",
    article: 'article[class*="_wrap_"], div[action-type="feed_list_item"], .WB_feed .WB_cardwrap',
    text: '[class*="_wbtext_"]',
    name: '[class*="_name_"] span',
    source: '[class*="_source_"]',
    footer: 'footer, [class*="_footer_"], [class*="_interaction_"], .WB_footer, .WB_handle',
  };

  const DEFAULTS = {
    target: 100,
    autoScroll: false, // 默认不自动滚：你手动滑，脚本持续收集
    intervalSec: 5, // 自动滚动基础间隔（秒），最低强制 3 秒
    maxScreens: 30, // 自动滚动最多滚多少屏
    expandLong: true, // 长微博自动点「展开」补全正文
  };

  const STORE_KEY = "weibo_profile_collector_settings_v1";
  const MIN_INTERVAL_SEC = 3;

  /* ============================================================
   * 2. 工具函数
   * ============================================================ */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** 把节点渲染成纯文本：<br> 还原换行，图片取 alt（微博表情） */
  function nodeText(el) {
    if (!el) return "";
    let out = "";
    const walk = (n) => {
      if (n.nodeType === 3) {
        out += n.nodeValue;
        return;
      }
      if (n.nodeType !== 1) return;
      const tag = n.tagName;
      if (tag === "IMG") {
        out += n.getAttribute("alt") || "";
        return;
      }
      if (tag === "BR") {
        out += "\n";
        return;
      }
      for (const child of n.childNodes) walk(child);
    };
    walk(el);
    return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  /** 去掉正文末尾的「展开 / 收起 / 全文」按钮文字 */
  function cleanWeiboText(s) {
    return String(s || "").replace(/\s*(?:展开|收起|全文)\s*$/g, "").trim();
  }

  /** "1,234" / "1.2万" / "3k" → 数字；解析不了返回 null */
  function parseCount(text) {
    if (text == null) return null;
    const m = String(text).match(/([\d.,]+)\s*(万|千|亿|w|k)?/i);
    if (!m) return null;
    let n = parseFloat(m[1].replace(/,/g, ""));
    if (!Number.isFinite(n)) return null;
    const unit = (m[2] || "").toLowerCase();
    if (unit === "万" || unit === "w") n *= 1e4;
    else if (unit === "千" || unit === "k") n *= 1e3;
    else if (unit === "亿") n *= 1e8;
    return Math.round(n);
  }

  function absUrl(href) {
    try {
      return new URL(href, location.origin).href;
    } catch {
      return "";
    }
  }

  /** 微博图片缩略图地址升级成原图（/large/） */
  function upgradeImg(src) {
    return String(src || "").replace(
      /\/(orj360|orj480|orj1080|mw690|mw1024|thumb150|thumbnail|small|bmiddle)\//,
      "/large/"
    );
  }

  /** 页面类型：只认 /u/<uid> 用户主页 */
  function pageInfo() {
    const m = location.pathname.match(/^\/u\/(\d+)/);
    if (m) return { kind: "profile", uid: m[1] };
    return { kind: "other", uid: "" };
  }

  function profileName() {
    const t = (document.title || "").trim();
    // 新版标题形如「@西兰花费算力 的个人主页」，旧版形如「xxx的微博」
    let m = t.match(/^@?(.+?)的(?:个人主页|微博)/);
    if (m) return m[1].trim();
    m = t.match(/^@([^\s]+)/);
    if (m) return m[1].trim();
    return t.split(/[_-]/)[0].trim();
  }

  function fmtNumber(n) {
    return n == null ? "?" : String(n);
  }

  /* ============================================================
   * 3. 解析器
   * ============================================================ */

  const TIME_RE = /^(刚刚|\d+\s*(秒|分钟|小时)前|今天|昨天|\d{1,2}:\d{2}|\d{1,2}-\d{1,2}|\d{4}-\d{1,2}-\d{1,2})/;

  /** 在卡片里找这条微博自己的链接：/u/uid/<mblogid> 或 /detail/<mid> */
  function findPostLink(card) {
    const candidates = [];
    for (const a of card.querySelectorAll("a[href]")) {
      const href = a.getAttribute("href") || "";
      const m =
        href.match(/(?:^|\/\/)(?:www\.)?weibo\.com\/(\d{5,})\/([0-9A-Za-z]{5,})/) ||
        href.match(/weibo\.com\/detail\/(\d{5,})/);
      if (!m) continue;
      const id = m[2] || m[1];
      const text = (a.textContent || "").trim();
      let score = 0;
      if (a.closest('[class*="_source_"], [class*="_time_"], .WB_from')) score += 3;
      if (TIME_RE.test(text)) score += 2;
      if (text.length > 0 && text.length <= 24) score += 1;
      candidates.push({ a, id, score, text });
    }
    if (!candidates.length) return null;
    candidates.sort((x, y) => y.score - x.score);
    const best = candidates[0];
    return {
      id: best.id,
      url: absUrl(best.a.getAttribute("href")),
      text: best.text,
      // 新版微博的时间链接带 title="2026-12-01 02:19"，比「2小时前」精确
      title: (best.a.getAttribute("title") || "").trim(),
    };
  }

  const COUNT_RULES = [
    ["repost", /转发|轉發|repost/i],
    ["comment", /评论|評論|comment/i],
    ["like", /点赞|點讚|赞|讚|like/i],
  ];

  /** 互动数：先读 title/aria-label，再解析文案，最后按位置兜底 */
  function parseInteraction(card) {
    const out = { repost: null, comment: null, like: null, source: "" };
    const footer = card.querySelector(SEL.footer);

    // 新版微博：<footer aria-label="转发,评论,赞">，计数最准
    if (footer) {
      const aria = (footer.getAttribute("aria-label") || "").trim();
      const m = aria.match(/^(\d[\d,]*)\s*,\s*(\d[\d,]*)\s*,\s*(\d[\d,]*)/);
      if (m) {
        return {
          repost: parseCount(m[1]),
          comment: parseCount(m[2]),
          like: parseCount(m[3]),
          source: "aria",
        };
      }
    }

    for (const el of card.querySelectorAll("[title], [aria-label]")) {
      const label = `${el.getAttribute("title") || ""} ${el.getAttribute("aria-label") || ""}`.trim();
      if (!label) continue;
      for (const [key, re] of COUNT_RULES) {
        if (out[key] != null) continue;
        if (!re.test(label)) continue;
        const n = parseCount(label);
        if (n != null) {
          out[key] = n;
          out.source = "label";
        }
      }
    }

    const scope = footer || card;
    const txt = nodeText(scope);
    for (const [key, re] of COUNT_RULES) {
      if (out[key] != null) continue;
      const m = txt.match(new RegExp(`(?:${re.source})\\s*[:：]?\\s*([\\d.,]+)\\s*(万|千|亿|w|k)?`, "i"));
      if (m) {
        out[key] = parseCount(m[1] + (m[2] || ""));
        out.source = out.source || "text";
      }
    }

    // 兜底：页脚里按 DOM 顺序出现的纯数字，按 转发 / 评论 / 赞 的位置取
    if (footer && out.repost == null && out.comment == null && out.like == null) {
      const nums = [...footer.querySelectorAll("*")]
        .filter(
          (el) =>
            el.children.length === 0 &&
            /^\s*\d[\d,.]*\s*(万|千|亿|w|k)?\s*$/i.test(el.textContent || "")
        )
        .map((el) => parseCount(el.textContent))
        .filter((n) => n != null);
      if (nums.length >= 3) {
        out.repost = nums[0];
        out.comment = nums[1];
        out.like = nums[2];
        out.source = "position";
      }
    }

    return out;
  }

  /** 卡片里的图片/视频封面，排除头像、表情与文本内小图 */
  function collectMedia(card) {
    const out = [];
    for (const img of card.querySelectorAll("img")) {
      const src = img.currentSrc || img.src || "";
      if (!src || src.startsWith("data:")) continue;
      if (!/sinaimg\.cn|weibo\.com/.test(src)) continue;
      if (/avatar|head|face|profile|icon|emoji|smiley/i.test(src)) continue;
      if (img.closest('a[href*="/u/"], [class*="_avatar_"], [class*="_head_"], [class*="_wbtext_"]')) continue;
      out.push(upgradeImg(src));
    }
    for (const v of card.querySelectorAll("video[poster]")) {
      const poster = v.getAttribute("poster");
      if (poster) out.push(poster);
    }
    return [...new Set(out.filter(Boolean))];
  }

  /** "今天 12:34" / "昨天 08:00" / "12-01" / "2024-12-01 12:34" → 本地时间文本 */
  function normalizeTime(raw) {
    const text = String(raw || "").trim();
    if (!text) return "";
    const now = new Date();
    const p = (n) => String(n).padStart(2, "0");
    const fmt = (d) =>
      `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    let m;
    if (/刚刚/.test(text)) return fmt(now);
    if ((m = text.match(/(\d+)\s*分钟前/))) return fmt(new Date(now.getTime() - Number(m[1]) * 60000));
    if ((m = text.match(/(\d+)\s*小时前/))) return fmt(new Date(now.getTime() - Number(m[1]) * 3600000));
    if ((m = text.match(/今天\s*(\d{1,2}):(\d{2})/))) {
      const d = new Date(now);
      d.setHours(Number(m[1]), Number(m[2]), 0, 0);
      return fmt(d);
    }
    if ((m = text.match(/昨天\s*(\d{1,2}):(\d{2})/))) {
      const d = new Date(now);
      d.setDate(d.getDate() - 1);
      d.setHours(Number(m[1]), Number(m[2]), 0, 0);
      return fmt(d);
    }
    if ((m = text.match(/(\d{4})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/))) {
      return `${m[1]}-${p(Number(m[2]))}-${p(Number(m[3]))} ${p(Number(m[4] || 0))}:${p(Number(m[5] || 0))}`;
    }
    if ((m = text.match(/^(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/))) {
      return `${now.getFullYear()}-${p(Number(m[1]))}-${p(Number(m[2]))} ${p(Number(m[3] || 0))}:${p(Number(m[4] || 0))}`;
    }
    return text;
  }

  function parseCard(card) {
    const link = findPostLink(card);
    if (!link) return null;

    const info = pageInfo();
    const nameEl = card.querySelector(SEL.name);
    const author = nameEl ? nodeText(nameEl).split("\n")[0].trim() : "";

    const textEls = [...card.querySelectorAll(SEL.text)];
    const text = textEls.length ? cleanWeiboText(nodeText(textEls[0])) : "";
    const repostText = textEls.length > 1 ? cleanWeiboText(nodeText(textEls[1])) : "";

    const counts = parseInteraction(card);
    const whole = nodeText(card);

    const sourceEl = card.querySelector(SEL.source);
    const sourceText = sourceEl ? nodeText(sourceEl).replace(/\s+/g, " ").trim().slice(0, 60) : "";

    return {
      id: link.id,
      url: link.url,
      uid: info.uid,
      author: author || profileName(),
      created_at: normalizeTime(link.title || link.text),
      time_raw: link.text || link.title,
      source_text: sourceText,
      text,
      repost_text: repostText,
      repost: counts.repost,
      comment: counts.comment,
      like: counts.like,
      counts_source: counts.source,
      media: collectMedia(card),
      is_repost:
        !!card.querySelector('[class*="_repost_"], [class*="_retweet_"]') || /转发微博|\/\/@/.test(whole),
      pinned: /置顶/.test(whole.slice(0, 120)),
      is_ad: /广告|推广|荐读/.test(whole.slice(0, 80)) || !!card.querySelector('[class*="wbpro-tag"]'),
      scraped_at: new Date().toISOString(),
    };
  }

  /* ============================================================
   * 4. 采集器
   * ============================================================ */

  const state = {
    running: false,
    stopReason: "",
    records: new Map(), // "w:<id>" -> record
    scrolls: 0,
    idleRounds: 0,
    startedAt: 0,
    expanded: new Set(), // 已点过「展开」的微博 ID
    expandPending: new Set(), // 已排队、尚未点击的微博 ID
  };

  const opts = { ...DEFAULTS };

  function loadSettings() {
    try {
      if (typeof GM_getValue !== "function") return;
      const raw = GM_getValue(STORE_KEY, "");
      if (!raw) return;
      const data = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (data && typeof data === "object") Object.assign(opts, data);
    } catch {
      /* ignore */
    }
    opts.intervalSec = Math.max(MIN_INTERVAL_SEC, Number(opts.intervalSec) || DEFAULTS.intervalSec);
    opts.maxScreens = Math.max(5, Number(opts.maxScreens) || DEFAULTS.maxScreens);
    opts.target = Math.max(10, Number(opts.target) || DEFAULTS.target);
  }

  function saveSettings() {
    try {
      if (typeof GM_setValue !== "function") return;
      GM_setValue(STORE_KEY, JSON.stringify(opts));
    } catch {
      /* ignore */
    }
  }

  const expandQueue = [];
  let expandBusy = false;

  function enqueueExpand(el, id) {
    expandQueue.push({ el, id });
    drainExpand();
  }

  /** 一次只展开一条，间隔 0.5–1.2 秒，避免连续动作 */
  function drainExpand() {
    if (expandBusy) return;
    if (!state.running || !opts.expandLong) {
      expandQueue.length = 0;
      state.expandPending.clear();
      return;
    }
    const item = expandQueue.shift();
    if (!item) return;
    expandBusy = true;
    setTimeout(() => {
      if (state.running && opts.expandLong && item.el.isConnected) {
        try {
          item.el.click();
          state.expanded.add(item.id);
        } catch {
          /* ignore */
        }
      }
      state.expandPending.delete(item.id);
      expandBusy = false;
      drainExpand();
    }, 500 + Math.random() * 700);
  }

  /** 扫一遍当前 DOM，收集新增记录，返回本轮新增数 */
  function collectOnce() {
    const scoped = [...document.querySelectorAll(SEL.scrollerItem)]
      .map((el) => el.querySelector(SEL.article))
      .filter(Boolean);
    const cards = scoped.length ? scoped : [...document.querySelectorAll(SEL.article)];

    let added = 0;
    for (const card of cards) {
      const rec = parseCard(card);
      if (!rec) continue;
      const key = `w:${rec.id}`;

      // 长微博默认只渲染预览，按节奏点「展开」补全正文
      if (opts.expandLong && !state.expanded.has(rec.id) && !state.expandPending.has(rec.id)) {
        const expand = card.querySelector('[class*="_wbtext_"] .expand');
        if (expand) {
          state.expandPending.add(rec.id);
          enqueueExpand(expand, rec.id);
        }
      }

      const old = state.records.get(key);
      if (!old) {
        state.records.set(key, rec);
        added++;
      } else if (rec.text && rec.text.length > (old.text || "").length + 5) {
        // 展开完成后正文变长，用新结果覆盖旧记录
        state.records.set(key, rec);
      }
    }
    return added;
  }

  function scrollStep() {
    const before = window.scrollY;
    const step = Math.round(window.innerHeight * (0.85 + Math.random() * 0.2));
    window.scrollTo(0, before + step);
    state.scrolls++;
  }

  function stop(reason) {
    if (!state.running) return;
    state.running = false;
    expandQueue.length = 0;
    state.expandPending.clear();
    state.stopReason = reason;
    ui.render();
    ui.log(`已暂停：${reason}`);
    const n = state.records.size;
    // 暂停后自动展开面板，方便直接导出
    ui.setCollapsed(false);
    ui.toast(`已暂停 · 共 ${n} 条`, 2600);
  }

  async function start() {
    if (state.running) return;
    if (pageInfo().kind !== "profile") {
      ui.log("当前不是微博用户主页（需要 /u/<uid>）");
      ui.toast("请先打开微博用户主页再开始", 2600);
      return;
    }

    state.running = true;
    state.stopReason = "";
    state.scrolls = 0;
    state.idleRounds = 0;
    state.startedAt = Date.now();
    collectOnce();
    ui.render();
    ui.log(
      `开始采集（${opts.autoScroll ? `自动滚动 ${opts.intervalSec} 秒/屏，最多 ${opts.maxScreens} 屏` : "手动滚动模式"}），目标 ${opts.target} 条`
    );

    // 面板自动收起，避免挡住页面；进度看右下角胶囊
    ui.setCollapsed(true);
    ui.toast(opts.autoScroll ? "开始采集 · 自动慢速滚动" : "开始记录 · 请手动向下滑", 2600);

    let targetNotified = false;

    while (state.running) {
      collectOnce();
      ui.render();

      // 手动模式：不自己滚、不自动停，只持续把滚动出来的新内容收进列表
      if (!opts.autoScroll) {
        if (!targetNotified && state.records.size >= opts.target) {
          targetNotified = true;
          ui.log(`已达 ${state.records.size} 条（目标 ${opts.target}），继续记录中`);
        }
        await sleep(800);
        continue;
      }

      if (state.records.size >= opts.target) {
        stop(`已达目标 ${opts.target} 条`);
        break;
      }
      if (state.scrolls >= opts.maxScreens) {
        stop(`已滚动 ${opts.maxScreens} 屏，安全停止`);
        break;
      }

      const before = state.records.size;
      scrollStep();
      ui.render();

      const base = Math.max(MIN_INTERVAL_SEC, opts.intervalSec) * 1000;
      if (state.scrolls > 0 && state.scrolls % 10 === 0) {
        const rest = Math.round(base * 3 * (0.8 + Math.random() * 0.4));
        ui.log(`阶段休息 ${Math.round(rest / 1000)} 秒`);
        await sleep(rest);
      } else {
        // ±30% 抖动，避免固定节奏
        await sleep(Math.round(base * (0.7 + Math.random() * 0.6)));
      }

      collectOnce();
      ui.render();
      if (state.records.size === before) {
        state.idleRounds++;
        if (state.idleRounds >= 3) {
          // 再尝试直接跳到底部一次，防止被「加载更多 / 登录墙」卡住
          window.scrollTo(0, document.documentElement.scrollHeight);
          await sleep(Math.round(base * 1.5));
          if (collectOnce() === 0) {
            stop("没有更多内容");
            break;
          }
          state.idleRounds = 0;
        }
      } else {
        state.idleRounds = 0;
      }
    }
    ui.render();
  }

  /* ============================================================
   * 5. 导出
   * ============================================================ */

  const CSV_COLUMNS = [
    ["id", "微博ID"],
    ["url", "链接"],
    ["uid", "UID"],
    ["author", "作者"],
    ["created_at", "发布时间"],
    ["time_raw", "时间原文"],
    ["text", "正文"],
    ["repost_text", "转发原文"],
    ["repost", "转发数"],
    ["comment", "评论数"],
    ["like", "点赞数"],
    ["counts_source", "互动数来源"],
    ["is_repost", "是否转发"],
    ["pinned", "是否置顶"],
    ["is_ad", "是否广告"],
    ["media", "图片/视频"],
    ["scraped_at", "抓取时间"],
  ];

  function toJSON() {
    const list = [...state.records.values()];
    return JSON.stringify(
      {
        source: location.href,
        page: "weibo-profile",
        uid: pageInfo().uid,
        nickname: profileName(),
        exported_at: new Date().toISOString(),
        count: list.length,
        items: list,
      },
      null,
      2
    );
  }

  function toCSV() {
    const esc = (v) => {
      const s = v == null ? "" : String(v);
      return `"${s.replace(/"/g, '""').replace(/\r?\n/g, "\\n")}"`;
    };
    const header = CSV_COLUMNS.map(([, label]) => esc(label)).join(",");
    const rows = [...state.records.values()].map((rec) =>
      CSV_COLUMNS.map(([key]) => {
        const v = rec[key];
        return esc(Array.isArray(v) ? v.join(" ") : v);
      }).join(",")
    );
    return "﻿" + [header, ...rows].join("\r\n");
  }

  function fmtTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function toMarkdown() {
    const list = [...state.records.values()];
    const lines = [
      `# 微博主页采集 · ${profileName() || "微博用户"}${pageInfo().uid ? `（UID ${pageInfo().uid}）` : ""}`,
      "",
      `- 来源：${location.href}`,
      `- 数量：${list.length} 条`,
      `- 导出时间：${fmtTime(new Date().toISOString())}`,
      "",
      "## 微博",
      "",
    ];
    if (!list.length) {
      lines.push("（没有采集到内容）");
      return lines.join("\n") + "\n";
    }
    list.forEach((rec, i) => {
      const flags = [rec.pinned ? "置顶" : "", rec.is_repost ? "转发" : "", rec.is_ad ? "广告" : ""]
        .filter(Boolean)
        .join(" / ");
      lines.push(`### ${i + 1}. ${rec.author || profileName() || "未知作者"}`);
      lines.push("");
      lines.push(`- 时间：${rec.created_at || rec.time_raw || "未知"}`);
      lines.push(`- 链接：${rec.url}`);
      lines.push(
        `- 数据：转发 ${fmtNumber(rec.repost)} · 评论 ${fmtNumber(rec.comment)} · 赞 ${fmtNumber(rec.like)}`
      );
      if (flags) lines.push(`- 标记：${flags}`);
      if (rec.source_text) lines.push(`- 来源：${rec.source_text}`);
      lines.push("");
      if (rec.text) {
        lines.push(rec.text);
        lines.push("");
      }
      if (rec.repost_text) {
        lines.push("> 转发原文：");
        lines.push(
          rec.repost_text
            .split(/\r?\n/)
            .map((l) => `> ${l}`)
            .join("\n")
        );
        lines.push("");
      }
      if (rec.media.length) {
        lines.push("- 图片/视频：");
        for (const m of rec.media) lines.push(`  - ${m}`);
        lines.push("");
      }
      if (i < list.length - 1) lines.push("---", "");
    });
    return lines.join("\n").trimEnd() + "\n";
  }

  function download(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  }

  function exportName(ext) {
    const uid = pageInfo().uid || "profile";
    return `weibo-${uid}-${stamp()}.${ext}`;
  }

  async function copyText(text) {
    try {
      if (typeof GM_setClipboard === "function") {
        GM_setClipboard(text, "text");
        return true;
      }
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  function requireData() {
    if (state.records.size) return true;
    ui.log("还没有数据");
    ui.toast("还没有采集到数据", 2000);
    return false;
  }

  async function copyMarkdown() {
    if (!requireData()) return;
    const text = toMarkdown();
    const ok = await copyText(text);
    if (ok) {
      ui.log(`已复制 Markdown（${state.records.size} 条）`);
      ui.toast(`已复制 MD · ${state.records.size} 条`);
    } else {
      ui.toast("复制失败，请改用导出", 2400);
    }
  }

  async function copyJSON() {
    if (!requireData()) return;
    const ok = await copyText(toJSON());
    if (ok) {
      ui.log(`已复制 JSON（${state.records.size} 条）`);
      ui.toast(`已复制 JSON · ${state.records.size} 条`);
    } else {
      ui.toast("复制失败，请改用导出", 2400);
    }
  }

  async function copyCSV() {
    if (!requireData()) return;
    const ok = await copyText(toCSV());
    if (ok) {
      ui.log(`已复制 CSV（${state.records.size} 条）`);
      ui.toast(`已复制 CSV · ${state.records.size} 条`);
    } else {
      ui.toast("复制失败，请改用导出", 2400);
    }
  }

  function exportJSON() {
    if (!requireData()) return;
    download(exportName("json"), toJSON(), "application/json;charset=utf-8");
    ui.log(`已导出 JSON（${state.records.size} 条）`);
    ui.toast(`已导出 JSON · ${state.records.size} 条`);
  }

  function exportCSV() {
    if (!requireData()) return;
    download(exportName("csv"), toCSV(), "text/csv;charset=utf-8");
    ui.log(`已导出 CSV（${state.records.size} 条）`);
    ui.toast(`已导出 CSV · ${state.records.size} 条`);
  }

  function exportMD() {
    if (!requireData()) return;
    download(exportName("md"), toMarkdown(), "text/markdown;charset=utf-8");
    ui.log(`已导出 MD（${state.records.size} 条）`);
    ui.toast(`已导出 Markdown · ${state.records.size} 条`);
  }

  /* ============================================================
   * 6. 自检：只读当前 DOM，报告选择器识别情况
   * ============================================================ */

  function outline(el, depth) {
    const parts = [];
    const walk = (node, d) => {
      if (d > depth) return;
      for (const child of node.children) {
        const cls = (typeof child.className === "string" ? child.className : "")
          .split(/\s+/)
          .filter(Boolean)
          .map((c) => (c.length > 22 ? c.slice(0, 22) + "…" : c))
          .slice(0, 2)
          .join(".");
        const tag = child.tagName.toLowerCase();
        parts.push(`${"  ".repeat(d)}${tag}${cls ? "." + cls : ""}${child.id ? "#" + child.id : ""}`);
        if (parts.length >= 24) return;
        walk(child, d + 1);
      }
    };
    walk(el, 1);
    return parts.join("\n    ");
  }

  async function probe() {
    const scrollers = document.querySelectorAll(SEL.scrollerItem).length;
    const cards = [...document.querySelectorAll(SEL.article)];
    const samples = cards.slice(0, 3);
    const lines = [
      "微博主页采集器 · DOM 自检",
      `URL: ${location.href}`,
      `时间: ${new Date().toLocaleString("zh-CN", { hour12: false })}`,
      `信息流容器: ${scrollers}`,
      `微博卡片: ${cards.length}`,
    ];

    let okText = 0;
    let okLink = 0;
    let okTime = 0;
    let okCounts = 0;

    samples.forEach((card, i) => {
      const rec = parseCard(card);
      if (!rec) {
        lines.push("", `#${i + 1} 解析失败：没有找到微博链接`);
        return;
      }
      okLink++;
      if (rec.text) okText++;
      if (rec.time_raw) okTime++;
      const known = [rec.repost, rec.comment, rec.like].filter((v) => v != null).length;
      if (known) okCounts++;
      lines.push(
        "",
        `#${i + 1} id=${rec.id} 作者=${rec.author || "?"} 时间=${rec.time_raw || "?"} -> ${rec.created_at || "?"}`,
        `  正文 ${rec.text.length} 字 | 互动 转发=${fmtNumber(rec.repost)} 评论=${fmtNumber(rec.comment)} 赞=${fmtNumber(rec.like)}（${rec.counts_source || "未识别"}） | 图片 ${rec.media.length}`,
        `  链接 ${rec.url}`,
        `  结构:\n    ${outline(card, 2) || "（无子节点）"}`
      );
    });

    lines.push(
      "",
      `统计：解析 ${okLink}/${samples.length}，正文 ${okText}/${samples.length}，时间 ${okTime}/${samples.length}，互动数 ${okCounts}/${samples.length}`
    );

    const report = lines.join("\n");
    console.log(report);
    const ok = await copyText(report);
    ui.log(`自检完成：卡片 ${cards.length}，解析 ${samples.length}${ok ? "，结果已复制" : ""}`);
    ui.toast(ok ? "自检结果已复制到剪贴板" : "自检完成，结果见控制台", 2600);
  }

  /* ============================================================
   * 7. 界面（Shadow DOM 隔离，默认收起）
   * ============================================================ */

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; }
    [hidden] { display: none !important; }
    .panel {
      position: fixed; top: 80px; right: 20px; width: 320px; z-index: 2147483000;
      background: #fff; color: #1f2329; border: 1px solid #e6e8eb; border-radius: 12px;
      box-shadow: 0 12px 32px rgba(0,0,0,.18); overflow: hidden; font-size: 13px;
    }
    .panel.dark { background: #1f2329; color: #e8eaed; border-color: #3a3f45; }
    header {
      display: flex; align-items: center; gap: 8px; padding: 10px 12px; cursor: move;
      background: linear-gradient(135deg, #ff9a2e, #f56c00); color: #fff; user-select: none;
    }
    header .title { font-weight: 700; font-size: 13px; flex: 1; }
    header button {
      all: unset; cursor: pointer; width: 22px; height: 22px; line-height: 22px; text-align: center;
      border-radius: 6px; font-size: 14px;
    }
    header button:hover { background: rgba(255,255,255,.22); }
    .body { padding: 12px; display: grid; gap: 10px; }
    .panel.collapsed { display: none; }
    .row { display: flex; align-items: center; gap: 8px; }
    .row label { flex: 1; color: #5c6670; }
    .panel.dark .row label { color: #9aa4af; }
    input[type="number"] {
      width: 92px; padding: 5px 7px; border: 1px solid #d4d9de; border-radius: 6px;
      background: transparent; color: inherit; font-size: 13px;
    }
    .panel.dark input[type="number"] { border-color: #3a3f45; }
    label.check { display: flex; align-items: center; gap: 6px; cursor: pointer; color: inherit; line-height: 1.4; }
    .page { font-size: 12px; color: #5c6670; background: #f6f7f8; padding: 6px 8px; border-radius: 6px; }
    .panel.dark .page { color: #9aa4af; background: #2a3037; }
    .btns { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    button.act {
      padding: 8px; border-radius: 8px; border: 1px solid #d4d9de; background: #fff; color: #1f2329;
      cursor: pointer; font-size: 13px; font-weight: 600;
    }
    .panel.dark button.act { background: #2a3037; border-color: #3a3f45; color: #e8eaed; }
    button.act:hover { border-color: #f56c00; color: #f56c00; }
    button.act.primary { background: #f56c00; border-color: #f56c00; color: #fff; }
    button.act.primary:hover { background: #e05f00; color: #fff; }
    button.act.danger:hover { border-color: #e02424; color: #e02424; }
    button.act:disabled { opacity: .45; cursor: not-allowed; }
    .status { font-size: 12px; color: #5c6670; display: flex; justify-content: space-between; }
    .panel.dark .status { color: #9aa4af; }
    .log { font-size: 11.5px; color: #5c6670; max-height: 84px; overflow: auto; line-height: 1.55; }
    .panel.dark .log { color: #9aa4af; }
    .hint { font-size: 11px; color: #8a949e; line-height: 1.6; white-space: pre-line; }
    .badge { font-size: 11px; padding: 1px 6px; border-radius: 999px; background: rgba(255,255,255,.24); }

    .pill {
      position: fixed; right: 18px; bottom: 18px; z-index: 2147483001;
      display: flex; align-items: center; gap: 7px; height: 34px; padding: 0 11px;
      border-radius: 999px; background: #f56c00; color: #fff; font-size: 12px;
      box-shadow: 0 6px 18px rgba(0,0,0,.24); cursor: pointer; user-select: none;
      transition: opacity .18s ease, transform .18s ease;
    }
    .pill.solo {
      width: 46px; height: 46px; padding: 0; justify-content: center;
      background: #f56c00; color: #fff; opacity: .92;
      box-shadow: 0 6px 18px rgba(245,108,0,.42);
    }
    .pill.solo:hover { opacity: 1; transform: scale(1.06); }
    .pill.solo #pillText, .pill.solo .dot, .pill.solo .pill-btn { display: none; }
    .pill.solo .icon { display: block; }
    .pill .icon { display: none; width: 20px; height: 20px; fill: #fff; }
    .pill .dot { width: 7px; height: 7px; border-radius: 50%; background: #7ef0a2; flex: none; }
    .pill.working .dot { animation: pulse 1.2s infinite; }
    .pill.idle { background: #6b7680; }
    .pill.idle .dot { background: #ffd166; animation: none; }
    .pill-btn {
      all: unset; cursor: pointer; padding: 2px 5px; border-radius: 5px;
      font-size: 11px; line-height: 1; background: rgba(255,255,255,.22);
    }
    .pill-btn:hover { background: rgba(255,255,255,.42); }
    @keyframes pulse { 0%,100% { opacity: 1 } 50% { opacity: .25 } }

    .toast {
      position: fixed; right: 18px; bottom: 62px; z-index: 2147483002;
      max-width: 300px; padding: 8px 12px; border-radius: 10px;
      background: rgba(31,35,41,.94); color: #fff; font-size: 12.5px; line-height: 1.45;
      box-shadow: 0 8px 20px rgba(0,0,0,.26); pointer-events: none;
    }
  `;

  const ui = {
    host: null,
    root: null,
    el: {},

    mount() {
      if (this.host) return;
      const host = document.createElement("div");
      host.id = "wb-collector-host";
      document.documentElement.appendChild(host);
      const root = host.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = CSS;
      root.appendChild(style);

      const panel = document.createElement("div");
      panel.className = "panel";
      panel.innerHTML = `
        <header id="hdr">
          <span class="title">微博主页采集</span>
          <span class="badge" id="badge">v1.0.3</span>
          <button id="collapse" title="折叠">–</button>
        </header>
        <div class="body">
          <div class="page" id="page">检测页面中…</div>
          <div class="row"><label>目标条数</label><input type="number" id="target" min="10" max="1000" step="10"></div>
          <div class="row"><label>滚动间隔(秒)</label><input type="number" id="interval" min="3" max="60" step="1"></div>
          <div class="row"><label>最多滚动(屏)</label><input type="number" id="maxScreens" min="5" max="300" step="5"></div>
          <label class="check"><input type="checkbox" id="autoScroll"> 自动低速滚动（关闭＝你手动滑，脚本持续收集）</label>
          <label class="check"><input type="checkbox" id="expandLong"> 自动展开长微博（只点「展开」，约 1 秒 1 条）</label>
          <div class="btns">
            <button class="act primary" id="start">开始采集</button>
            <button class="act danger" id="stop" disabled>暂停</button>
            <button class="act" id="probe" style="grid-column: span 2">自检页面结构（只读）</button>
            <button class="act" id="copyMd">复制 MD</button>
            <button class="act" id="copyJson">复制 JSON</button>
            <button class="act" id="copyCsv" style="grid-column: span 2">复制 CSV</button>
            <button class="act" id="md">导出 MD</button>
            <button class="act" id="json">导出 JSON</button>
            <button class="act" id="csv">导出 CSV</button>
            <button class="act" id="clear">清空</button>
          </div>
          <div class="status"><span id="count">0 条</span><span id="meta">滚动 0 屏</span></div>
          <div class="log" id="log"></div>
          <div class="hint" id="hint"></div>
        </div>`;
      root.appendChild(panel);

      const pill = document.createElement("div");
      pill.id = "pill";
      pill.className = "pill";
      pill.hidden = true;
      pill.innerHTML =
        '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">' +
        '<path d="M11 3h2v10.17l3.59-3.58L18 11l-6 6-6-6 1.41-1.41L11 13.17V3z"/>' +
        '<path d="M5 19h14v2H5z"/></svg>' +
        '<span class="dot"></span><span id="pillText"></span>' +
        '<button class="pill-btn" id="pillAuto" title="自动滚动：开/关">⇅</button>' +
        '<button class="pill-btn" id="pillStop" title="暂停采集">❚❚</button>';
      root.appendChild(pill);

      const toast = document.createElement("div");
      toast.className = "toast";
      toast.hidden = true;
      root.appendChild(toast);

      this.host = host;
      this.root = root;
      this.el = {
        panel,
        hdr: root.getElementById("hdr"),
        page: root.getElementById("page"),
        target: root.getElementById("target"),
        interval: root.getElementById("interval"),
        maxScreens: root.getElementById("maxScreens"),
        autoScroll: root.getElementById("autoScroll"),
        expandLong: root.getElementById("expandLong"),
        start: root.getElementById("start"),
        stop: root.getElementById("stop"),
        probe: root.getElementById("probe"),
        copyMd: root.getElementById("copyMd"),
        md: root.getElementById("md"),
        json: root.getElementById("json"),
        csv: root.getElementById("csv"),
        copyJson: root.getElementById("copyJson"),
        copyCsv: root.getElementById("copyCsv"),
        clear: root.getElementById("clear"),
        count: root.getElementById("count"),
        meta: root.getElementById("meta"),
        log: root.getElementById("log"),
        hint: root.getElementById("hint"),
        collapse: root.getElementById("collapse"),
        pill,
        pillText: pill.querySelector("#pillText"),
        pillStop: pill.querySelector("#pillStop"),
        pillAuto: pill.querySelector("#pillAuto"),
        toast,
      };

      this.bind();
      this.syncInputs();
      this.render();
      this.detectTheme();
      // 新面板首次加载即收起，且不持久化展开态
      this.setCollapsed(true);
    },

    detectTheme() {
      const parse = (color) => {
        const m = String(color || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!m) return null;
        return (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
      };
      const lum = parse(getComputedStyle(document.body).backgroundColor) ??
        parse(getComputedStyle(document.documentElement).backgroundColor);
      this.el.panel.classList.toggle("dark", lum != null && lum < 0.45);
    },

    bind() {
      const el = this.el;
      el.start.addEventListener("click", () => start());
      el.stop.addEventListener("click", () => stop("手动暂停"));
      el.probe.addEventListener("click", () => probe());
      el.md.addEventListener("click", exportMD);
      el.json.addEventListener("click", exportJSON);
      el.csv.addEventListener("click", exportCSV);
      el.copyMd.addEventListener("click", copyMarkdown);
      el.copyJson.addEventListener("click", copyJSON);
      el.copyCsv.addEventListener("click", copyCSV);

      el.clear.addEventListener("click", () => {
        if (!state.records.size) return;
        if (!confirm(`确定清空已采集的 ${state.records.size} 条数据？`)) return;
        state.records.clear();
        state.expanded.clear();
        state.expandPending.clear();
        expandQueue.length = 0;
        this.log("已清空");
        this.render();
      });

      el.collapse.addEventListener("click", () => {
        this.setCollapsed(!el.panel.classList.contains("collapsed"));
      });
      el.pill.addEventListener("click", (e) => {
        if (e.target && e.target.id === "pillStop") return;
        this.setCollapsed(false);
      });
      el.pillStop.addEventListener("click", (e) => {
        e.stopPropagation();
        stop("手动暂停");
      });
      el.pillAuto.addEventListener("click", (e) => {
        e.stopPropagation();
        opts.autoScroll = !opts.autoScroll;
        saveSettings();
        el.autoScroll.checked = opts.autoScroll;
        this.toast(opts.autoScroll ? "已开启自动低速滚动" : "已关闭自动滚动（你手动滑）", 1800);
        this.render();
      });

      el.target.addEventListener("change", () => {
        opts.target = Math.min(1000, Math.max(10, Number(el.target.value) || DEFAULTS.target));
        el.target.value = opts.target;
        saveSettings();
      });
      el.interval.addEventListener("change", () => {
        opts.intervalSec = Math.min(
          60,
          Math.max(MIN_INTERVAL_SEC, Number(el.interval.value) || DEFAULTS.intervalSec)
        );
        el.interval.value = opts.intervalSec;
        saveSettings();
      });
      el.maxScreens.addEventListener("change", () => {
        opts.maxScreens = Math.min(
          300,
          Math.max(5, Number(el.maxScreens.value) || DEFAULTS.maxScreens)
        );
        el.maxScreens.value = opts.maxScreens;
        saveSettings();
      });
      el.autoScroll.addEventListener("change", () => {
        opts.autoScroll = el.autoScroll.checked;
        saveSettings();
        this.render();
      });
      el.expandLong.addEventListener("change", () => {
        opts.expandLong = el.expandLong.checked;
        if (!opts.expandLong) {
          expandQueue.length = 0;
          state.expandPending.clear();
        }
        saveSettings();
      });

      // 拖动
      let dragging = null;
      el.hdr.addEventListener("mousedown", (e) => {
        if (e.target.tagName === "BUTTON") return;
        const rect = el.panel.getBoundingClientRect();
        dragging = { x: e.clientX - rect.left, y: e.clientY - rect.top };
        e.preventDefault();
      });
      window.addEventListener("mousemove", (e) => {
        if (!dragging) return;
        el.panel.style.left = `${Math.max(0, e.clientX - dragging.x)}px`;
        el.panel.style.top = `${Math.max(0, e.clientY - dragging.y)}px`;
        el.panel.style.right = "auto";
      });
      window.addEventListener("mouseup", () => (dragging = null));

      // Esc 暂停；Alt+X 随时唤出/收起面板
      window.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && state.running) stop("按 Esc 暂停");
        if (e.altKey && (e.key === "x" || e.key === "X")) {
          e.preventDefault();
          this.setCollapsed(!this.el.panel.classList.contains("collapsed"));
        }
      });
    },

    syncInputs() {
      const el = this.el;
      el.target.value = opts.target;
      el.interval.value = opts.intervalSec;
      el.maxScreens.value = opts.maxScreens;
      el.autoScroll.checked = opts.autoScroll;
      el.expandLong.checked = opts.expandLong;
    },

    toast(msg, ms = 2200) {
      const el = this.el.toast;
      if (!el) return;
      el.textContent = msg;
      el.hidden = false;
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => {
        el.hidden = true;
      }, ms);
    },

    setCollapsed(collapsed) {
      this.el.panel.classList.toggle("collapsed", collapsed);
      this.el.collapse.textContent = collapsed ? "+" : "–";
      this.updatePill();
    },

    updatePill() {
      if (!this.el.pill) return;
      const n = state.records.size;
      const solo = !state.running && n === 0;
      this.el.pill.classList.toggle("solo", solo);
      this.el.pill.classList.toggle("working", state.running);
      this.el.pill.classList.toggle("idle", !state.running && !solo);
      this.el.pillText.textContent = state.running ? `采集中 ${n}` : `已采 ${n}`;
      this.el.pill.title = state.running
        ? `采集中 ${n} 条 · 点 ❚❚ 暂停，点空白处展开`
        : n > 0
          ? `已采 ${n} 条 · 点击展开面板`
          : "微博主页采集 · 点击展开（Alt+X）";
      this.el.pillStop.hidden = !state.running;
      if (this.el.pillAuto) {
        this.el.pillAuto.hidden = !state.running;
        this.el.pillAuto.title = opts.autoScroll ? "自动滚动：开（点一下关闭）" : "自动滚动：关（点一下开启）";
      }
      this.el.pill.hidden = !this.el.panel.classList.contains("collapsed");
    },

    log(msg) {
      const line = document.createElement("div");
      const t = new Date().toLocaleTimeString("zh-CN", { hour12: false });
      line.textContent = `[${t}] ${msg}`;
      this.el.log.prepend(line);
      while (this.el.log.childElementCount > 40) this.el.log.lastElementChild.remove();
    },

    render() {
      if (!this.el.panel) return;
      this.detectTheme();
      const info = pageInfo();

      if (info.kind === "profile") {
        this.el.page.textContent = `当前：${profileName() || "微博用户"} · 主页（UID ${info.uid}）`;
      } else {
        this.el.page.textContent = "当前页面不是微博用户主页（需要 /u/<uid>）";
      }

      let hint = "只读取当前页面 DOM，不调用微博接口，不点击/点赞/转发。";
      if (info.kind === "profile") {
        hint +=
          "\n「复制」直接进剪贴板，不产生文件；「导出」会下载文件，两种都可用。" +
          "\n长微博会自动点「展开」补全正文（约 1 秒 1 条）；只点展开，不点赞/转发。" +
          "\n建议先点『自检页面结构』确认能识别；自动滚动默认关闭。" +
          "\n自动模式每隔 N 秒滚一屏，每 10 屏多休息一次。Esc 暂停，Alt+X 唤出/收起。";
      } else {
        hint = "请先打开目标微博用户的个人主页（地址形如 weibo.com/u/数字ID）。";
      }
      this.el.hint.textContent = hint;

      this.el.count.textContent = `${state.records.size} 条`;
      this.el.meta.textContent = `滚动 ${state.scrolls} 屏`;
      this.el.start.disabled = state.running;
      this.el.stop.disabled = !state.running;
      this.updatePill();
    },
  };

  /* ============================================================
   * 8. 启动
   * ============================================================ */

  // 调试入口：控制台里可直接单条验证解析结果
  window.__wbCollector = {
    state,
    opts,
    pageInfo,
    parseCard,
    collectOnce,
    probe,
    toJSON,
    toCSV,
    toMarkdown,
  };

  loadSettings();
  ui.mount();
  ui.log("已加载，打开微博用户主页后点「开始采集」");

  // 微博是 SPA：切换用户主页时清空上一页数据，避免串数据
  let lastUid = pageInfo().uid;
  setInterval(() => {
    const uid = pageInfo().uid;
    if (uid !== lastUid) {
      lastUid = uid;
      if (!state.running) {
        state.records.clear();
        state.expanded.clear();
        state.expandPending.clear();
        expandQueue.length = 0;
        state.scrolls = 0;
        ui.log(uid ? `已切换到 UID ${uid}，清空上一页数据` : "已离开用户主页");
        ui.render();
      }
    }
  }, 1000);
})();
