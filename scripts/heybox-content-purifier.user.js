// ==UserScript==
// @name         小黑盒内容净化器
// @name:en      HeyBox Content Purifier
// @namespace    https://heybox.com/
// @version      4.3.0
// @description  小黑盒论坛内容过滤：按关键词、互动数阈值、分区过滤帖子，净化评论区（插眼、关键词、纯表情、楼中楼），并支持一键导出评论区为 Markdown。反馈问题请加入 Telegram 频道：https://t.me/zzyyffxx，通过这里联系我，修 Bug 更快。
// @description:zh-CN 小黑盒论坛内容过滤：按关键词、互动数阈值、分区过滤帖子，净化评论区（插眼、关键词、纯表情、楼中楼），并支持一键导出评论区为 Markdown。反馈问题请加入 Telegram 频道：https://t.me/zzyyffxx，通过这里联系我，修 Bug 更快。
// @description:en Filter Xiaoheihe posts and comments (keywords, engagement thresholds, sections, emoji-only, nested replies), plus one-click export of the comment section to Markdown. Feedback via Telegram: https://t.me/zzyyffxx
// @author       小小薯 (XXS)
// @homepage     https://github.com/lijkop/xxs-userscript-engineer
// @supportURL   https://github.com/lijkop/xxs-userscript-engineer/issues
// @updateURL    https://raw.githubusercontent.com/lijkop/xxs-userscript-engineer/main/scripts/heybox-content-purifier.user.js
// @downloadURL  https://raw.githubusercontent.com/lijkop/xxs-userscript-engineer/main/scripts/heybox-content-purifier.user.js
// @match        https://*.xiaoheihe.cn/app/bbs/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_setClipboard
// @grant        GM_notification
// @license      MIT
// ==/UserScript==

(function () {
    'use strict';

    // ==========================================
    // 1. 配置中心
    // ==========================================
    const Config = {
        data: {
            postKeywords: [],      // 标题/内容屏蔽词
            partitionKeywords: [], // 分区屏蔽词 (如：盒友杂谈)
            commentKeywords: ["副屏", "插眼", "cy", "攻略"],
            likeThreshold: null,   // 点赞数 ≤ N 则隐藏；null = 不启用
            commentThreshold: null, // 评论数 ≤ N 则隐藏；null = 不启用
            blockPureEmoji: false,
            hideMode: 'remove',
            stats: { postsBlocked: 0, commentsBlocked: 0 }
        },
        load() {
            const saved = GM_getValue('hb_ultimate_config_v4_1');
            if (saved) {
                const parsed = JSON.parse(saved) || {};
                const hasLikeThreshold = Object.prototype.hasOwnProperty.call(parsed, 'likeThreshold');
                const hasCommentThreshold = Object.prototype.hasOwnProperty.call(parsed, 'commentThreshold');
                this.data = { ...this.data, ...parsed };
                // 旧版「屏蔽 0 赞 / 0 评」开关迁移为阈值 0，用户不必重新设置
                if (!hasLikeThreshold) this.data.likeThreshold = parsed.blockZeroLike ? 0 : null;
                if (!hasCommentThreshold) this.data.commentThreshold = parsed.blockZeroComment ? 0 : null;
                delete this.data.blockZeroLike;
                delete this.data.blockZeroComment;
            }
        },
        save() {
            GM_setValue('hb_ultimate_config_v4_1', JSON.stringify(this.data));
            UI.updateStats();
        }
    };

    // ==========================================
    // 2. 核心引擎
    // ==========================================
    // 2025-11 小黑盒改版：卡片底栏换成 bbs-new-style-bottom__*，
    // 旧的 content-list__*-cnt / content-tag-text 已不存在，仅作回退保留。
    const CARD_SEL = {
        title: ['.bbs-content__title'],
        content: ['.bbs-content__content'],
        partition: ['.bbs-new-style-bottom__rich-node', '.content-tag-text'],
        comment: ['.bbs-new-style-bottom__comment', '.content-list__comment-cnt'],
        like: ['.bbs-new-style-bottom__like', '.content-list__like-cnt']
    };

    const pick = (root, list) => {
        for (const sel of list) {
            const el = root.querySelector(sel);
            if (el) return el;
        }
        return null;
    };

    const readText = (root, list) => {
        const el = pick(root, list);
        return el ? (el.innerText || el.textContent || '').trim() : '';
    };

    /** 计数元素存在但文字为空时按 0 算；元素整体不存在返回 -1（未知，不据此屏蔽） */
    const readCount = (root, list) => {
        const el = pick(root, list);
        if (!el) return -1;
        const text = (el.innerText || el.textContent || '').replace(/\s+/g, '');
        const wan = text.match(/(\d+(?:\.\d+)?)(万|w|W)/);
        if (wan) return Math.round(parseFloat(wan[1]) * 10000);
        const digits = text.match(/\d+/);
        return digits ? parseInt(digits[0], 10) : 0;
    };

    /** 分区：新版把话题/榜单文字放进多个 rich-node，同一容器里还混着发布时间；
     *  剔除时间样式的节点再拼接，避免分区规则误命中「2分钟前」这类文字 */
    const TIME_LIKE = /^(刚刚|今天|昨天|前天|\d+\s*(秒|分钟|小时|天|周|月)前|\d{4}-\d{1,2}-\d{1,2}|\d{1,2}:\d{2})$/;
    const readPartition = (root) => {
        const nodes = [...root.querySelectorAll('.bbs-new-style-bottom__rich-node')];
        const joined = nodes
            .map(n => (n.innerText || n.textContent || '').trim())
            .filter(t => t && !TIME_LIKE.test(t))
            .join(' ');
        return joined || readText(root, ['.content-tag-text']);
    };

    const Engine = {
        debounceTimer: null,

        run() {
            this.filterPosts();
            this.filterComments();
        },

        filterPosts() {
            const posts = document.querySelectorAll('a.hb-cpt__bbs-content');
            let newlyBlocked = 0;

            posts.forEach(post => {
                if (post.dataset.hbProcessed === Config.data.hideMode) return;

                // 提取数据（新版底栏类名优先，旧版作回退）
                const title = readText(post, CARD_SEL.title);
                const content = readText(post, CARD_SEL.content);
                const partition = readPartition(post); // 识别分区
                const text = (title + content).toLowerCase();

                const comments = readCount(post, CARD_SEL.comment);
                const likes = readCount(post, CARD_SEL.like);

                let shouldBlock = false;

                // 规则1：分区屏蔽
                if (Config.data.partitionKeywords.length > 0) {
                    shouldBlock = Config.data.partitionKeywords.some(k => partition.includes(k));
                }
                // 规则2：标题/内容关键词
                if (!shouldBlock && Config.data.postKeywords.length > 0) {
                    shouldBlock = Config.data.postKeywords.some(k => text.includes(k.toLowerCase()));
                }
                // 规则3：互动数阈值（填 0 即只屏蔽零赞/零评；-1 表示计数未知，不套用）
                if (!shouldBlock && Config.data.commentThreshold !== null && comments >= 0 && comments <= Config.data.commentThreshold) shouldBlock = true;
                if (!shouldBlock && Config.data.likeThreshold !== null && likes >= 0 && likes <= Config.data.likeThreshold) shouldBlock = true;

                if (shouldBlock) {
                    if (!post.dataset.hbBlocked) newlyBlocked++;
                    post.dataset.hbBlocked = 'true';
                    post.dataset.hbProcessed = Config.data.hideMode;

                    if (Config.data.hideMode === 'remove') {
                        post.style.display = 'none';
                    } else {
                        post.style.display = '';
                        post.style.opacity = '0.1';
                        post.style.pointerEvents = 'none';
                    }
                } else {
                    post.dataset.hbBlocked = 'false';
                    post.dataset.hbProcessed = '';
                    post.style.display = '';
                    post.style.opacity = '1';
                    post.style.pointerEvents = 'auto';
                }
            });

            if (newlyBlocked > 0) {
                Config.data.stats.postsBlocked += newlyBlocked;
                Config.save();
            }
        },

        filterComments() {
            let newlyBlocked = 0;
            const selectors = '.comment-item__content, .children-item__comment-content';

            document.querySelectorAll(selectors).forEach(content => {
                const commentWrapper = content.closest('.link-comment__comment-item') || content.closest('.comment-children-item');
                if (!commentWrapper || commentWrapper.dataset.hbProcessed === 'true') return;

                const text = (content.innerText || "").trim();
                const hasText = text.length > 0;
                let shouldBlock = false;

                if (content.classList.contains('cy')) shouldBlock = true;
                if (!shouldBlock && Config.data.commentKeywords.length > 0) {
                    shouldBlock = Config.data.commentKeywords.some(k => text.toLowerCase().includes(k.toLowerCase()));
                }
                if (!shouldBlock && Config.data.blockPureEmoji && !hasText) shouldBlock = true;

                if (shouldBlock) {
                    commentWrapper.style.display = 'none';
                    commentWrapper.dataset.hbProcessed = 'true';
                    newlyBlocked++;
                }
            });

            if (newlyBlocked > 0) {
                Config.data.stats.commentsBlocked += newlyBlocked;
                Config.save();
            }
        },

        observe() {
            const observer = new MutationObserver(() => {
                clearTimeout(this.debounceTimer);
                this.debounceTimer = setTimeout(() => this.run(), 300);
            });
            observer.observe(document.body, { childList: true, subtree: true });
        },

        refreshAll() {
            document.querySelectorAll('a.hb-cpt__bbs-content').forEach(p => {
                p.dataset.hbProcessed = '';
                p.style.display = '';
                p.style.opacity = '1';
                p.style.pointerEvents = 'auto';
            });
            document.querySelectorAll('.link-comment__comment-item, .comment-children-item').forEach(c => {
                c.dataset.hbProcessed = '';
                c.style.display = '';
            });
            this.run();
        }
    };

    // ==========================================
    // 3. 评论区导出（v4.2.0 新增）
    //    选择器核对自小黑盒帖子详情页的真实运行时 DOM
    // ==========================================
    const CommentExport = {
        SEL: {
            rootItem: '.link-comment__comment-item',
            userName: '.info-box__username',
            writerTag: '.info-box__writer-tag',
            level: '.hb-level-tag__inner__text',
            like: '.like-box__cnt',
            content: '.comment-item__content',
            image: '.comment-item__image',
            childItem: '.comment-children-item',
            childUser: '.children-item__comment-creator',
            childContent: '.children-item__comment-content',
            loadAll: '.comment-children__load-all'
        },

        store: new Map(),

        /** 表情是 [data-emoji] 的 span，转成 [表情名] 再取纯文本 */
        textOf(el) {
            if (!el) return '';
            const clone = el.cloneNode(true);
            clone.querySelectorAll('[data-emoji]').forEach((s) => {
                const name = (s.getAttribute('data-emoji') || '').replace(/^cube_/, '');
                s.replaceWith(document.createTextNode(name ? '[' + name + ']' : ''));
            });
            return (clone.textContent || '').replace(/\s+/g, ' ').trim();
        },

        collect() {
            let added = 0;
            document.querySelectorAll(this.SEL.rootItem).forEach((root) => {
                const id = root.getAttribute('data-comment-id');
                if (!id) return;
                if (!this.store.has(id)) added++;
                this.store.set(id, {
                    id,
                    isTop: root.classList.contains('top'),
                    isAuthor: !!root.querySelector(this.SEL.writerTag),
                    user: (root.querySelector(this.SEL.userName)?.innerText || '').trim() || '匿名盒友',
                    level: (root.querySelector(this.SEL.level)?.innerText || '').trim(),
                    like: Number((root.querySelector(this.SEL.like)?.innerText || '').replace(/\D/g, '')) || 0,
                    text: this.textOf(root.querySelector(this.SEL.content)),
                    images: root.querySelectorAll(this.SEL.image).length,
                    children: [...root.querySelectorAll(this.SEL.childItem)].map((ci) => ({
                        id: ci.getAttribute('data-comment-id') || '',
                        user: (ci.querySelector(this.SEL.childUser)?.innerText || '').trim() || '匿名盒友',
                        text: this.textOf(ci.querySelector(this.SEL.childContent))
                    }))
                });
            });
            return added;
        },

        /** 点击所有「全部 N 条回复」，返回本次新点的数量 */
        expandAll() {
            let n = 0;
            document.querySelectorAll(this.SEL.loadAll).forEach((btn) => {
                if (btn.dataset.hbExpanded) return;
                btn.dataset.hbExpanded = '1';
                btn.click();
                n++;
            });
            return n;
        },

        markdown() {
            const list = [...this.store.values()];
            const sub = list.reduce((n, c) => n + c.children.length, 0);
            const out = [
                '# 小黑盒帖子评论',
                '',
                `> 根评论 ${list.length} 条 · 回复 ${sub} 条 · 导出于 ${new Date().toLocaleString()}`,
                ''
            ];
            list.forEach((c, i) => {
                const tags = [c.isTop ? '📌 置顶' : '', c.isAuthor ? '作者' : '', c.level].filter(Boolean).join(' · ');
                out.push(`## ${i + 1}. ${c.user}`);
                out.push(`👍 ${c.like}${tags ? ' · ' + tags : ''}`);
                out.push('');
                out.push(c.text || '（无正文）');
                if (c.images) out.push(`（附图 ${c.images} 张）`);
                out.push('');
                c.children.forEach((k) => out.push(`- **${k.user}**：${k.text || '（无正文）'}`));
                if (c.children.length) out.push('');
            });
            return out.join('\n');
        },

        plain() {
            const rows = ['层级\t用户名\t点赞\t等级\t内容'];
            this.store.forEach((c) => {
                rows.push(`根评论\t${c.user}\t${c.like}\t${c.level}\t${c.text.replace(/\t/g, ' ')}`);
                c.children.forEach((k) => rows.push(`　└ 回复\t${k.user}\t\t\t${k.text.replace(/\t/g, ' ')}`));
            });
            return rows.join('\n');
        },

        // ---- 手动模式：自己滑动评论区，脚本实时收集 ----

        watcher: null,
        watchTimer: null,
        watching: false,

        /** 开始实时收集（不自动滚动，滚动交给你自己） */
        startWatch(onCount) {
            if (this.watching) return;
            this.collect();

            this.watcher = new MutationObserver(() => {
                clearTimeout(this.watchTimer);
                this.watchTimer = setTimeout(() => {
                    this.expandAll();                 // 顺手展开新出现的「全部 N 条回复」
                    const added = this.collect();
                    if (added) onCount(this.store.size);
                }, 250);
            });
            this.watcher.observe(document.body, { childList: true, subtree: true });

            this.watching = true;
            onCount(this.store.size);
        },

        /** 暂停实时收集，返回当前已收集的根评论数 */
        stopWatch() {
            if (this.watcher) {
                this.watcher.disconnect();
                this.watcher = null;
            }
            clearTimeout(this.watchTimer);
            this.watching = false;
            this.collect();
            return this.store.size;
        },

        toggleWatch(onCount) {
            if (this.watching) {
                this.stopWatch();
                return false;
            }
            this.startWatch(onCount);
            return true;
        },

        // ---- 帖文切换检测：SPA 换帖不刷新页面，必须主动清空，否则新旧评论会混在一起 ----

        postKey: '',
        routeTimer: null,

        currentPostKey() {
            const m = location.pathname.match(/\d{5,}/);
            return m ? m[0] : location.pathname;
        },

        watchingRoute(onCleared) {
            this.postKey = this.currentPostKey();
            if (this.routeTimer) clearInterval(this.routeTimer);
            this.routeTimer = setInterval(() => {
                const key = this.currentPostKey();
                if (key === this.postKey) return;
                this.postKey = key;
                const had = this.store.size;
                this.store.clear();
                onCleared(had);
            }, 800);
        },

        clear() {
            const n = this.store.size;
            this.store.clear();
            return n;
        }
    };

    // ==========================================
    // 4. UI控制器
    // ==========================================
    const UI = {
        shadowRoot: null,

        init() {
            const host = document.createElement('div');
            host.id = 'hb-ultimate-host';
            document.body.appendChild(host);
            this.shadowRoot = host.attachShadow({ mode: 'open' });

            this.render();
            this.bindEvents();
            this.makeDraggable();

            GM_registerMenuCommand("⚙️ 净化设置", () => {
                this.togglePanel(true);
            });

            // 切换帖文（SPA 路由变化）时自动清空，避免新旧帖子的评论混在一起
            CommentExport.watchingRoute((had) => {
                const hint = this.shadowRoot.getElementById('export-hint');
                if (hint && had > 0) {
                    hint.innerText = `检测到切换帖文，已自动清空上一条的 ${had} 条采集结果。`;
                }
            });
        },

        togglePanel(show) {
            const panel = this.shadowRoot.querySelector('#panel');
            const trigger = this.shadowRoot.querySelector('#trigger');
            panel.style.display = show ? 'flex' : 'none';
            trigger.style.display = show ? 'none' : 'flex';
        },

        render() {
            const style = `
                <style>
                    :host { all: initial; }
                    #panel { position: fixed; bottom: 30px; right: 30px; width: 320px; background: #fff; border-radius: 12px; box-shadow: 0 8px 24px rgba(0,0,0,0.15); font-family: sans-serif; z-index: 2147483647; overflow: hidden; display: none; flex-direction: column; }
                    .header { background: #1a1a1a; color: #fff; padding: 12px 16px; cursor: move; display: flex; justify-content: space-between; align-items: center; user-select: none; }
                    .header h3 { margin: 0; font-size: 14px; font-weight: 600; }
                    .close-btn { cursor: pointer; font-size: 16px; opacity: 0.7; }
                    .body { padding: 16px; font-size: 13px; color: #333; max-height: 550px; overflow-y: auto; }
                    .section { margin-bottom: 18px; padding-bottom: 12px; border-bottom: 1px dashed #eee; }
                    .section:last-child { border-bottom: none; }
                    .section-title { font-weight: bold; margin-bottom: 10px; color: #1890ff; font-size: 13px; display: flex; align-items: center; gap: 4px;}
                    .section-title::before { content: ''; display: inline-block; width: 3px; height: 12px; background: #1890ff; border-radius: 2px; }
                    .row { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
                    input[type="text"] { width: 100%; padding: 6px 8px; border: 1px solid #ddd; border-radius: 4px; box-sizing: border-box; margin-bottom: 8px; font-size: 12px; }
                    .tag-cloud { display: flex; flex-wrap: wrap; gap: 6px; }
                    .tag { background: #f0f0f0; padding: 2px 8px; border-radius: 12px; font-size: 11px; display: flex; align-items: center; gap: 4px; }
                    .tag span { cursor: pointer; color: #ff4d4f; font-weight: bold; }
                    .switch { position: relative; display: inline-block; width: 34px; height: 20px; }
                    .switch input { opacity: 0; width: 0; height: 0; }
                    .slider { position: absolute; cursor: pointer; top: 0; left: 0; right: 0; bottom: 0; background-color: #ccc; transition: .4s; border-radius: 20px; }
                    .slider:before { position: absolute; content: ""; height: 14px; width: 14px; left: 3px; bottom: 3px; background-color: white; transition: .4s; border-radius: 50%; }
                    input:checked + .slider { background-color: #1890ff; }
                    input:checked + .slider:before { transform: translateX(14px); }
                    select { padding: 4px; border-radius: 4px; border: 1px solid #ddd; font-size: 12px; }
                    .num-input { width: 76px; padding: 4px 6px; border: 1px solid #ddd; border-radius: 4px; box-sizing: border-box; font-size: 12px; }
                    .stats { font-size: 11px; color: #888; text-align: center; margin-top: 10px; background: #f9f9f9; padding: 8px; border-radius: 6px; }
                    #trigger { position: fixed; bottom: 30px; right: 30px; width: 44px; height: 44px; background: #1a1a1a; color: #fff; border-radius: 50%; display: flex; justify-content: center; align-items: center; cursor: pointer; z-index: 2147483646; box-shadow: 0 4px 12px rgba(0,0,0,0.2); transition: transform 0.2s; font-size: 20px; }
                    .btn-row { display: flex; gap: 6px; }
                    .btn { flex: 1; padding: 7px 10px; border: none; border-radius: 6px; cursor: pointer; font-size: 12px; transition: background 0.15s; }
                    .btn-main { background: #1890ff; color: #fff; }
                    .btn-main:hover { background: #40a9ff; }
                    .btn-sub { background: #f0f0f0; color: #333; }
                    .btn-sub:hover { background: #e6e6e6; }
                    .btn.is-on { background: #1f2329; color: #fff; }
                    .export-hint { font-size: 11px; color: #888; margin-top: 8px; line-height: 1.6; }
                </style>
            `;

            const getTagsHTML = (arr, type) => arr.map(k => `<div class="tag">${k} <span data-word="${k}" data-type="${type}">×</span></div>`).join('');

            const html = `
                ${style}
                <div id="trigger">🛡️</div>
                <div id="panel">
                    <div class="header">
                        <h3>小黑盒内容净化器 V4.3</h3>
                        <div class="close-btn" id="hide-panel">✕</div>
                    </div>
                    <div class="body">
                        <div class="section">
                            <div class="section-title">评论区导出</div>
                            <div class="btn-row">
                                <button class="btn btn-main" id="btn-export-watch">开始复制</button>
                                <button class="btn btn-sub" id="btn-export-copy">复制结果</button>
                            </div>
                            <div class="btn-row" style="margin-top:6px">
                                <button class="btn btn-sub" id="btn-export-clear">清空当前结果</button>
                            </div>
                            <div class="export-hint" id="export-hint">点「开始复制」后自己向下滑动评论区，脚本实时收集（自动展开「全部 N 条回复」）；点「暂停」停止，可反复切换。切换帖文会自动清空。</div>
                        </div>

                        <div class="section">
                            <div class="section-title">分区过滤 (如: 盒友杂谈)</div>
                            <input type="text" id="kw-part-input" placeholder="输入分区全称回车...">
                            <div class="tag-cloud" id="kw-part-list">${getTagsHTML(Config.data.partitionKeywords, 'partition')}</div>
                        </div>

                        <div class="section">
                            <div class="section-title">帖子内容过滤</div>
                            <input type="text" id="kw-post-input" placeholder="输入内容屏蔽词回车...">
                            <div class="tag-cloud" id="kw-post-list">${getTagsHTML(Config.data.postKeywords, 'post')}</div>
                            <div style="margin-top: 10px;">
                                <div class="row"><span>点赞 ≤（留空不启用）</span><input type="number" class="num-input" id="num-like" min="0" step="1" value="${Config.data.likeThreshold ?? ''}"></div>
                                <div class="row"><span>评论 ≤（留空不启用）</span><input type="number" class="num-input" id="num-comment" min="0" step="1" value="${Config.data.commentThreshold ?? ''}"></div>
                                <div class="row"><span>处理模式</span>
                                    <select id="sel-mode">
                                        <option value="remove" ${Config.data.hideMode === 'remove' ? 'selected' : ''}>完全隐藏</option>
                                        <option value="dim" ${Config.data.hideMode === 'dim' ? 'selected' : ''}>极度虚化</option>
                                    </select>
                                </div>
                            </div>
                        </div>

                        <div class="section">
                            <div class="section-title">评论区过滤</div>
                            <input type="text" id="kw-comment-input" placeholder="输入评论屏蔽词回车...">
                            <div class="tag-cloud" id="kw-comment-list">${getTagsHTML(Config.data.commentKeywords, 'comment')}</div>
                            <div class="row" style="margin-top:8px"><span>屏蔽纯表情/空评论</span> <label class="switch"><input type="checkbox" id="chk-pure-emoji" ${Config.data.blockPureEmoji ? 'checked' : ''}><span class="slider"></span></label></div>
                        </div>

                        <div class="stats">
                            已净化：帖子 <b id="stat-posts">${Config.data.stats.postsBlocked}</b> ｜ 评论 <b id="stat-comments">${Config.data.stats.commentsBlocked}</b>
                        </div>
                    </div>
                </div>
            `;
            this.shadowRoot.innerHTML = html;
        },

        bindEvents() {
            const root = this.shadowRoot;

            root.getElementById('hide-panel').onclick = () => this.togglePanel(false);
            root.getElementById('trigger').onclick = () => this.togglePanel(true);

            const setupInput = (inputId, targetKey, type) => {
                const input = root.getElementById(inputId);
                input.onkeypress = (e) => {
                    if (e.key === 'Enter' && input.value.trim()) {
                        const word = input.value.trim();
                        if (!Config.data[targetKey].includes(word)) {
                            Config.data[targetKey].push(word);
                            Config.save();
                            this.refreshTags();
                            Engine.refreshAll();
                        }
                        input.value = '';
                    }
                };
            };

            setupInput('kw-part-input', 'partitionKeywords', 'partition');
            setupInput('kw-post-input', 'postKeywords', 'post');
            setupInput('kw-comment-input', 'commentKeywords', 'comment');

            root.addEventListener('click', (e) => {
                if (e.target.tagName === 'SPAN' && e.target.dataset.word) {
                    const { word, type } = e.target.dataset;
                    const map = { partition: 'partitionKeywords', post: 'postKeywords', comment: 'commentKeywords' };
                    Config.data[map[type]] = Config.data[map[type]].filter(k => k !== word);
                    Config.save();
                    this.refreshTags();
                    Engine.refreshAll();
                }
            });

            const bindToggle = (id, key) => {
                root.getElementById(id).onchange = (e) => {
                    Config.data[key] = e.target.checked;
                    Config.save();
                    Engine.refreshAll();
                };
            };
            const bindThreshold = (id, key) => {
                const input = root.getElementById(id);
                input.onchange = () => {
                    const raw = input.value.trim();
                    const n = parseInt(raw, 10);
                    Config.data[key] = raw === '' || !Number.isFinite(n) || n < 0 ? null : n;
                    if (Config.data[key] === null) input.value = '';
                    Config.save();
                    Engine.refreshAll();
                };
            };
            bindThreshold('num-like', 'likeThreshold');
            bindThreshold('num-comment', 'commentThreshold');
            bindToggle('chk-pure-emoji', 'blockPureEmoji');

            root.getElementById('sel-mode').onchange = (e) => {
                Config.data.hideMode = e.target.value;
                Config.save();
                Engine.refreshAll();
            };

            // ---- 评论区导出（手动模式：你自己滑动，脚本跟着收集） ----
            root.getElementById('btn-export-copy').onclick = () => this.copyExport();

            root.getElementById('btn-export-watch').onclick = () => {
                const hint = root.getElementById('export-hint');
                const btn = root.getElementById('btn-export-watch');
                const onCount = (n) => {
                    hint.innerText = `实时收集中 · 已收集 ${n} 条根评论（继续向下滑动）`;
                };

                if (CommentExport.watching) {
                    const n = CommentExport.stopWatch();
                    btn.innerText = '开始复制';
                    btn.classList.remove('is-on');
                    hint.innerText = `已暂停，共收集 ${n} 条根评论。点「复制结果」拿走，或再点「开始复制」继续。`;
                    return;
                }

                CommentExport.startWatch(onCount);
                btn.innerText = '暂停';
                btn.classList.add('is-on');
                hint.innerText = '已开始实时收集，请自己向下滑动评论区。';
            };

            root.getElementById('btn-export-clear').onclick = () => {
                const hint = root.getElementById('export-hint');
                const n = CommentExport.clear();
                hint.innerText = n ? `已清空 ${n} 条采集结果。` : '当前没有采集结果。';
            };
        },

        /** 把已采集的评论复制到剪贴板（Markdown） */
        copyExport() {
            const hint = this.shadowRoot.getElementById('export-hint');
            if (!CommentExport.store.size) {
                if (hint) hint.innerText = '还没抓到评论：先滚动到评论区，或点「开始复制」。';
                return;
            }
            const sub = [...CommentExport.store.values()].reduce((n, c) => n + c.children.length, 0);
            GM_setClipboard(CommentExport.markdown(), 'text');
            if (hint) hint.innerText = `已复制：${CommentExport.store.size} 条根评论 / ${sub} 条回复。`;
            GM_notification({
                title: '小黑盒评论导出',
                text: `已复制 ${CommentExport.store.size} 条根评论（含 ${sub} 条回复）到剪贴板`,
                timeout: 2500
            });
        },

        refreshTags() {
            const getHTML = (arr, type) => arr.map(k => `<div class="tag">${k} <span data-word="${k}" data-type="${type}">×</span></div>`).join('');
            this.shadowRoot.getElementById('kw-part-list').innerHTML = getHTML(Config.data.partitionKeywords, 'partition');
            this.shadowRoot.getElementById('kw-post-list').innerHTML = getHTML(Config.data.postKeywords, 'post');
            this.shadowRoot.getElementById('kw-comment-list').innerHTML = getHTML(Config.data.commentKeywords, 'comment');
        },

        updateStats() {
            if (!this.shadowRoot) return;
            this.shadowRoot.getElementById('stat-posts').innerText = Config.data.stats.postsBlocked;
            this.shadowRoot.getElementById('stat-comments').innerText = Config.data.stats.commentsBlocked;
        },

        makeDraggable() {
            const panel = this.shadowRoot.getElementById('panel');
            const header = this.shadowRoot.querySelector('.header');
            let isDragging = false, currentX, currentY, initialX, initialY, xOffset = 0, yOffset = 0;

            header.onmousedown = (e) => {
                initialX = e.clientX - xOffset; initialY = e.clientY - yOffset;
                if (e.target === header || e.target.tagName === 'H3') isDragging = true;
            };
            window.onmouseup = () => isDragging = false;
            window.onmousemove = (e) => {
                if (isDragging) {
                    e.preventDefault();
                    currentX = e.clientX - initialX; currentY = e.clientY - initialY;
                    xOffset = currentX; yOffset = currentY;
                    panel.style.transform = `translate3d(${currentX}px, ${currentY}px, 0)`;
                }
            };
        }
    };

    const Boot = () => {
        Config.load();
        UI.init();
        Engine.run();
        Engine.observe();
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', Boot);
    } else {
        Boot();
    }
})();
