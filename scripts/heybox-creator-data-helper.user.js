// ==UserScript==
// @name         小黑盒创作者数据整理助手
// @name:en      HeyBox Creator Data Helper
// @namespace    https://xiaoheihe.cn/
// @version      1.0.0
// @description  读取小黑盒创作者中心的作品列表与作品详情，把标题、发布时间、浏览量、点赞量、评论量、互动率、新增粉丝等数据整理成 Markdown / JSON / CSV 并一键复制，列表页可边滚动边累积去重。
// @description:zh-CN 读取小黑盒创作者中心的作品列表与作品详情，把标题、发布时间、浏览量、点赞量、评论量、互动率、新增粉丝等数据整理成 Markdown / JSON / CSV 并一键复制，列表页可边滚动边累积去重。
// @description:en Read the post list and post detail of the HeyBox creator center, then turn titles, publish time, views, likes, comments, engagement rates and new followers into Markdown / JSON / CSV with one-click copy. The list view accumulates and de-duplicates as you scroll.
// @author       小小薯 (XXS)
// @homepage     https://github.com/lijkop/xxs-userscript-engineer
// @supportURL   https://github.com/lijkop/xxs-userscript-engineer/issues
// @updateURL    https://raw.githubusercontent.com/lijkop/xxs-userscript-engineer/main/scripts/heybox-creator-data-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/lijkop/xxs-userscript-engineer/main/scripts/heybox-creator-data-helper.user.js
// @match        *://xiaoheihe.cn/*
// @match        *://*.xiaoheihe.cn/*
// @grant        GM_setClipboard
// @grant        GM_registerMenuCommand
// @grant        GM_notification
// @license      MIT
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    // ==========================================
    // 0. 常量
    // ==========================================

    const VERSION = '1.0.0';
    const HOST_ID = 'xhh-creator-data-host';

    // 列表卡片里的指标顺序（站点没有单独标签时的兜底映射）
    const LIST_LABELS = ['浏览量', '点赞量', '评论量', '分享量', '收藏量'];

    const SEL = {
        detailHeader: '.content-detail__header',
        detailRoot: '.list',
        detailCard: '.content-detail__content-wrapper .creator__content-item',
        title: '.creator-content-item__title',
        createAt: '.creator-content-item__create_at',
        type: '.creator-content-item__type',
        section: '.content-detail__section',
        sectionHeader: '.content-detail__section-header',
        indicator: '.creator__data-indicator',
        indicatorName: '.data-indicator__title',
        indicatorValue: '.data-indicator__data',
        listCard: '.creator__content-item',
        listDataItem: '.creator-content-item__data-wrapper .creator-content-item__data-item',
        listCardWrapper: '.content-detail__content-wrapper'
    };

    // ==========================================
    // 1. 工具
    // ==========================================

    const clean = value =>
        String(value == null ? '' : value)
            .replace(/\u00a0/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

    const getText = (root, selector) =>
        clean(root && root.querySelector ? root.querySelector(selector)?.textContent : '');

    const escapeCell = value =>
        String(value == null || value === '' ? '—' : value)
            .replace(/\|/g, '\\|')
            .replace(/\r?\n/g, ' ');

    const pad = n => String(n).padStart(2, '0');

    const stamp = () => {
        const d = new Date();
        return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    };

    const nowText = () => {
        const d = new Date();
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    };

    /**
     * 把 "1.2万" / "3,456" / "12.5%" 转成数字；时长、日期等非计数文本返回 null。
     */
    function parseCount(raw) {
        const text = clean(raw);
        if (!text) return null;
        // 00:01:23 这类时长不要当数字
        if (/^\d+:\d+/.test(text)) return null;
        const m = text.match(/^([\d.,]+)\s*(万|w|k|千|亿)?/i);
        if (!m) return null;
        const num = parseFloat(m[1].replace(/,/g, ''));
        if (!isFinite(num)) return null;
        const unit = (m[2] || '').toLowerCase();
        if (unit === '万' || unit === 'w') return Math.round(num * 1e4);
        if (unit === '亿') return Math.round(num * 1e8);
        if (unit === 'k' || unit === '千') return Math.round(num * 1e3);
        return Math.round(num * 100) / 100;
    }

    // ==========================================
    // 2. 页面判定
    // ==========================================

    function pageKind() {
        if (document.querySelector(SEL.detailHeader)) return 'detail';
        const card = [...document.querySelectorAll(SEL.listCard)].some(node =>
            !node.closest(SEL.listCardWrapper) && node.querySelector(SEL.title)
        );
        return card ? 'list' : 'none';
    }

    // ==========================================
    // 3. 读取：作品详情
    // ==========================================

    function readDetail() {
        const header = document.querySelector(SEL.detailHeader);
        if (!header) return null;

        const root = header.closest(SEL.detailRoot);
        if (!root) return null;

        const card = root.querySelector(SEL.detailCard) || root;

        const info = {
            title: getText(card, SEL.title),
            type: getText(card, SEL.type),
            createAt: getText(card, SEL.createAt),
            url: location.href
        };

        const sections = [...root.querySelectorAll(SEL.section)]
            .map(section => {
                const name = getText(section, SEL.sectionHeader);
                const metrics = [...section.querySelectorAll(SEL.indicator)]
                    .map(item => ({
                        name: getText(item, SEL.indicatorName),
                        value: getText(item, SEL.indicatorValue)
                    }))
                    .filter(item => item.name && item.value);
                return { name, metrics };
            })
            .filter(section => section.metrics.length > 0);

        if (!sections.length) return null;

        return { kind: 'detail', info, sections };
    }

    // ==========================================
    // 4. 读取：作品列表
    // ==========================================

    function pickCardLink(card) {
        const anchors = [...card.querySelectorAll('a[href]')];
        const hit = anchors.find(a => /\/(bbs\/link|content|article)\//.test(a.getAttribute('href') || ''));
        const target = hit || anchors[0];
        if (!target) return '';
        const href = target.getAttribute('href') || '';
        if (!href) return '';
        try {
            return new URL(href, location.origin).href;
        } catch (e) {
            return '';
        }
    }

    function readList() {
        const cards = [...document.querySelectorAll(SEL.listCard)].filter(card => {
            if (card.closest(SEL.listCardWrapper)) return false;
            return !!card.querySelector(SEL.title);
        });

        if (!cards.length) return null;

        const records = cards.map(card => {
            const metrics = {};

            [...card.querySelectorAll(SEL.listDataItem)].forEach((node, index) => {
                // 优先用节点自带的标题，取不到再按固定顺序兜底
                const ownLabel = getText(
                    node,
                    '[class*="data-title"], [class*="data-label"], [class*="data-name"]'
                );
                const value = clean(node.textContent);
                if (!value) return;
                const name = ownLabel || LIST_LABELS[index] || `其他指标${index + 1}`;
                metrics[name] = value;
            });

            return {
                title: getText(card, SEL.title),
                type: getText(card, SEL.type),
                createAt: getText(card, SEL.createAt),
                url: pickCardLink(card),
                metrics
            };
        }).filter(item => item.title);

        if (!records.length) return null;

        return { kind: 'list', records };
    }

    // ==========================================
    // 5. 累积与去重（虚拟列表边滚边收）
    // ==========================================

    const Store = {
        map: new Map(),

        keyOf(record) {
            return `${record.title}__${record.createAt}`;
        },

        merge(records) {
            let added = 0;
            if (!Array.isArray(records)) return 0;
            records.forEach(record => {
                const key = this.keyOf(record);
                if (this.map.has(key)) {
                    // 同一作品指标会变，用最新的覆盖
                    this.map.set(key, record);
                    return;
                }
                this.map.set(key, record);
                added += 1;
            });
            return added;
        },

        list() {
            return [...this.map.values()];
        },

        get size() {
            return this.map.size;
        },

        clear() {
            const n = this.map.size;
            this.map.clear();
            return n;
        }
    };

    // ==========================================
    // 6. 导出
    // ==========================================

    const metricNamesOf = records => [
        ...new Set(records.flatMap(item => Object.keys(item.metrics || {})))
    ];

    function detailMarkdown(detail) {
        const out = [
            '# 小黑盒作品数据（详情）',
            '',
            `采集时间：${nowText()}`,
            '',
            '## 作品信息',
            '',
            `- 标题：${detail.info.title || '—'}`,
            `- 类型：${detail.info.type || '—'}`,
            `- 发布时间：${detail.info.createAt || '—'}`,
            `- 文章链接：${detail.info.url || '—'}`,
            ''
        ];

        detail.sections.forEach(section => {
            out.push(`## ${section.name || '数据'}`, '', '| 指标 | 数据 |', '|---|---:|');
            section.metrics.forEach(metric => {
                out.push(`| ${escapeCell(metric.name)} | ${escapeCell(metric.value)} |`);
            });
            out.push('');
        });

        return out.join('\n');
    }

    function listMarkdown(records) {
        const names = metricNamesOf(records);
        const headers = ['序号', '作品标题', '类型', '发布时间', ...names, '链接'];

        const out = [
            '# 小黑盒作品数据（列表）',
            '',
            `采集时间：${nowText()}`,
            `作品数量：${records.length}`,
            '',
            `| ${headers.join(' | ')} |`,
            `| ${headers.map(() => '---').join(' | ')} |`
        ];

        records.forEach((item, index) => {
            const values = [
                index + 1,
                item.title,
                item.type || '—',
                item.createAt || '—',
                ...names.map(name => item.metrics?.[name] ?? '—'),
                item.url || '—'
            ];
            out.push(`| ${values.map(escapeCell).join(' | ')} |`);
        });

        return out.join('\n');
    }

    function listJson(records) {
        const names = metricNamesOf(records);
        return JSON.stringify({
            source: 'xiaoheihe-creator',
            exportedAt: new Date().toISOString(),
            count: records.length,
            metricNames: names,
            records: records.map(item => ({
                title: item.title,
                type: item.type,
                createAt: item.createAt,
                url: item.url,
                metrics: item.metrics,
                numeric: Object.fromEntries(
                    names.map(name => [name, parseCount(item.metrics?.[name])])
                )
            }))
        }, null, 2);
    }

    function listCsv(records) {
        const names = metricNamesOf(records);
        const headers = ['序号', '作品标题', '类型', '发布时间', ...names, '链接'];
        const cell = value => {
            const text = String(value == null || value === '' ? '' : value);
            return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
        };
        const lines = [headers.map(cell).join(',')];
        records.forEach((item, index) => {
            lines.push([
                index + 1,
                item.title,
                item.type || '',
                item.createAt || '',
                ...names.map(name => item.metrics?.[name] ?? ''),
                item.url || ''
            ].map(cell).join(','));
        });
        // BOM：Excel 打开不乱码
        return '\uFEFF' + lines.join('\r\n');
    }

    // ==========================================
    // 7. 剪贴板
    // ==========================================

    async function copyText(text) {
        if (typeof GM_setClipboard === 'function') {
            GM_setClipboard(text, 'text');
            return;
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            return;
        }
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.cssText = 'position:fixed;top:-1000px;opacity:0;';
        document.body.appendChild(textarea);
        textarea.select();
        const ok = document.execCommand('copy');
        textarea.remove();
        if (!ok) throw new Error('浏览器拒绝了剪贴板写入');
    }

    // ==========================================
    // 8. 界面（Shadow DOM，默认收起）
    // ==========================================

    const UI = {
        host: null,
        root: null,
        panel: null,
        dot: null,
        toastBox: null,
        busy: false,

        mount() {
            if (this.host) return;

            const host = document.createElement('div');
            host.id = HOST_ID;
            host.style.cssText = 'all:initial;';
            document.documentElement.appendChild(host);
            this.host = host;

            this.root = host.attachShadow({ mode: 'open' });
            this.root.innerHTML = this.template();

            this.panel = this.root.getElementById('xhh-panel');
            this.dot = this.root.getElementById('xhh-dot');
            this.toastBox = this.root.getElementById('xhh-toasts');

            this.bind();
            this.refresh();
        },

        template() {
            return `
<style>
  :host { all: initial; }
  [hidden] { display: none !important; }
  *, *::before, *::after { box-sizing: border-box; }

  .xhh-wrap {
    --xhh-bg: #ffffff;
    --xhh-fg: #1f2329;
    --xhh-sub: #6b7280;
    --xhh-line: #e5e7eb;
    --xhh-soft: #f4f5f7;
    --xhh-main: #2878ed;
    --xhh-main-fg: #ffffff;
    --xhh-danger: #d93025;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    font-size: 14px;
    line-height: 1.5;
    color: var(--xhh-fg);
  }

  @media (prefers-color-scheme: dark) {
    .xhh-wrap {
      --xhh-bg: #202124;
      --xhh-fg: #e8eaed;
      --xhh-sub: #9aa0a6;
      --xhh-line: #3c4043;
      --xhh-soft: #2b2f33;
      --xhh-main: #8ab4f8;
      --xhh-main-fg: #202124;
      --xhh-danger: #f28b82;
    }
  }

  /* 入口圆点：实色 + 阴影，hover 放大 */
  .xhh-dot {
    position: fixed; right: 24px; bottom: 24px;
    width: 40px; height: 40px; border-radius: 50%;
    display: flex; align-items: center; justify-content: center;
    background: var(--xhh-main); color: var(--xhh-main-fg);
    font-size: 16px; font-weight: 700; cursor: pointer;
    box-shadow: 0 4px 14px rgba(0,0,0,.28);
    opacity: .92; transition: transform .16s, opacity .16s;
    z-index: 2147483000;
  }
  .xhh-dot:hover { opacity: 1; transform: scale(1.08); }
  .xhh-dot:focus-visible { outline: 2px solid var(--xhh-fg); outline-offset: 3px; }

  /* 运行/有数据时的胶囊 */
  .xhh-capsule {
    position: fixed; right: 24px; bottom: 24px;
    display: flex; align-items: center; gap: 6px;
    height: 30px; padding: 0 12px; border-radius: 15px;
    background: var(--xhh-bg); color: var(--xhh-fg);
    border: 1px solid var(--xhh-line);
    box-shadow: 0 4px 14px rgba(0,0,0,.22);
    font-size: 12px; cursor: pointer; white-space: nowrap;
    z-index: 2147483000;
  }
  .xhh-capsule:hover { background: var(--xhh-soft); }
  .xhh-capsule:focus-visible { outline: 2px solid var(--xhh-main); outline-offset: 2px; }
  .xhh-capsule-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--xhh-main); }
  .xhh-capsule-dot.run { animation: xhh-pulse 1.1s infinite; }
  @keyframes xhh-pulse { 0%,100% { opacity: 1 } 50% { opacity: .25 } }

  .xhh-panel {
    position: fixed; top: 88px; right: 24px; width: 336px;
    background: var(--xhh-bg); color: var(--xhh-fg);
    border: 1px solid var(--xhh-line); border-radius: 12px;
    box-shadow: 0 10px 30px rgba(0,0,0,.24);
    overflow: hidden; z-index: 2147483001;
  }
  @media (max-width: 480px) { .xhh-panel { width: calc(100vw - 32px); right: 16px; } }

  .xhh-head {
    display: flex; align-items: center; gap: 8px;
    padding: 10px 12px; background: var(--xhh-soft);
    border-bottom: 1px solid var(--xhh-line);
    cursor: move; user-select: none;
  }
  .xhh-title { flex: 1; font-size: 14px; font-weight: 600; }
  .xhh-ver { font-size: 11px; color: var(--xhh-sub); }
  .xhh-icon {
    width: 24px; height: 24px; border: 0; border-radius: 6px;
    background: transparent; color: var(--xhh-sub);
    font-size: 14px; line-height: 1; cursor: pointer;
  }
  .xhh-icon:hover { background: var(--xhh-line); color: var(--xhh-fg); }
  .xhh-icon:focus-visible { outline: 2px solid var(--xhh-main); outline-offset: 1px; }

  .xhh-body { padding: 12px; }
  .xhh-status {
    display: flex; align-items: baseline; gap: 6px;
    margin-bottom: 10px; font-size: 12px; color: var(--xhh-sub);
  }
  .xhh-status b { color: var(--xhh-fg); font-weight: 600; }

  .xhh-btn {
    width: 100%; padding: 9px 12px; border: 1px solid var(--xhh-line);
    border-radius: 8px; background: var(--xhh-soft); color: var(--xhh-fg);
    font-family: inherit; font-size: 13px; cursor: pointer;
  }
  .xhh-btn:hover { border-color: var(--xhh-main); }
  .xhh-btn:focus-visible { outline: 2px solid var(--xhh-main); outline-offset: 1px; }
  .xhh-btn[disabled] { opacity: .55; cursor: progress; }

  .xhh-btn.primary {
    background: var(--xhh-main); border-color: var(--xhh-main);
    color: var(--xhh-main-fg); font-weight: 600; margin-bottom: 8px;
  }
  .xhh-btn.danger { color: var(--xhh-danger); }
  .xhh-row { display: flex; gap: 8px; }
  .xhh-row .xhh-btn { flex: 1 1 0; }

  .xhh-hint {
    margin-top: 10px; font-size: 11px; line-height: 1.6; color: var(--xhh-sub);
  }

  .xhh-toasts {
    position: fixed; right: 24px; bottom: 76px;
    display: flex; flex-direction: column; gap: 6px; align-items: flex-end;
    z-index: 2147483002;
  }
  .xhh-toast {
    max-width: 300px; padding: 8px 12px; border-radius: 8px;
    background: var(--xhh-bg); color: var(--xhh-fg);
    border: 1px solid var(--xhh-line);
    font-size: 12px; line-height: 1.5;
    box-shadow: 0 6px 18px rgba(0,0,0,.22);
    animation: xhh-in .16s ease-out;
  }
  .xhh-toast.ok { border-color: #2e7d32; }
  .xhh-toast.err { border-color: var(--xhh-danger); color: var(--xhh-danger); }
  @keyframes xhh-in { from { opacity: 0; transform: translateY(6px) } to { opacity: 1; transform: none } }

  @media (prefers-reduced-motion: reduce) {
    .xhh-dot, .xhh-toast, .xhh-capsule-dot { transition: none; animation: none; }
  }
</style>

<div class="xhh-wrap">
  <div class="xhh-dot" id="xhh-dot" role="button" tabindex="0" title="小黑盒创作者数据整理助手（Alt+X）">盒</div>

  <div class="xhh-capsule" id="xhh-capsule" role="button" tabindex="0" hidden>
    <span class="xhh-capsule-dot" id="xhh-capsule-dot"></span>
    <span id="xhh-capsule-text">待机</span>
  </div>

  <div class="xhh-panel" id="xhh-panel" hidden>
    <div class="xhh-head" id="xhh-head">
      <span class="xhh-title">创作者数据整理</span>
      <span class="xhh-ver">v${VERSION}</span>
      <button class="xhh-icon" id="xhh-close" title="收起（Esc）">✕</button>
    </div>
    <div class="xhh-body">
      <div class="xhh-status">
        <span>当前页面</span><b id="xhh-page">识别中…</b>
      </div>
      <div class="xhh-status">
        <span>已收集</span><b id="xhh-count">0</b><span>条</span>
      </div>

      <button class="xhh-btn primary" id="xhh-copy-md">复制 Markdown</button>
      <div class="xhh-row">
        <button class="xhh-btn" id="xhh-copy-json">复制 JSON</button>
        <button class="xhh-btn" id="xhh-copy-csv">复制 CSV</button>
      </div>
      <div class="xhh-row" style="margin-top:8px">
        <button class="xhh-btn danger" id="xhh-clear">清空已收集</button>
      </div>

      <div class="xhh-hint" id="xhh-hint">列表页会边滚动边累积，重复作品自动去重；详情页复制的是当前这一篇的完整数据。</div>
    </div>
  </div>

  <div class="xhh-toasts" id="xhh-toasts"></div>
</div>`;
        },

        bind() {
            const root = this.root;

            const open = () => this.setOpen(true);
            const close = () => this.setOpen(false);

            root.getElementById('xhh-dot').addEventListener('click', open);
            root.getElementById('xhh-capsule').addEventListener('click', open);
            root.getElementById('xhh-close').addEventListener('click', close);

            ['xhh-dot', 'xhh-capsule'].forEach(id => {
                root.getElementById(id).addEventListener('keydown', e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        open();
                    }
                });
            });

            root.getElementById('xhh-copy-md').addEventListener('click', () => this.doCopy('md'));
            root.getElementById('xhh-copy-json').addEventListener('click', () => this.doCopy('json'));
            root.getElementById('xhh-copy-csv').addEventListener('click', () => this.doCopy('csv'));
            root.getElementById('xhh-clear').addEventListener('click', () => {
                const n = Store.clear();
                this.refresh();
                this.toast(n ? `已清空 ${n} 条记录` : '本来就没有记录', n ? 'ok' : 'err');
            });

            this.makeDraggable();
        },

        makeDraggable() {
            const panel = this.panel;
            const head = this.root.getElementById('xhh-head');
            let dragging = false;
            let startX = 0, startY = 0, originLeft = 0, originTop = 0;

            head.addEventListener('mousedown', e => {
                if (e.target.closest('button')) return;
                const rect = panel.getBoundingClientRect();
                dragging = true;
                startX = e.clientX;
                startY = e.clientY;
                originLeft = rect.left;
                originTop = rect.top;
                panel.style.right = 'auto';
                panel.style.left = rect.left + 'px';
                panel.style.top = rect.top + 'px';
                e.preventDefault();
            });

            window.addEventListener('mousemove', e => {
                if (!dragging) return;
                const left = Math.max(0, Math.min(window.innerWidth - 140, originLeft + e.clientX - startX));
                const top = Math.max(0, Math.min(window.innerHeight - 40, originTop + e.clientY - startY));
                panel.style.left = left + 'px';
                panel.style.top = top + 'px';
            });

            window.addEventListener('mouseup', () => { dragging = false; });
        },

        setOpen(open) {
            this.panel.hidden = !open;
            this.refreshEntry();
        },

        isOpen() {
            return !this.panel.hidden;
        },

        refreshEntry() {
            const hasData = Store.size > 0;
            const open = this.isOpen();

            this.dot.hidden = open || (hasData && !this.busy);
            this.root.getElementById('xhh-capsule').hidden = open || (!hasData && !this.busy);

            const dotEl = this.root.getElementById('xhh-capsule-dot');
            const textEl = this.root.getElementById('xhh-capsule-text');
            dotEl.classList.toggle('run', this.busy);
            if (this.busy) textEl.textContent = '读取中…';
            else if (hasData) textEl.textContent = `已抓 ${Store.size}`;
        },

        refresh() {
            if (!this.root) return;
            const kind = pageKind();
            const pageEl = this.root.getElementById('xhh-page');
            pageEl.textContent = kind === 'detail' ? '作品详情' : (kind === 'list' ? '作品列表' : '未识别');
            this.root.getElementById('xhh-count').textContent = Store.size;
            this.refreshEntry();
        },

        setBusy(busy) {
            this.busy = busy;
            const btn = this.root.getElementById('xhh-copy-md');
            btn.disabled = busy;
            btn.textContent = busy ? '正在读取页面…' : '复制 Markdown';
            this.refreshEntry();
        },

        toast(message, type) {
            if (!this.toastBox) return;
            const el = document.createElement('div');
            el.className = 'xhh-toast' + (type ? ' ' + type : '');
            el.textContent = message;
            this.toastBox.appendChild(el);
            setTimeout(() => el.remove(), 2200);
        },

        // ---------------- 复制 ----------------

        async collectOnce() {
            const kind = pageKind();
            if (kind === 'detail') return readDetail();
            if (kind === 'list') return readList();
            return null;
        },

        async doCopy(format) {
            if (this.busy) return;

            this.setBusy(true);

            try {
                let result = null;
                // 详情页指标是异步加载的，给最多 5 秒
                for (let i = 0; i < 20; i += 1) {
                    result = await this.collectOnce();
                    if (result) break;
                    await new Promise(resolve => setTimeout(resolve, 250));
                }

                if (!result) {
                    this.toast('没找到作品数据：请打开创作者中心的作品列表或作品详情页', 'err');
                    return;
                }

                if (result.kind === 'detail') {
                    if (format !== 'md') {
                        this.toast('详情页只整理 Markdown', 'err');
                        return;
                    }
                    await copyText(detailMarkdown(result));
                    const metricCount = result.sections.reduce((n, s) => n + s.metrics.length, 0);
                    this.toast(`已复制详情：${metricCount} 项指标`, 'ok');
                    this.notify(`已复制《${result.info.title || '当前作品'}》的 ${metricCount} 项数据`);
                    return;
                }

                const added = Store.merge(result.records);
                this.refresh();

                const records = Store.list();
                let text = '';
                if (format === 'json') text = listJson(records);
                else if (format === 'csv') text = listCsv(records);
                else text = listMarkdown(records);

                await copyText(text);
                this.toast(
                    `已复制 ${records.length} 条（本次新增 ${added}）`,
                    'ok'
                );
                this.notify(`已复制 ${records.length} 条作品数据`);
            } catch (error) {
                console.error('[小黑盒创作者数据] 复制失败', error);
                this.toast('复制失败：' + (error && error.message ? error.message : '未知错误'), 'err');
            } finally {
                this.setBusy(false);
            }
        },

        notify(text) {
            if (typeof GM_notification !== 'function') return;
            try {
                GM_notification({ title: '小黑盒创作者数据', text, timeout: 2500 });
            } catch (e) {
                /* 通知不可用就算了 */
            }
        }
    };

    // ==========================================
    // 9. 页面生命周期
    // ==========================================

    let lastKind = '';

    function syncPage() {
        const kind = pageKind();

        if (kind === 'none') {
            if (UI.host) UI.host.hidden = true;
        } else if (UI.host) {
            UI.host.hidden = false;
        }

        if (!UI.host) {
            if (kind === 'none') return;
            UI.mount();
        }

        if (kind !== lastKind) {
            lastKind = kind;
            UI.refresh();
        }
    }

    function boot() {
        syncPage();

        // SPA：整页 DOM 变化很频繁，做 150ms 防抖
        let timer = 0;
        const observer = new MutationObserver(() => {
            if (timer) return;
            timer = setTimeout(() => {
                timer = 0;
                syncPage();
            }, 150);
        });
        observer.observe(document.documentElement, { childList: true, subtree: true });

        window.addEventListener('popstate', syncPage);
        window.addEventListener('hashchange', syncPage);

        // 部分 Vue 路由不触发上面两个事件，低频兜底
        setInterval(syncPage, 1500);

        window.addEventListener('keydown', e => {
            if (!UI.host || UI.host.hidden) return;

            if (e.altKey && (e.key === 'x' || e.key === 'X')) {
                e.preventDefault();
                UI.setOpen(!UI.isOpen());
                return;
            }

            if (e.key === 'Escape' && UI.isOpen()) {
                UI.setOpen(false);
            }
        });

        if (typeof GM_registerMenuCommand === 'function') {
            GM_registerMenuCommand('📊 打开创作者数据面板', () => {
                if (!UI.host) return;
                UI.host.hidden = false;
                UI.setOpen(true);
            });
        }

        console.log('[小黑盒创作者数据] v' + VERSION + ' 已启动');
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
        boot();
    }
})();
