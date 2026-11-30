#!/usr/bin/env node
/**
 * 把「近期动态」页面接入全站各入口。
 *
 * 接入点：
 *   - site/index.html      侧边指南导航 + 页脚
 *   - site/all/index.html  页脚
 *   - site/report 各报告页 页脚
 *   - site/llms.txt        顶部索引
 *   - site/llms-full.txt   「站点其他页面」一行
 *
 * 幂等：重复运行不会重复插入。
 *
 * 用法：node scripts/sync-updates-page.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SITE = path.join(ROOT, 'site');
const REPORT_DIR = path.join(SITE, 'report');

const PAGE_PATH = '/updates/';
const PAGE_URL = 'https://opc-story.top' + PAGE_PATH;

/* ---------- 1. llms.txt / llms-full.txt ---------- */
{
  const f = path.join(SITE, 'llms.txt');
  if (fs.existsSync(f)) {
    let h = fs.readFileSync(f, 'utf8');
    if (h.indexOf(PAGE_URL) < 0) {
      const line = '> 近期动态（110 例的 2026-11 逐条进展：里程碑、数据增长、主体状态、风险与无新披露，可筛选）：' +
        PAGE_URL + '\n';
      h = h.replace('> 方法论（建议优先阅读）：', line + '> 方法论（建议优先阅读）：');
      fs.writeFileSync(f, h);
      console.log('llms.txt：已加入索引');
    } else {
      console.log('llms.txt：已存在，跳过');
    }
  }

  const f2 = path.join(SITE, 'llms-full.txt');
  if (fs.existsSync(f2)) {
    let h = fs.readFileSync(f2, 'utf8');
    if (h.indexOf(PAGE_URL) < 0) {
      h = h.replace(
        /^(> 站点其他页面：.*)$/m,
        '$1 ｜ 近期动态 ' + PAGE_URL
      );
      fs.writeFileSync(f2, h);
      console.log('llms-full.txt：已加入索引');
    } else {
      console.log('llms-full.txt：已存在，跳过');
    }
  }
}

/* ---------- 2. index.html 侧边导航 + 页脚 ---------- */
{
  const f = path.join(SITE, 'index.html');
  let h = fs.readFileSync(f, 'utf8');

  /* 侧边指南导航：加入「近期动态」 */
  if (h.indexOf('<b>GUIDE 06</b>近期动态') < 0) {
    h = h.replace(
      /(<nav class="side-guides" aria-label="指南">[\s\S]*?)(<\/nav>)/,
      '$1\n  <a href="updates/"><b>GUIDE 06</b>近期动态</a>$2'
    );
    console.log('index.html：侧边导航已加入「近期动态」');
  }

  /* 顶部快捷按钮 */
  if (h.indexOf('class="fbtn" href="updates/"') < 0) {
    h = h.replace(
      /(<a class="fbtn" href="insights\/"[^>]*>数据洞察<\/a>)/,
      '$1\n    <a class="fbtn" href="updates/" style="text-decoration:none">近期动态</a>'
    );
    console.log('index.html：顶部按钮已加入「近期动态」');
  }

  /* 页脚链接 */
  if (h.indexOf('<a href="updates/">近期动态</a>') < 0) {
    h = h.replace(
      /(<a href="insights\/">数据洞察<\/a>)/,
      '$1\n      <a href="updates/">近期动态</a>'
    );
    console.log('index.html：页脚已加入「近期动态」');
  }

  fs.writeFileSync(f, h);
}

/* ---------- 3. all 页与报告页页脚 ---------- */
{
  const targets = [];
  const allFile = path.join(SITE, 'all', 'index.html');
  if (fs.existsSync(allFile)) targets.push({ f: allFile, rel: '/updates/' });

  if (fs.existsSync(REPORT_DIR)) {
    fs.readdirSync(REPORT_DIR).forEach(function (d) {
      const p = path.join(REPORT_DIR, d, 'index.html');
      if (fs.existsSync(p)) targets.push({ f: p, rel: '../../updates/' });
    });
  }

  let n = 0;
  targets.forEach(function (t) {
    let h = fs.readFileSync(t.f, 'utf8');
    if (h.indexOf('href="' + t.rel + '"') >= 0) return;
    /* 在页脚第一个链接之后追加，避免破坏原有的分隔符结构 */
    const re = /(<footer[^>]*>[\s\S]*?<a href="[^"]*">[^<]*<\/a>)/;
    if (!re.test(h)) return;
    h = h.replace(re, '$1 · <a href="' + t.rel + '">近期动态</a>');
    fs.writeFileSync(t.f, h);
    n++;
  });
  console.log('页脚：已为 ' + n + ' 个页面加入「近期动态」链接');
}
