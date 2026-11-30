#!/usr/bin/env node
/**
 * 生成「近期动态」数据 site/data/updates.json。
 *
 * 数据来源：各案例报告页的 11 月一手实测与最新披露，逐条提炼为
 * 日期 / 一句话动态 / 展开说明 / 代表性指标，并标注赛道与动态性质。
 *
 * 与其它派生数据的区别：updates.json 的内容是人工核验后的文字结论，
 * 不是从 cases.json 计算出来的。因此本脚本只做三件事——
 *   1. 读入人工维护的底稿 site/data/updates-source.json
 *   2. 从 cases.json 补齐 track 等字段（避免两处各写一份赛道）
 *   3. 校验完整性并写出 updates.json
 *
 * 用法：node scripts/build-updates.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SITE = path.join(ROOT, 'site');
const CASES_FILE = path.join(SITE, 'data', 'cases.json');
const SOURCE_FILE = path.join(SITE, 'data', 'updates-source.json');
const OUT_FILE = path.join(SITE, 'data', 'updates.json');

/* 动态性质：
 *   milestone — 里程碑事件（融资、平台上线、榜单、获奖等）
 *   growth     — 数据增长（星标、用户、播放、粉丝、营收等指标变化）
 *   status     — 主体与运营状态（工商、官网在架、版本发布、平台榜单）
 *   risk       — 风险与停滞（吊销、停更、差评、静默、放缓）
 *   quiet      — 11 月无新披露，仅数据检索截止
 */
const NATURES = ['milestone', 'growth', 'status', 'risk', 'quiet'];

const cases = JSON.parse(fs.readFileSync(CASES_FILE, 'utf8')).cases || [];
const bySlug = {};
cases.forEach(function (c) { bySlug[c.slug] = c; });

if (!fs.existsSync(SOURCE_FILE)) {
  console.error('找不到 ' + SOURCE_FILE);
  process.exit(2);
}
const source = JSON.parse(fs.readFileSync(SOURCE_FILE, 'utf8'));
const items = source.updates || [];

const errors = [];
const seen = {};

const out = items.map(function (u) {
  const c = bySlug[u.slug];
  if (!c) errors.push('未知 slug：' + u.slug);
  if (seen[u.slug]) errors.push('slug 重复：' + u.slug);
  seen[u.slug] = true;
  if (!/^\d{4}-\d{2}(-\d{2})?$/.test(u.date)) errors.push('日期格式异常：' + u.slug + ' ' + u.date);
  if (!u.headline) errors.push('缺少 headline：' + u.slug);
  if (!u.detail) errors.push('缺少 detail：' + u.slug);
  if (NATURES.indexOf(u.nature) < 0) errors.push('nature 非法：' + u.slug + ' ' + u.nature);
  return {
    slug: u.slug,
    name: c ? c.name : u.name,
    url: c ? c.url : 'https://opc-story.top/report/' + u.slug + '/',
    track: c ? c.track : null,
    date: u.date,
    nature: u.nature,
    headline: u.headline,
    detail: u.detail,
    metric: u.metric || '',
  };
});

/* 底稿必须覆盖全部案例，否则洞察页的动态列表会与案例总数对不上 */
const missing = cases.filter(function (c) { return !seen[c.slug]; });
if (missing.length) {
  errors.push('以下案例缺少近期动态：' + missing.map(function (c) { return c.slug; }).join('、'));
}

if (errors.length) {
  console.error('近期动态数据校验未通过：');
  errors.forEach(function (e) { console.error('  - ' + e); });
  process.exit(1);
}

/* 排序：日期倒序；同日按 slug 字母序，保证输出稳定 */
out.sort(function (a, b) {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
});

const natureCount = {};
out.forEach(function (u) { natureCount[u.nature] = (natureCount[u.nature] || 0) + 1; });

const body = {
  meta: {
    generated_at: new Date().toISOString().slice(0, 10),
    site: 'OPC Story',
    period: '2026-11',
    period_label: '2026 年 11 月',
    count: out.length,
    natures: NATURES,
    nature_count: natureCount,
    note: '逐条来自各案例报告页的 11 月一手实测与最新披露；' +
      'quiet 表示 11 月未见新的对外披露、仅数据检索截止，已在说明中标注最近一次披露时点。',
  },
  updates: out,
};

/**
 * generated_at 只在内容实际变化时更新。
 * 否则每次 CI 跑都会产生一处 diff，导致「派生数据无漂移」检查误报。
 */
function finalize(body) {
  if (fs.existsSync(OUT_FILE)) {
    try {
      const prev = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'));
      const strip = function (o) {
        const c = JSON.parse(JSON.stringify(o));
        if (c && c.meta) delete c.meta.generated_at;
        return JSON.stringify(c);
      };
      if (strip(prev) === strip(body) && prev.meta && prev.meta.generated_at) {
        body.meta.generated_at = prev.meta.generated_at;
        console.log('内容未变化，保留原 generated_at：' + body.meta.generated_at);
      }
    } catch (e) { /* 旧文件损坏时按新内容写入 */ }
  }
  fs.writeFileSync(OUT_FILE, JSON.stringify(body, null, 2) + '\n');
}

finalize(body);
console.log(
  '已生成 ' + OUT_FILE + '（' + out.length + ' 条）\n' +
  '性质分布：' + JSON.stringify(natureCount)
);
