#!/usr/bin/env node
/**
 * 首页案例墙数据生成器
 *
 * 从 site/data/cases.json 派生 site/index.html 内的 const CASES 数组。
 *
 * 背景：案例墙此前靠手工维护 121 条内联数据，与 cases.json 双份维护。
 * 历史上已两次踩坑——插入条目落在末项之后导致缺尾逗号，整页案例 0 渲染；
 * 以及 4 条案例漏同步、4 条 slug 迁移前的死条目残留。
 *
 * 字段职责：
 *   - 基础字段（name / track / summary / evidence / users / revenue /
 *     revenue_note / users_note / verification / id）一律以 cases.json 为权威源；
 *   - 首页展示层专属信息（更详细的创始人介绍、摘要、时间锚点的语义标记
 *     如 ▲/✓/推算/约）放在 site/data/home-display.json 里覆盖，
 *     因为 cases.json 是索引用精简版，首页需要更丰富的展示文案。
 *
 * 用法：node scripts/build-home-cases.js [--check]
 *   --check 只比对不写入，漂移时以非 0 退出（供 CI 使用）
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CASES_FILE = path.join(ROOT, 'site/data/cases.json');
const DISPLAY_FILE = path.join(ROOT, 'site/data/home-display.json');
const HOME_FILE = path.join(ROOT, 'site/index.html');

/* 首页 CASES 数组在 index.html 中的位置标记。
   用显式标记而非正则猜测，避免误伤其它 const 数组。 */
const BEGIN = 'const CASES = [';
const END = '];';

/** 生成一条 CASES 记录，字段顺序与既有内联数据保持一致 */
function buildEntry(c, disp) {
  disp = disp || {};

  /* 时间展示：默认 time_anchor + ' ▲'；覆盖表可指定后缀或完整展示值 */
  const t = disp.time_label || (c.time_anchor + (disp.time_suffix || ' ▲'));

  const e = { r: c.id };

  /* 收入：仅在 cases.json 有值且未被显式抑制时输出 */
  if (c.revenue_cny_annualized != null && !disp.omit_revenue) {
    e.rv = c.revenue_cny_annualized;
    const rn = disp.omit_revenue_note ? null : c.revenue_note;
    if (rn) e.rn = rn;
  }

  /* 用户：同上 */
  if (c.users != null && !disp.omit_users) {
    e.u = c.users;
    const un = disp.omit_users_note ? null : c.users_note;
    if (un) e.un = un;
  }

  e.t = t;
  e.n = c.name;
  e.href = 'report/' + c.slug + '/';
  /* c：主信源编号（指向报告页中的 ref-N），0 表示无主信源标记。
     保留恒定输出，避免同一份数据出现两种形态。 */
  e.c = disp.primary_source || 0;
  /* cc：信源核验等级，等价于 cases.json 的 verification */
  e.cc = c.verification;
  e.f = disp.founder || c.founder;
  e.g = c.track;
  e.d = disp.summary || c.summary;
  e.res = c.evidence;
  e.s = c.slug;

  return e;
}

/** 序列化为紧凑单行对象，与既有内联风格一致 */
function serialize(e) {
  const parts = [];
  Object.keys(e).forEach(function (k) {
    const v = e[k];
    if (v === null || v === undefined) return;
    if (typeof v === 'number') parts.push(k + ':' + v);
    else if (typeof v === 'boolean') parts.push(k + ':' + v);
    else parts.push(k + ':' + JSON.stringify(v));
  });
  return '{' + parts.join(',') + '}';
}

function main() {
  const checkOnly = process.argv.indexOf('--check') >= 0;

  if (!fs.existsSync(CASES_FILE)) {
    console.error('缺少 ' + CASES_FILE);
    process.exit(1);
  }
  const cases = JSON.parse(fs.readFileSync(CASES_FILE, 'utf8')).cases;
  const display = fs.existsSync(DISPLAY_FILE)
    ? JSON.parse(fs.readFileSync(DISPLAY_FILE, 'utf8'))
    : {};

  /* 覆盖表不得引用未知 slug，否则会静默失效 */
  const slugs = {};
  cases.forEach(function (c) { slugs[c.slug] = true; });
  const unknown = Object.keys(display).filter(function (s) { return !slugs[s]; });
  if (unknown.length) {
    console.error('home-display.json 含有 cases.json 中不存在的 slug：' + unknown.join(', '));
    process.exit(1);
  }

  /* 顺序沿用 cases.json 的数组顺序——它本身已是展示顺序
     （新案例插在语义相近的位置，而非按 id 追加）。
     前端渲染前会按时间锚点/收入/用户重新排序，数组顺序不影响呈现，
     但保持一致可让 diff 最小、便于人工复核。 */
  const ordered = cases;

  const lines = ordered.map(function (c) {
    return serialize(buildEntry(c, display[c.slug]));
  });

  const block = 'const CASES = [\n' + lines.join(',\n') + '\n];';

  const html = fs.readFileSync(HOME_FILE, 'utf8');
  const start = html.indexOf(BEGIN);
  if (start < 0) {
    console.error('site/index.html 中未找到 ' + BEGIN);
    process.exit(1);
  }
  const bodyStart = start + BEGIN.length;
  const end = html.indexOf('\n' + END, bodyStart);
  if (end < 0) {
    console.error('site/index.html 中未找到 CASES 数组的结束标记');
    process.exit(1);
  }

  const next = html.slice(0, bodyStart) + '\n' + lines.join(',\n') + html.slice(end);

  if (next === html) {
    console.log('首页 CASES 已是最新（' + lines.length + ' 例），无变化');
    return;
  }

  if (checkOnly) {
    console.error('首页 CASES 与 cases.json 不同步：需重新运行 node scripts/build-home-cases.js');
    process.exit(1);
  }

  fs.writeFileSync(HOME_FILE, next);
  console.log('已生成首页 CASES（' + lines.length + ' 例）');
}

main();
