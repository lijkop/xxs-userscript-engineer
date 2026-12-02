// ==UserScript==
// @name         小黑盒创作者数据整理助手
// @name:en      HeyBox Creator Data Helper
// @namespace    https://xiaoheihe.cn/
// @version      1.1.0
// @description  读取小黑盒创作者中心的作品列表与作品详情，把标题、发布时间、浏览量、点赞量、评论量、互动率、新增粉丝等数据整理成 Markdown / JSON / CSV，面板内可先预览再一键复制或下载，列表页边滚动边累积去重。
// @description:zh-CN 读取小黑盒创作者中心的作品列表与作品详情，把标题、发布时间、浏览量、点赞量、评论量、互动率、新增粉丝等数据整理成 Markdown / JSON / CSV，面板内可先预览再一键复制或下载，列表页边滚动边累积去重。
// @description:en Read the post list and post detail of the HeyBox creator center, then turn titles, publish time, views, likes, comments, engagement rates and new followers into Markdown / JSON / CSV. Preview inside the panel, then copy or download. The list view accumulates and de-duplicates as you scroll.
// @author       小小薯 (XXS)
// @homepage     https://github.com/lijkop/xxs-userscript-engineer
// @supportURL   https://github.com/lijkop/xxs-userscript-engineer/issues
// @updateURL    https://raw.githubusercontent.com/lijkop/xxs-userscript-engineer/main/scripts/heybox-creator-data-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/lijkop/xxs-userscript-engineer/main/scripts/heybox-creator-data-helper.user.js
// @match        *://xiaoheihe.cn/*
// @match        *://*.xiaoheihe.cn/*
// @grant        GM_getValue
// @grant        GM_setValue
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

    const VERSION = '1.1.0';
    const HOST_ID = 'xhh-creator-data-host';

    // 只记住用户选的导出格式，属于脚本自有设置
    const FORMAT_KEY = 'xxs:heybox-creator-data:format:v1';

    const FORMATS = {
        md: { label: 'Markdown', ext: 'md', mime: 'text/markdown;charset=utf-8' },
        json: { label: 'JSON', ext: 'json', mime: 'application/json;charset=utf-8' },
        csv: { label: 'CSV', ext: 'csv', mime: 'text/csv;charset=utf-8' }
    };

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
    // 2. 设置（只存导出格式）
    // ==========================================

    const Settings = {
        format: 'md',

        load() {
            try {
                if (typeof GM_getValue !== 'function') return;
                const saved = GM_getValue(FORMAT_KEY, '');
                if (saved && FORMATS[saved]) this.format = saved;
            } catch (e) {
                /* 读取失败就用默认值 */
            }
        },

        setFormat(format) {
            if (!FORMATS[format] || this.format === format) return;
            this.format = format;
            try {
                if (typeof GM_setValue === 'function') GM_setValue(FORMAT_KEY, format);
            } catch (e) {
                /* 写不进去也不影响本次使用 */
            }
        }
    };

    // ==========================================
    // 3. 页面判定
    // ==========================================

    function pageKind() {
        if (document.querySelector(SEL.detailHeader)) return 'detail';
        const card = [...document.querySelectorAll(SEL.listCard)].some(node =>
            !node.closest(SEL.listCardWrapper) && node.querySelector(SEL.title)
        );
        return card ? 'list' : 'none';
    }

    // ==========================================
    // 4. 读取：作品详情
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
    // 5. 读取：作品列表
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
    // 6. 累积与去重（虚拟列表边滚边收）
    // ==========================================

    const Store = {
        map: new Map(),
        // 清空后要忽略"当时就在页面上"的卡片，否则下一帧又被重新加回来
        ignored: new Set(),
        // 内容版本号：变了才重新生成预览，避免复制内容与预览对不上
        version: 0,

        keyOf(record) {
            return `${record.title}__${record.createAt}`;
        },

        merge(records) {
            let changed = false;
            if (!Array.isArray(records)) return false;
            records.forEach(record => {
                const key = this.keyOf(record);
                if (this.ignored.has(key)) return;
                const prev = this.map.get(key);
                if (prev && JSON.stringify(prev) === JSON.stringify(record)) return;
                this.map.set(key, record);
                changed = true;
            });
            if (changed) this.version += 1;
            return changed;
        },

        list() {
            return [...this.map.values()];
        },

        get size() {
            return this.map.size;
        },

        clear() {
            const n = this.map.size;
            this.map.forEach((_, key) => this.ignored.add(key));
            this.map.clear();
            this.version += 1;
            return n;
        },

        /** 换页面/换路由时解除忽略，让新页面从头收 */
        resetIgnore() {
            if (!this.ignored.size) return;
            this.ignored.clear();
            this.version += 1;
        }
    };

    // ==========================================
    // 7. 生成内容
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

    /**
     * 按当前页面与格式产出文本。详情页只有 Markdown。
     */
    function buildContent(kind, format) {
        if (kind === 'detail') {
            const detail = readDetail();
            if (!detail) return null;
            return { text: detailMarkdown(detail), detail };
        }
        if (kind === 'list') {
            const records = Store.list();
            if (!records.length) return null;
            const text = format === 'json'
                ? listJson(records)
                : (format === 'csv' ? listCsv(records) : listMarkdown(records));
            return { text, records };
        }
        return null;
    }

    /**
     * 内容缓存：预览和复制必须拿到同一份文本。
     * 采集时间戳每次调用都会变，不缓存就会出现"预览 01:19:51 / 复制 01:19:53"。
     */
    const ContentCache = {
        key: '',
        value: null,

        /** 数据变了才作废，格式或页面变了也要作废 */
        invalidate() {
            this.key = '';
            this.value = null;
        },

        get(kind, format, detailOnly) {
            const key = detailOnly ? `detail|md|${location.href}` : `list|${format}|${Store.version}`;
            if (this.key === key) return this.value;
            const content = buildContent(kind, detailOnly ? 'md' : format);
            this.key = key;
            this.value = content;
            return content;
        }
    };

    // ==========================================
    // 8. 复制 / 下载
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

    function downloadText(filename, text, mime) {
        const blob = new Blob([text], { type: mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
            a.remove();
            URL.revokeObjectURL(url);
        }, 1000);
    }

    // ==========================================
    // 9. 界面（Shadow DOM，默认收起）
    // ==========================================

    const UI = {
        host: null,
        root: null,
        panel: null,
        dot: null,
        toastBox: null,
        busy: false,
        lastPreview: '',
        lastFormat: '',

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
    font-size: 13px;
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

  /* 入口：实色圆点，hover 放大 */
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
    position: fixed; top: 88px; right: 24px; width: 348px;
    display: flex; flex-direction: column;
    max-height: calc(100vh - 120px);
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
    cursor: move; user-select: none; flex: none;
  }
  .xhh-title { flex: 1; font-size: 13px; font-weight: 600; }
  .xhh-ver { font-size: 11px; color: var(--xhh-sub); }
  .xhh-icon {
    width: 24px; height: 24px; border: 0; border-radius: 6px;
    background: transparent; color: var(--xhh-sub);
    font-family: inherit; font-size: 13px; line-height: 1; cursor: pointer;
  }
  .xhh-icon:hover { background: var(--xhh-line); color: var(--xhh-fg); }
  .xhh-icon:focus-visible { outline: 2px solid var(--xhh-main); outline-offset: 1px; }

  .xhh-body {
    padding: 12px; display: flex; flex-direction: column; gap: 10px;
    overflow-y: auto; min-height: 0;
  }

  /* 元信息：当前页面 + 数量 */
  .xhh-meta {
    display: flex; align-items: baseline; gap: 6px;
    font-size: 12px; color: var(--xhh-sub);
  }
  .xhh-meta b { color: var(--xhh-fg); font-weight: 600; }
  .xhh-sep { opacity: .5; }

  .xhh-label {
    display: flex; align-items: baseline; justify-content: space-between; gap: 8px;
    font-size: 12px; color: var(--xhh-sub);
  }
  .xhh-label span { font-size: 11px; }

  /* 分段选择器 */
  .xhh-seg {
    display: flex; gap: 2px; padding: 2px;
    background: var(--xhh-soft); border: 1px solid var(--xhh-line);
    border-radius: 8px;
  }
  .xhh-seg__item {
    flex: 1 1 0; padding: 6px 8px; border: 0; border-radius: 6px;
    background: transparent; color: var(--xhh-sub);
    font-family: inherit; font-size: 12px; cursor: pointer;
  }
  .xhh-seg__item:hover { color: var(--xhh-fg); }
  .xhh-seg__item:focus-visible { outline: 2px solid var(--xhh-main); outline-offset: -1px; }
  .xhh-seg__item[aria-selected="true"] {
    background: var(--xhh-bg); color: var(--xhh-fg);
    font-weight: 600; box-shadow: 0 1px 3px rgba(0,0,0,.14);
  }

  /* 预览 */
  .xhh-preview {
    margin: 0; padding: 8px 10px;
    height: 168px; overflow: auto;
    background: var(--xhh-soft); border: 1px solid var(--xhh-line);
    border-radius: 8px;
    font-family: Consolas, "Cascadia Mono", "Courier New", monospace;
    font-size: 11px; line-height: 1.55; color: var(--xhh-fg);
    white-space: pre-wrap; word-break: break-all;
  }
  .xhh-preview:focus-visible { outline: 2px solid var(--xhh-main); outline-offset: 1px; }
  .xhh-preview.is-empty { color: var(--xhh-sub); }

  /* 按钮 */
  .xhh-btn {
    width: 100%; padding: 9px 12px; border: 1px solid var(--xhh-line);
    border-radius: 8px; background: var(--xhh-bg); color: var(--xhh-fg);
    font-family: inherit; font-size: 13px; cursor: pointer;
  }
  .xhh-btn:hover { border-color: var(--xhh-main); }
  .xhh-btn:focus-visible { outline: 2px solid var(--xhh-main); outline-offset: 1px; }
  .xhh-btn[disabled] { opacity: .5; cursor: not-allowed; }
  .xhh-btn[disabled]:hover { border-color: var(--xhh-line); }

  .xhh-btn.primary {
    background: var(--xhh-main); border-color: var(--xhh-main);
    color: var(--xhh-main-fg); font-weight: 600;
  }
  .xhh-btn.primary:hover { filter: brightness(1.06); }
  .xhh-btn.danger { color: var(--xhh-danger); }
  .xhh-btn.danger:hover { border-color: var(--xhh-danger); }

  .xhh-row { display: flex; gap: 8px; }
  .xhh-row .xhh-btn { flex: 1 1 0; }

  .xhh-hint { font-size: 11px; line-height: 1.6; color: var(--xhh-sub); }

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
  <div class="xhh-dot" id="xhh-dot" role="button" tabindex="0" title="创作者数据整理（Alt+X）">盒</div>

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
      <div class="xhh-meta">
        <span id="xhh-page">识别中…</span>
        <span class="xhh-sep">·</span>
        <span>已收集 <b id="xhh-count">0</b> 条</span>
      </div>

      <div class="xhh-label">导出格式</div>
      <div class="xhh-seg" id="xhh-seg" role="tablist" aria-label="导出格式">
        <button class="xhh-seg__item" role="tab" data-format="md" aria-selected="true">Markdown</button>
        <button class="xhh-seg__item" role="tab" data-format="json" aria-selected="false">JSON</button>
        <button class="xhh-seg__item" role="tab" data-format="csv" aria-selected="false">CSV</button>
      </div>

      <div class="xhh-label">预览<span id="xhh-preview-size"></span></div>
      <pre class="xhh-preview is-empty" id="xhh-preview" tabindex="0">暂无数据</pre>

      <button class="xhh-btn primary" id="xhh-copy" disabled>复制 Markdown</button>

      <div class="xhh-row">
        <button class="xhh-btn" id="xhh-download" disabled>下载文件</button>
        <button class="xhh-btn danger" id="xhh-clear">清空已收集</button>
      </div>

      <div class="xhh-hint" id="xhh-hint">列表页会边滚动边累积，重复作品自动去重。</div>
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

            // 分段选择器
            root.getElementById('xhh-seg').addEventListener('click', e => {
                const btn = e.target.closest('[data-format]');
                if (!btn || btn.hidden) return;
                Settings.setFormat(btn.dataset.format);
                ContentCache.invalidate();
                this.renderPreview(true);
            });

            root.getElementById('xhh-copy').addEventListener('click', () => this.doCopy());
            root.getElementById('xhh-download').addEventListener('click', () => this.doDownload());
            root.getElementById('xhh-clear').addEventListener('click', () => {
                const n = Store.clear();
                ContentCache.invalidate();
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
            if (open) this.renderPreview(true);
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

        /**
         * 同步页面数据：列表页把新渲染出的卡片并进 Store。
         * 详情页不累积，每次直接读当前这一篇。
         */
        syncData() {
            const kind = pageKind();
            if (kind !== 'list') return kind;
            const result = readList();
            if (result) Store.merge(result.records);
            return kind;
        },

        refresh() {
            if (!this.root) return;
            const kind = this.syncData();

            this.root.getElementById('xhh-page').textContent =
                kind === 'detail' ? '作品详情' : (kind === 'list' ? '作品列表' : '未识别');
            this.root.getElementById('xhh-count').textContent = Store.size;

            this.applyFormatAvailability(kind);
            this.renderPreview(false);
            this.refreshEntry();
        },

        /** 详情页只有 Markdown，另外两种格式直接不显示，避免点了没反应 */
        applyFormatAvailability(kind) {
            const root = this.root;
            const isDetail = kind === 'detail';

            root.querySelectorAll('#xhh-seg [data-format]').forEach(btn => {
                btn.hidden = isDetail && btn.dataset.format !== 'md';
            });

            if (isDetail && Settings.format !== 'md') Settings.setFormat('md');
        },

        renderPreview(force) {
            const root = this.root;
            const kind = pageKind();
            const format = Settings.format;

            // 同步格式选择态
            root.querySelectorAll('#xhh-seg [data-format]').forEach(btn => {
                btn.setAttribute('aria-selected', btn.dataset.format === format ? 'true' : 'false');
            });

            const content = ContentCache.get(kind, format, kind === 'detail');
            const text = content ? content.text : '';
            const label = FORMATS[format].label;

            const copyBtn = root.getElementById('xhh-copy');
            const dlBtn = root.getElementById('xhh-download');
            const preview = root.getElementById('xhh-preview');
            const sizeEl = root.getElementById('xhh-preview-size');

            copyBtn.textContent = this.busy ? '正在读取页面…' : `复制 ${label}`;
            copyBtn.disabled = this.busy || !text;
            dlBtn.disabled = this.busy || !text;

            // 内容没变就不重绘，避免滚动时闪烁和滚动位置丢失
            const cacheKey = `${kind}|${format}|${Store.version}|${text.length}|${location.href}`;
            if (!force && cacheKey === this.lastPreview) return;
            this.lastPreview = cacheKey;

            if (!text) {
                preview.classList.add('is-empty');
                preview.textContent = kind === 'detail'
                    ? '数据还没加载出来，稍等一下…'
                    : (kind === 'list' ? '暂无可整理的作品数据' : '请打开创作者中心的作品列表或作品详情页');
                sizeEl.textContent = '';
                return;
            }

            preview.classList.remove('is-empty');
            preview.textContent = text;
            preview.scrollTop = 0;
            sizeEl.textContent = `${text.length.toLocaleString()} 字符`;
        },

        setBusy(busy) {
            this.busy = busy;
            this.renderPreview(true);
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

        notify(text) {
            if (typeof GM_notification !== 'function') return;
            try {
                GM_notification({ title: '小黑盒创作者数据', text, timeout: 2500 });
            } catch (e) {
                /* 通知不可用就算了 */
            }
        },

        // ---------------- 操作 ----------------

        /** 取当前要输出的内容；详情页指标是异步加载的，给最多 5 秒 */
        async resolveContent() {
            for (let i = 0; i < 20; i += 1) {
                const kind = pageKind();
                if (kind === 'detail') {
                    const detail = readDetail();
                    if (detail) {
                        return { kind, text: detailMarkdown(detail), detail };
                    }
                } else if (kind === 'list') {
                    const result = readList();
                    if (result) Store.merge(result.records);
                    if (Store.size) {
                        // 复用预览用过的同一份缓存，保证复制内容与预览完全一致
                        const content = ContentCache.get('list', Settings.format, false);
                        if (content) return { kind, text: content.text, records: content.records };
                    }
                } else {
                    return null;
                }
                await new Promise(resolve => setTimeout(resolve, 250));
            }
            return null;
        },

        describe(result) {
            if (!result) return '';
            if (result.kind === 'detail') {
                const n = result.detail.sections.reduce((sum, s) => sum + s.metrics.length, 0);
                return `《${result.detail.info.title || '当前作品'}》${n} 项指标`;
            }
            return `${result.records.length} 条作品`;
        },

        async doCopy() {
            if (this.busy) return;
            this.setBusy(true);
            try {
                const result = await this.resolveContent();
                if (!result) {
                    this.toast('没找到作品数据：请打开创作者中心的作品列表或作品详情页', 'err');
                    return;
                }
                await copyText(result.text);
                const label = FORMATS[Settings.format].label;
                this.toast(`已复制 ${label}：${this.describe(result)}`, 'ok');
                this.notify(`已复制 ${label}：${this.describe(result)}`);
            } catch (error) {
                console.error('[小黑盒创作者数据] 复制失败', error);
                this.toast('复制失败：' + (error && error.message ? error.message : '未知错误'), 'err');
            } finally {
                this.setBusy(false);
                this.refresh();
            }
        },

        async doDownload() {
            if (this.busy) return;
            this.setBusy(true);
            try {
                const result = await this.resolveContent();
                if (!result) {
                    this.toast('没找到作品数据：请打开创作者中心的作品列表或作品详情页', 'err');
                    return;
                }
                const format = result.kind === 'detail' ? 'md' : Settings.format;
                const meta = FORMATS[format];
                const name = `小黑盒创作者数据-${result.kind === 'detail' ? '详情' : '列表'}-${stamp()}.${meta.ext}`;
                downloadText(name, result.text, meta.mime);
                this.toast(`已下载 ${name}`, 'ok');
            } catch (error) {
                console.error('[小黑盒创作者数据] 下载失败', error);
                this.toast('下载失败：' + (error && error.message ? error.message : '未知错误'), 'err');
            } finally {
                this.setBusy(false);
                this.refresh();
            }
        }
    };

    // ==========================================
    // 10. 页面生命周期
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

        // 换页面类型或换路由：清掉"清空后忽略"的名单，新页面从头收
        if (kind !== lastKind) {
            lastKind = kind;
            Store.resetIgnore();
            ContentCache.invalidate();
            UI.refresh();
            return;
        }

        if (kind === 'list') {
            // 新卡片进 Store 会让 version 变化，预览随之重算
            UI.refresh();
        }
    }

    function boot() {
        Settings.load();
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
