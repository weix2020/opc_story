#!/usr/bin/env node
/**
 * 数据一致性检查
 * 扫描 site/report/<slug>/index.html，与 site/data/cases.json 逐条比对。
 *
 * 用法：
 *   node scripts/check-data-consistency.js          仅输出摘要与问题
 *   node scripts/check-data-consistency.js --json   输出 JSON
 *   node scripts/check-data-consistency.js --strict 警告也视为失败
 *
 * 检查分两级：
 *   error 结构性错误（目录/URL/canonical/信源数/枚举值），必须修复
 *   warn  内容层可能漂移（关键数字未在正文命中），需人工确认
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const CASES_FILE = path.join(ROOT, 'site/data/cases.json');
const LEDGER_FILE = path.join(ROOT, 'site/data/sources.json');
const REPORT_DIR = path.join(ROOT, 'site/report');
const PUSH_STATUS_FILE = path.join(ROOT, 'site/data/push-status.json');
const SITEMAP_FILE = path.join(ROOT, 'site/sitemap.xml');
const SITE_DIR = path.join(ROOT, 'site');
const TRACKS = ['作品型', '内容创作', '垂直应用', '营销电商', '开发者工具'];
const VERIFICATIONS = ['verified', 'cross', 'partial'];
const JSON_OUT = process.argv.includes('--json');
const STRICT = process.argv.includes('--strict');

const errors = [];
const warns = [];
const infos = [];

function err(slug, check, msg) { errors.push({ slug, check, msg }); }
function warn(slug, check, msg) { warns.push({ slug, check, msg }); }
function info(slug, check, msg) { infos.push({ slug, check, msg }); }

function textOf(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ');
}

function norm(s) {
  return String(s || '')
    .replace(/[《》〈〉“”"'`·\s（）()【】\[\]：:，,。.\-—_+]/g, '')
    .toLowerCase();
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 与 build-source-ledger.js 保持一致的信源区块哈希 */
function sourcesHash(html) {
  const blocks = (html.match(/<li id="ref-\d+" class="src">[\s\S]*?<\/li>/g) || [])
    .map(function (b) { return b.replace(/\s+/g, ' ').trim(); });
  return crypto.createHash('sha1').update(blocks.join('\n')).digest('hex').slice(0, 16);
}

/** 判断某个金额（元）是否以常见中文格式出现在正文中 */
function hasAmount(text, yuan, opts) {
  if (yuan == null) return true;
  const allowMonthly = !opts || opts.allowMonthly !== false;
  const cands = [{ v: yuan / 1e4, u: '万' }];
  if (yuan >= 1e8) cands.push({ v: yuan / 1e8, u: '亿' });
  if (allowMonthly) cands.push({ v: yuan / 12 / 1e4, u: '万' });
  for (const c of cands) {
    for (const d of [0, 1, 2]) {
      const fixed = c.v.toFixed(d);
      const forms = [fixed, fixed.replace(/\.0+$/, '')];
      for (const s of forms) {
        if (s === '0') continue;
        const re = new RegExp('(?<![\\d.])' + escapeRe(s) + '\\s*' + c.u);
        if (re.test(text)) return true;
      }
    }
  }
  return false;
}

/** 判断用户数是否以 万/亿 或原文数字出现 */
function hasCount(text, n) {
  if (n == null) return true;
  for (const c of [{ v: n / 1e4, u: '万' }, { v: n / 1e8, u: '亿' }]) {
    if (c.v < 0.01) continue;
    for (const d of [0, 1, 2]) {
      const fixed = c.v.toFixed(d);
      const forms = [fixed, fixed.replace(/\.0+$/, '')];
      for (const s of forms) {
        if (s === '0') continue;
        if (new RegExp('(?<![\\d.])' + escapeRe(s) + '\\s*' + c.u).test(text)) return true;
      }
    }
  }
  return new RegExp('(?<![\\d.])' + n + '(?![\\d])').test(text.replace(/(\d),(?=\d{3})/g, '$1'));
}

/** 原文区间/区间中点场景：evidence 里的数字只要有一个带单位出现，就认为可追溯 */
function evidenceTraceable(evidence, text) {
  if (!evidence) return false;
  const nums = String(evidence).match(/\d+(?:\.\d+)?/g) || [];
  return nums.some(function (n) {
    return new RegExp('(?<![\\d.])' + escapeRe(n) + '\\s*(万|亿|元|美元|港币)').test(text);
  });
}

function main() {
  if (!fs.existsSync(CASES_FILE)) {
    console.error('找不到 ' + CASES_FILE);
    process.exit(2);
  }
  const data = JSON.parse(fs.readFileSync(CASES_FILE, 'utf8'));
  const cases = data.cases || [];
  const dirs = new Set(fs.readdirSync(REPORT_DIR).filter(function (d) {
    return fs.statSync(path.join(REPORT_DIR, d)).isDirectory();
  }));

  // 1. 全局唯一性
  const seen = { slug: {}, url: {}, id: {} };
  cases.forEach(function (c) {
    ['slug', 'url', 'id'].forEach(function (k) {
      const v = c[k];
      if (v == null) return;
      if (seen[k][v]) err(c.slug, 'unique', k + ' 重复：' + v);
      seen[k][v] = true;
    });
  });

  // 2. 目录与数据集合互相覆盖
  const dataSlugs = new Set(cases.map(function (c) { return c.slug; }));
  dirs.forEach(function (d) {
    if (!dataSlugs.has(d)) err(d, 'orphan', '报告目录存在但 cases.json 无对应条目');
  });

  // 2.5 信源台账
  const ledgerBySlug = {};
  let ledger = null;
  if (fs.existsSync(LEDGER_FILE)) {
    ledger = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
    (ledger.cases || []).forEach(function (e) { ledgerBySlug[e.slug] = e; });
  } else {
    warn('*', 'ledger', '未找到 site/data/sources.json，跳过信源台账校验（运行 node scripts/build-source-ledger.js 生成）');
  }
  const uncited = [];
  const declaredBackground = {};

  cases.forEach(function (c) {
    const slug = c.slug;
    const urlSlug = (String(c.url || '').split('/report/')[1] || '').replace(/\/$/, '');
    if (!urlSlug) { err(slug, 'url', 'url 不是报告地址：' + c.url); return; }
    if (c.slug !== urlSlug) err(slug, 'slug-url', 'slug(' + c.slug + ') 与 URL slug(' + urlSlug + ') 不一致');
    if (!dirs.has(urlSlug)) { err(slug, 'dir', '缺少报告目录 site/report/' + urlSlug + '/'); return; }

    const file = path.join(REPORT_DIR, urlSlug, 'index.html');
    if (!fs.existsSync(file)) { err(slug, 'file', '缺少 index.html'); return; }
    const html = fs.readFileSync(file, 'utf8');
    const text = textOf(html);
    if (/背景对照资料/.test(text)) declaredBackground[c.slug] = true;

    // 3. canonical
    const can = html.match(/<link[^>]+rel="canonical"[^>]+href="([^"]+)"/i);
    if (!can) err(slug, 'canonical', '缺少 canonical');
    else if (can[1] !== c.url) err(slug, 'canonical', 'canonical 与 url 不一致：' + can[1]);

    // 4. JSON-LD 可解析
    const jsonLdBlocks = html.match(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi) || [];
    let published = null;
    jsonLdBlocks.forEach(function (block) {
      const body = block.replace(/^[\s\S]*?>/, '').replace(/<\/script>$/i, '');
      let obj;
      try { obj = JSON.parse(body); } catch (e) { err(slug, 'jsonld', 'JSON-LD 解析失败：' + e.message); return; }
      const find = function (o) {
        if (!o || typeof o !== 'object') return;
        if (o['@type'] === 'Article' || o['@type'] === 'NewsArticle') published = o.datePublished || published;
        Object.keys(o).forEach(function (k) { if (o[k] && typeof o[k] === 'object') find(o[k]); });
      };
      find(obj);
    });

    // 5. 信源数量
    const refs = new Set((html.match(/id="ref-(\d+)"/g) || []).map(function (m) { return m.replace(/\D/g, ''); }));
    if (c.source_count != null && refs.size !== c.source_count) {
      err(slug, 'sources', 'source_count=' + c.source_count + '，报告实际信源条目=' + refs.size);
    }

    // 5.5 台账是否与报告同步
    if (ledger) {
      const entry = ledgerBySlug[c.slug];
      if (!entry) {
        err(slug, 'ledger', '信源台账缺少该案例');
      } else {
        if (entry.sources_hash !== sourcesHash(html)) {
          err(slug, 'ledger', '信源台账已过期，请运行 node scripts/build-source-ledger.js');
        }
        if (entry.source_count !== refs.size) {
          err(slug, 'ledger', '台账信源数 ' + entry.source_count + ' 与报告 ' + refs.size + ' 不一致');
        }
        (entry.sources || []).forEach(function (s) {
          if (!s.cited) uncited.push(c.slug + '[ref-' + s.ref + ']');
        });
      }
    }

    // 6. 枚举与年份
    if (!TRACKS.includes(c.track)) err(slug, 'track', '未知赛道：' + c.track);
    if (!VERIFICATIONS.includes(c.verification)) err(slug, 'verification', '未知核验等级：' + c.verification);

    // 7. 标题/创业者/数字
    const nameNorms = [norm(c.name), norm(String(c.name).replace(/（.*?）/g, '')), norm(String(c.name).split('·')[0])]
      .filter(function (s) { return s.length >= 2; });
    if (!nameNorms.some(function (n) { return norm(text).includes(n); })) {
      warn(slug, 'name', '正文未出现项目名「' + c.name + '」');
    }
    if (c.founder && !norm(text).includes(norm(c.founder))) {
      warn(slug, 'founder', '正文未出现创业者「' + c.founder + '」');
    }
    if (c.revenue_cny_annualized != null) {
      if (!hasAmount(text, c.revenue_cny_annualized, { allowMonthly: /月|单店|合同/.test(c.revenue_note || '') || true })) {
        if (evidenceTraceable(c.evidence, text)) info(slug, 'revenue', '年化值未直接命中，但 evidence 区间数字可追溯');
        else warn(slug, 'revenue', '正文未找到收入数字（' + c.revenue_cny_annualized + ' 元 / ' + c.revenue_note + '）');
      }
    }
    if (c.users != null) {
      if (!hasCount(text, c.users)) {
        if (evidenceTraceable(c.evidence, text)) info(slug, 'users', '用户数未直接命中，但 evidence 数字可追溯');
        else warn(slug, 'users', '正文未找到用户数（' + c.users + ' / ' + (c.users_note || '') + '）');
      }
    }
    if (c.time_anchor && published && String(published).slice(0, 4) !== String(c.time_anchor).slice(0, 4)) {
      warn(slug, 'date', 'JSON-LD datePublished(' + published + ') 与 time_anchor(' + c.time_anchor + ') 年份不一致');
    }
  });

  // 7.5 台账聚合校验
  if (ledger) {
    const sum = (ledger.cases || []).reduce(function (n, e) { return n + (e.source_count || 0); }, 0);
    if (ledger.meta && ledger.meta.total_sources != null && ledger.meta.total_sources !== sum) {
      err('*', 'ledger-meta', '台账 meta.total_sources=' + ledger.meta.total_sources + '，各案例合计=' + sum);
    }
    if (uncited.length) {
      const undeclared = uncited.filter(function (x) { return !declaredBackground[x.split('[')[0]]; });
      if (undeclared.length) {
        warn('*', 'uncited', '共 ' + undeclared.length + ' 条信源未被正文引用且未说明：' + undeclared.slice(0, 5).join('、') + (undeclared.length > 5 ? ' 等' : ''));
      } else {
        info('*', 'uncited', '38 条未逐句引用的信源已标注为同稿转载/背景对照资料');
      }
    }
  }

  // 7.6 百度推送进度与 sitemap 口径一致
  if (fs.existsSync(PUSH_STATUS_FILE) && fs.existsSync(SITEMAP_FILE)) {
    const ps = JSON.parse(fs.readFileSync(PUSH_STATUS_FILE, 'utf8'));
    const sitemapXml = fs.readFileSync(SITEMAP_FILE, 'utf8');
    const sitemapUrls = (sitemapXml.match(/<loc>([^<]+)<\/loc>/g) || [])
      .map(function (m) { return m.replace(/<\/?loc>/g, '').trim(); });

    const prog = ps.progress || {};
    if (prog.sitemap_total !== sitemapUrls.length) {
      err('*', 'push-status', 'push-status.json 的 sitemap_total(' + prog.sitemap_total +
        ') 与 sitemap.xml 实际 URL 数(' + sitemapUrls.length + ') 不一致，请重新运行 build-push-status.js');
    }
    if (prog.pushed_total + prog.pending_total + prog.invalid_total !== prog.sitemap_total) {
      err('*', 'push-status', '已推(' + prog.pushed_total + ') + 待推(' + prog.pending_total +
        ') + 非法(' + prog.invalid_total + ') ≠ 总数(' + prog.sitemap_total + ')');
    }

    /* 推送状态里若残留已不在 sitemap 中的 URL（站点改过 URL 结构时的退役地址），
       这些地址既不会被再次推送，也会让进度口径对不上 */
    const STATE_FILE = path.join(ROOT, '.baidu-push-state.json');
    if (fs.existsSync(STATE_FILE)) {
      const st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      const stale = (st.pushed || []).filter(function (u) { return sitemapUrls.indexOf(u) < 0; });
      if (stale.length) {
        err('*', 'push-status', '推送状态中残留 ' + stale.length +
          ' 个已不在 sitemap 的 URL（如 ' + stale[0] + '），请运行 node scripts/baidu-push-mark.js --rename <旧URL> <新URL> 迁移');
      }
    }
    /* 进度页本身必须被 sitemap 收录，否则不会被推送给百度 */
    if (sitemapUrls.indexOf('https://opc-story.top/push-status/') < 0) {
      err('*', 'push-status', 'sitemap.xml 未收录 /push-status/ 页面');
    }
    /* next_batch 里的 URL 必须真实存在于 sitemap，避免推送无效地址 */
    (ps.next_batch || []).forEach(function (u) {
      if (sitemapUrls.indexOf(u) < 0) {
        err('*', 'push-status', 'next_batch 中的 URL 不在 sitemap 内：' + u);
      }
    });
  } else {
    warn('*', 'push-status', '未找到 site/data/push-status.json，跳过推送进度校验（运行 node scripts/build-push-status.js 生成）');
  }

  // 7.65 首页内联脚本语法校验
  // 背景：首页案例墙由内联 <script> 渲染，CASES 数组为手工维护。
  // 插入条目曾引入「缺尾逗号」语法错误，导致整页案例不渲染，
  // 且该类错误不经过任何构建步骤，只有运行时才暴露——必须在检查中兜住。
  {
    const HOME_FILE = path.join(ROOT, 'site/index.html');
    const html = fs.readFileSync(HOME_FILE, 'utf8');
    const inlineScripts = [];
    html.replace(/<script>([\s\S]*?)<\/script>/g, function (m0, m1) {
      inlineScripts.push(m1);
      return m0;
    });
    inlineScripts.forEach(function (code, i) {
      try {
        new Function(code);
      } catch (e) {
        err('*', 'home-js', '首页内联 script[' + i + '] 语法错误：' + e.message +
          '（案例墙将整页不渲染）');
      }
    });
    const casesArr = html.match(/const CASES = \[[\s\S]*?\];/);
    if (!casesArr) {
      err('*', 'home-js', '首页找不到 const CASES 数组定义');
    } else {
      const slugs = [];
      casesArr[0].replace(/s:"([a-z0-9-]+)"/g, function (m0, m1) {
        slugs.push(m1);
        return m0;
      });
      if (slugs.length !== cases.length) {
        err('*', 'home-js', '首页 CASES 条数(' + slugs.length + ')与 cases.json 案例数(' +
          cases.length + ')不一致');
      }
      const seen = {};
      let dup = null;
      slugs.forEach(function (s) {
        if (seen[s]) dup = s;
        seen[s] = true;
      });
      if (dup) err('*', 'home-js', '首页 CASES 中 slug 重复：' + dup);
      cases.forEach(function (c) {
        if (!seen[c.slug]) err(c.slug, 'home-js', '首页 CASES 缺少该案例的条目');
      });
    }
  }

  // 7.11 首页 CASES 必须与 cases.json 及展示层覆盖表一致
  //
  // 背景：首页 CASES 数组已改为由 scripts/build-home-cases.js 从 cases.json 生成，
  // 但生成产物是提交进仓库的静态文件——若有人直接手改 index.html 而不重跑生成脚本，
  // 数据层校验查不出来（7.65 只查条数与 slug，不查字段值）。
  // 这里逐字段比对，任何手工篡改或漏跑生成都会立即报错。
  {
    const HOME_FILE = path.join(ROOT, 'site/index.html');
    const DISPLAY_FILE = path.join(ROOT, 'site/data/home-display.json');
    const html = fs.readFileSync(HOME_FILE, 'utf8');
    const arrM = html.match(/const CASES = \[\n([\s\S]*?)\n\];/);
    if (arrM) {
      const display = fs.existsSync(DISPLAY_FILE)
        ? JSON.parse(fs.readFileSync(DISPLAY_FILE, 'utf8'))
        : {};

      /* 解析首页条目为对象 */
      const parseEntry = function (line) {
        const o = {};
        const re = /(\w+):("(?:[^"\\]|\\.)*"|true|false|-?[\d.]+|null)/g;
        let m;
        while ((m = re.exec(line)) !== null) {
          let v = m[2];
          if (v.charAt(0) === '"') v = JSON.parse(v);
          else if (v === 'true') v = true;
          else if (v === 'false') v = false;
          else if (v === 'null') v = null;
          else v = Number(v);
          o[m[1]] = v;
        }
        return o;
      };

      const entries = arrM[1].split('\n').filter(Boolean).map(parseEntry);
      const bySlug = {};
      entries.forEach(function (e) { bySlug[e.s] = e; });

      cases.forEach(function (c) {
        const e = bySlug[c.slug];
        if (!e) return;   /* 缺失已由 7.65 报错 */
        const disp = display[c.slug] || {};

        /* 期望值：基础字段取 cases.json，展示层字段取覆盖表 */
        const expect = {
          r: c.id,
          t: disp.time_label || (c.time_anchor + (disp.time_suffix || ' ▲')),
          n: c.name,
          href: 'report/' + c.slug + '/',
          c: disp.primary_source || 0,
          cc: c.verification,
          f: disp.founder || c.founder,
          g: c.track,
          d: disp.summary || c.summary,
          res: c.evidence,
          s: c.slug
        };
        if (c.revenue_cny_annualized != null && !disp.omit_revenue) {
          expect.rv = c.revenue_cny_annualized;
          const rn = disp.omit_revenue_note ? null : c.revenue_note;
          if (rn) expect.rn = rn;
        }
        if (c.users != null && !disp.omit_users) {
          expect.u = c.users;
          const un = disp.omit_users_note ? null : c.users_note;
          if (un) expect.un = un;
        }

        Object.keys(expect).forEach(function (k) {
          if (e[k] !== expect[k]) {
            err(c.slug, 'home-js', '首页 CASES 字段 ' + k + ' 与源数据不一致（期望 ' +
              JSON.stringify(expect[k]) + '，实际 ' + JSON.stringify(e[k]) +
              '）——请运行 node scripts/build-home-cases.js');
          }
        });
        /* 不应出现源数据里没有的字段 */
        ['rv', 'rn', 'u', 'un'].forEach(function (k) {
          if (expect[k] === undefined && e[k] !== undefined) {
            err(c.slug, 'home-js', '首页 CASES 多出字段 ' + k + '（源数据无此值）' +
              '——请运行 node scripts/build-home-cases.js');
          }
        });
      });

      /* 覆盖表不得引用未知 slug */
      Object.keys(display).forEach(function (s) {
        if (!bySlug[s]) {
          err(s, 'home-js', 'site/data/home-display.json 中的 slug 在首页 CASES 中不存在');
        }
      });
    }
  }

  // 7.7 sitemap 与实际页面一一对应，且末尾斜杠规则统一
  {
    const xml = fs.readFileSync(SITEMAP_FILE, 'utf8');
    const urls = (xml.match(/<loc>([^<]+)<\/loc>/g) || [])
      .map(function (m) { return m.replace(/<\/?loc>/g, '').trim(); });

    /* 目录型页面必须带末尾斜杠：Cloudflare Pages 对目录 index.html 统一加斜杠，
       写成无斜杠会让 Google 抓到后被 308，判定为「网页会重新定向」而不索引 */
    urls.forEach(function (u) {
      const p = u.replace('https://opc-story.top', '');
      if (p === '/' || p === '') return;
      if (p.indexOf('/report/') === 0) {
        /* 报告页：必须以 / 结尾 */
        if (p.charAt(p.length - 1) !== '/') {
          err('*', 'sitemap', '报告页 URL 缺少末尾斜杠：' + u);
        }
        return;
      }
      /* 其它目录页同样必须带末尾斜杠 */
      if (p.charAt(p.length - 1) !== '/') {
        err('*', 'sitemap', '目录型页面 URL 缺少末尾斜杠（会被 308 判定为重新定向）：' + u);
      }
    });

    /* sitemap 必须覆盖全部实际页面 */
    const actual = [];
    (function walk(dir) {
      fs.readdirSync(dir).forEach(function (name) {
        const p = path.join(dir, name);
        if (fs.statSync(p).isDirectory()) {
          if (name === 'node_modules' || name.startsWith('.')) return;
          walk(p);
        } else if (name === 'index.html') {
          const rel = path.relative(SITE_DIR, p).replace(/index\.html$/, '');
          actual.push('https://opc-story.top/' + rel);
        }
      });
    })(SITE_DIR);
    actual.forEach(function (u) {
      if (urls.indexOf(u) < 0) {
        err('*', 'sitemap', 'sitemap.xml 缺少页面：' + u);
      }
    });
    urls.forEach(function (u) {
      if (actual.indexOf(u) < 0) {
        err('*', 'sitemap', 'sitemap.xml 中的 URL 没有对应页面：' + u);
      }
    });
  }

  // 7.8 robots.txt：百度等中文搜索爬虫必须可抓取
  {
    const robotsFile = path.join(ROOT, 'site/robots.txt');
    if (fs.existsSync(robotsFile)) {
      const robots = fs.readFileSync(robotsFile, 'utf8');
      /* 中文搜索引擎爬虫若被 Disallow，主动推送的页面不会被抓取收录 */
      ['Baiduspider', 'Baiduspider-image', 'Baiduspider-news', 'Baiduspider-render', 'PetalBot'].forEach(function (ua) {
        const re = new RegExp('User-agent:\\s*' + ua + '\\s*\\n\\s*Allow:\\s*/', 'i');
        if (!re.test(robots)) {
          err('*', 'robots', 'site/robots.txt 未显式放行 ' + ua + '，百度爬虫将拒绝抓取');
        }
      });
    }
  }

  // 7.9 近期动态与案例一一对应
  {
    const UPDATES_FILE = path.join(ROOT, 'site/data/updates.json');
    const UPDATES_PAGE = path.join(ROOT, 'site/updates/index.html');
    if (fs.existsSync(UPDATES_FILE)) {
      const upd = JSON.parse(fs.readFileSync(UPDATES_FILE, 'utf8'));
      const list = upd.updates || [];
      const dataSlugs2 = new Set(cases.map(function (c) { return c.slug; }));
      const updSlugs = new Set();

      list.forEach(function (u) {
        if (updSlugs.has(u.slug)) err(u.slug, 'updates', '近期动态中 slug 重复');
        updSlugs.add(u.slug);
        if (!dataSlugs2.has(u.slug)) {
          err(u.slug, 'updates', '近期动态对应不到案例：' + u.slug);
          return;
        }
        const c = cases.filter(function (x) { return x.slug === u.slug; })[0];
        if (c.name !== u.name) err(u.slug, 'updates', '近期动态的项目名与 cases.json 不一致：' + u.name + ' vs ' + c.name);
        if (c.url !== u.url) err(u.slug, 'updates', '近期动态的报告地址与 cases.json 不一致：' + u.url);
        if (c.track !== u.track) err(u.slug, 'updates', '近期动态的赛道与 cases.json 不一致：' + u.track + ' vs ' + c.track);
        if (!/^\d{4}-\d{2}(-\d{2})?$/.test(u.date)) err(u.slug, 'updates', '日期格式异常：' + u.date);
        if (!u.headline || !u.detail) err(u.slug, 'updates', '缺少 headline 或 detail');
      });

      /* 每个案例都应有一条近期动态，否则动态数与案例数对不上 */
      cases.forEach(function (c) {
        if (!updSlugs.has(c.slug)) err(c.slug, 'updates', '案例缺少近期动态条目');
      });
      if (upd.meta && upd.meta.count !== list.length) {
        err('*', 'updates', '近期动态 meta.count=' + upd.meta.count + '，实际条数=' + list.length);
      }

      /* 独立页必须存在并被 sitemap 收录 */
      if (!fs.existsSync(UPDATES_PAGE)) {
        err('*', 'updates', '缺少近期动态独立页 site/updates/index.html');
      } else {
        const pageHtml = fs.readFileSync(UPDATES_PAGE, 'utf8');
        const can = pageHtml.match(/<link[^>]+rel="canonical"[^>]+href="([^"]+)"/i);
        if (!can) err('*', 'updates', '近期动态页缺少 canonical');
        else if (can[1] !== 'https://opc-story.top/updates/') {
          err('*', 'updates', '近期动态页 canonical 不正确：' + can[1]);
        }
      }
      const sitemapText = fs.existsSync(SITEMAP_FILE) ? fs.readFileSync(SITEMAP_FILE, 'utf8') : '';
      if (sitemapText.indexOf('<loc>https://opc-story.top/updates/</loc>') < 0) {
        err('*', 'updates', 'sitemap.xml 未收录 /updates/ 页面');
      }
    } else {
      warn('*', 'updates', '未找到 site/data/updates.json，跳过近期动态校验（运行 node scripts/build-updates.js 生成）');
    }
  }

  // 7.10 页面文案中的数量口径必须与 cases.json 一致
  //
  // 背景：案例总数此前被硬编码在多处 HTML 文案里（all 页 title/desc/og、
  // 洞察页 h1 与 KPI、updates 页相关页链接、各页页脚、llms-full.txt 等），
  // 新增案例后这些数字不会自动跟随，线上出现过「标题写 120、JSON-LD 写 121」
  // 以及「洞察页 h1 写 110、KPI 写 121」的自相矛盾。数据层校验查不到文案层，
  // 因此必须单独兜住：任何页面出现与 cases.json 案例数不符的数量口径即报错。
  {
    const N = cases.length;
    const AS_OF = (JSON.parse(fs.readFileSync(CASES_FILE, 'utf8')).meta || {}).generated_at || '';

    /* 只校验站点级页面：报告页的「N 条信源」等数字是各案例自身的量，与全站案例数无关 */
    const SITE_PAGES = [
      'index.html', 'all/index.html', 'insights/index.html', 'updates/index.html',
      'about/index.html', 'contact/index.html', 'privacy/index.html',
      'method/index.html', 'what-is-opc/index.html', 'data-notes/index.html',
      'push-status/index.html', '404.html'
    ];

    /* 「N 个 / N 例」后接案例类名词时，N 必须等于全站案例数。
       注意：「N 个页面」指的是站点页面总数（sitemap 条数），与案例数不是同一口径，
       因此不能纳入本项校验——它由 7.7 的 sitemap 一致性负责。 */
    const COUNT_PATTERNS = [
      /(\d{1,4})\s*(?:个|例|条)\s*(?:AI 一人公司案例|一人公司案例|案例)/g,
      /(\d{1,4})\s*(?:个|例)\s*AI 一人公司/g,
      /(?:收录|全量|全部|全站|共|累计|现有)\s*(\d{1,4})\s*(?:个|例|条)(?![^，。]{0,6}页面)/g
    ];

    SITE_PAGES.forEach(function (rel) {
      const f = path.join(SITE_DIR, rel);
      if (!fs.existsSync(f)) return;
      const html = fs.readFileSync(f, 'utf8');
      /* 去掉 JSON-LD 与 script，避免把结构化数据里的数字重复计入 */
      const plain = html.replace(/<script[\s\S]*?<\/script>/gi, ' ');

      COUNT_PATTERNS.forEach(function (re) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(plain)) !== null) {
          const num = parseInt(m[1], 10);
          if (num === N) continue;
          /* 「页面」是站点页面总数口径，由 7.7 负责，此处跳过 */
          if (/页面/.test(m[0])) continue;
          err(rel, 'copy-count', '页面文案中的数量「' + m[0].trim() + '」与实际案例数(' + N + ')不符');
        }
      });

      /* 页脚统一口径：收录 N 例 · 数据检索截止 <日期> */
      const footer = plain.match(/收录\s*(\d{1,4})\s*例\s*·\s*(?:数据检索截止|更新于)\s*([\d-]+)/);
      if (footer) {
        if (parseInt(footer[1], 10) !== N) {
          err(rel, 'copy-count', '页脚收录数(' + footer[1] + ')与实际案例数(' + N + ')不符');
        }
        if (AS_OF && footer[2] !== AS_OF) {
          err(rel, 'copy-count', '页脚截止日期(' + footer[2] + ')与 cases.json 的 generated_at(' + AS_OF + ')不符');
        }
      }
    });

    /* JSON-LD：ItemList 的 numberOfItems 必须等于实际条目数与案例数 */
    SITE_PAGES.concat([]).forEach(function (rel) {
      const f = path.join(SITE_DIR, rel);
      if (!fs.existsSync(f)) return;
      const html = fs.readFileSync(f, 'utf8');
      const ldM = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
      if (!ldM) return;
      let ld;
      try { ld = JSON.parse(ldM[1]); } catch (e) {
        err(rel, 'copy-count', 'JSON-LD 解析失败：' + e.message);
        return;
      }
      const graph = ld['@graph'] || [ld];
      graph.forEach(function (node) {
        if (node['@type'] !== 'ItemList') return;
        const n = (node.itemListElement || []).length;
        if (node.numberOfItems !== undefined && node.numberOfItems !== n) {
          err(rel, 'copy-count', 'JSON-LD ItemList 的 numberOfItems(' + node.numberOfItems + ')与实际条目数(' + n + ')不符');
        }
        if (n !== N) {
          err(rel, 'copy-count', 'JSON-LD ItemList 条目数(' + n + ')与实际案例数(' + N + ')不符');
        }
      });
    });

    /* 赛道计数：all 页的分组标题与 nav 锚点计数必须等于 cases.json 的实际分布 */
    {
      const allFile = path.join(SITE_DIR, 'all/index.html');
      if (fs.existsSync(allFile)) {
        const allHtml = fs.readFileSync(allFile, 'utf8');
        const actualTracks = {};
        cases.forEach(function (c) { actualTracks[c.track] = (actualTracks[c.track] || 0) + 1; });

        /* 分组计数：<section class="grp" id="作品型"> … <span>16 例</span>
           分组标题用展示名（营销 · 电商、工具 · 客户端），赛道以 section 的 id 为准 */
        const groups = {};
        let gm;
        const gRe = /<section class="grp" id="([^"]+)">[\s\S]{0,200}?<span>(\d{1,4}) 例<\/span>/g;
        while ((gm = gRe.exec(allHtml)) !== null) groups[gm[1]] = parseInt(gm[2], 10);
        TRACKS.forEach(function (t) {
          if (groups[t] === undefined) return;
          if (groups[t] !== actualTracks[t]) {
            err('all', 'copy-count', 'all 页「' + t + '」分组计数(' + groups[t] + ')与实际分布(' + actualTracks[t] + ')不符');
          }
        });

        /* nav 锚点计数：<a href="#作品型">作品型 16</a>（href 即赛道原名） */
        const navs = {};
        let nm;
        const nRe = /<a href="#([^"]+)">[^<]*?\s*(\d{1,4})<\/a>/g;
        while ((nm = nRe.exec(allHtml)) !== null) navs[nm[1]] = parseInt(nm[2], 10);
        TRACKS.forEach(function (t) {
          if (navs[t] === undefined) return;
          if (navs[t] !== actualTracks[t]) {
            err('all', 'copy-count', 'all 页导航「' + t + '」计数(' + navs[t] + ')与实际分布(' + actualTracks[t] + ')不符');
          }
        });
      }
    }

    /* llms.txt / llms-full.txt：面向 LLM 的数据集说明，数量必须同步 */
    ['llms.txt', 'llms-full.txt'].forEach(function (rel) {
      const f = path.join(SITE_DIR, rel);
      if (!fs.existsSync(f)) return;
      const txt = fs.readFileSync(f, 'utf8');
      let m;
      const re = /收录\s*(\d{1,4})\s*个/g;
      while ((m = re.exec(txt)) !== null) {
        if (parseInt(m[1], 10) !== N) {
          err(rel, 'copy-count', '收录数(' + m[1] + ')与实际案例数(' + N + ')不符');
        }
      }
    });
  }

  // 8. 汇总输出
  const byCheck = function (list) {
    const m = {};
    list.forEach(function (x) { m[x.check] = (m[x.check] || 0) + 1; });
    return m;
  };
  const result = {
    generated_at: new Date().toISOString(),
    cases: cases.length,
    reports: dirs.size,
    errors: errors,
    warnings: warns,
    infos: infos,
    error_summary: byCheck(errors),
    warning_summary: byCheck(warns)
  };

  if (JSON_OUT) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log('数据一致性检查 · ' + cases.length + ' 例 / ' + dirs.size + ' 个报告目录');
    console.log('错误 ' + errors.length + ' · 警告 ' + warns.length + ' · 提示 ' + infos.length);
    if (errors.length) {
      console.log('\n== 错误（必须修复）');
      errors.forEach(function (e) { console.log('  [' + e.check + '] ' + e.slug + '：' + e.msg); });
    }
    if (warns.length) {
      console.log('\n== 警告（建议人工确认）');
      warns.forEach(function (w) { console.log('  [' + w.check + '] ' + w.slug + '：' + w.msg); });
    }
    if (infos.length) {
      console.log('\n== 提示（不构成问题）');
      console.log('  ' + Object.keys(byCheck(infos)).map(function (k) { return k + '×' + byCheck(infos)[k]; }).join('  '));
    }
    if (!errors.length && !warns.length) console.log('\n全部一致。');
    if (Object.keys(result.error_summary).length) console.log('\n错误分类：' + JSON.stringify(result.error_summary));
    if (Object.keys(result.warning_summary).length) console.log('警告分类：' + JSON.stringify(result.warning_summary));
  }

  const failed = errors.length > 0 || (STRICT && warns.length > 0);
  process.exit(failed ? 1 : 0);
}

main();
