'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const htmlPath = path.join(__dirname, '..', 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const coreMatch = html.match(/<script id="recovery-core">([\s\S]*?)<\/script>/);
const uiMatch = html.match(/<script>\s*\(function \(\) \{[\s\S]*?<\/script>\s*<\/body>/);
if (!coreMatch || !uiMatch) throw new Error('没有在 index.html 中找到核心脚本或界面脚本');

const sandbox = { module: { exports: {} } };
vm.runInNewContext(coreMatch[1], sandbox, { filename: 'recovery-core.js' });
const core = sandbox.module.exports;

let passed = 0;
function test(name, run) {
  try {
    run();
    passed += 1;
    console.log('  PASS  ' + name);
  } catch (error) {
    console.error('  FAIL  ' + name);
    throw error;
  }
}
function plan(nowMs, seconds, current, nextMs) {
  return core.calculatePlan({
    nowMs,
    targetMs: nowMs + seconds * 1000,
    current,
    nextMs,
    rules: core.RULES
  });
}
// vm 中创建的对象原型来自另一个 realm，先转成本地普通对象再做严格结构比较。
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

// 2026-12-24 19:03:27，与最初截图中的时刻对应；计算只依赖相对时长。
const NOW = new Date(2026, 11, 24, 19, 3, 27, 0).getTime();
const ONE_ROUND = (137 + 31 * 480) * 1000;

test('样例准点：568 + 32 次恢复正好 600，属于保留正常', () => {
  const p = plan(NOW, ONE_ROUND / 1000, 568, 137000);
  assert.equal(p.status, 'normal');
  assert.equal(p.secondsLeft, 15017);
  assert.equal(core.formatCountdown(p.secondsLeft), '04:10:17');
  assert.equal(p.ticks, 32);
  assert.equal(p.rawForecast, 600);
  assert.equal(p.predicted, 600);
  assert.equal(p.gap, 0);
  assert.equal(p.overflowBy, 0);
  assert.equal(p.reserve, 568);
  assert.equal(p.usable, 0);
  assert.equal(p.secondsAfterTargetToFull, 0);
  assert.equal(p.earliestFullMs, NOW + ONE_ROUND);
});

test('保留过多：未到上限也按原始预计值判定，580 + 32 = 612', () => {
  const p = plan(NOW, 15017, 580, 137000);
  assert.equal(p.status, 'over');
  assert.equal(p.rawForecast, 612);
  assert.equal(p.predicted, 600);
  assert.equal(p.overflowBy, 12);
  assert.equal(p.reserve, 568);
  assert.equal(p.usable, 12);
  assert.equal(p.canAvoidOverflow, true);
  // 用掉 12 点后降到 568，刚好在目标时刻回到 600。
  assert.equal(580 - p.usable + p.recoverableTotal, 600);
  assert.equal(plan(NOW, 15017, 580 - p.usable, 137000).status, 'normal');
});

test('只要超过 1 点就算保留过多，与超出多少无关', () => {
  const p = plan(NOW, 137, 600, 137000);
  assert.equal(p.rawForecast, 601);
  assert.equal(p.status, 'over');
  assert.equal(p.overflowBy, 1);
  assert.equal(p.usable, 1);
  assert.equal(p.canAvoidOverflow, true);
  assert.equal(plan(NOW, 137, 599, 137000).status, 'normal');
});

test('保留较少：到目标 582/600，目标后还需 2 小时 24 分', () => {
  const p = plan(NOW, 15017, 550, 137000);
  assert.equal(p.status, 'low');
  assert.equal(p.rawForecast, 582);
  assert.equal(p.predicted, 582);
  assert.equal(p.gap, 18);
  assert.equal(p.reserve, 568);
  assert.equal(p.usable, 0);
  assert.equal(p.nextAfterTargetMs, 480000);
  assert.equal(p.secondsAfterTargetToFull, 8640);
  assert.equal(p.targetFullAtMs, NOW + ONE_ROUND + 8640 * 1000);
  assert.equal(p.earliestFullMs, p.targetFullAtMs);
});

test('2 小时边界：差 15 点可在 120 分钟内补满，差 16 点超过 2 小时', () => {
  const normal = plan(NOW, 15017, 553, 137000);
  assert.equal(normal.gap, 15);
  assert.equal(normal.secondsAfterTargetToFull, 7200);
  assert.equal(normal.status, 'normal');

  const low = plan(NOW, 15017, 552, 137000);
  assert.equal(low.gap, 16);
  assert.equal(low.secondsAfterTargetToFull, 7680);
  assert.equal(low.status, 'low');
});

test('相位影响：目标后 1 秒就恢复时，差 16 点要 7201 秒，仍超过 2 小时', () => {
  // 距下次恢复 137 秒，目标取 616 秒后：只含一次恢复，且距下一次仅 1 秒。
  const normal = plan(NOW, 616, 584, 137000);
  assert.equal(normal.ticks, 1);
  assert.equal(normal.nextAfterTargetMs, 1000);
  assert.equal(normal.gap, 15);
  assert.equal(normal.secondsAfterTargetToFull, 6721);
  assert.equal(normal.status, 'normal');

  const low = plan(NOW, 616, 583, 137000);
  assert.equal(low.gap, 16);
  assert.equal(low.secondsAfterTargetToFull, 7201);
  assert.equal(low.status, 'low');
});

test('落在目标时刻的恢复点计入，目标后从下一次恢复重新计时', () => {
  const beforeTick = plan(NOW, 136, 599, 137000);
  assert.equal(beforeTick.ticks, 0);
  assert.equal(beforeTick.nextAfterTargetMs, 1000);
  assert.equal(beforeTick.gap, 1);
  assert.equal(beforeTick.secondsAfterTargetToFull, 1);
  assert.equal(beforeTick.status, 'normal');

  const onTick = plan(NOW, 137, 599, 137000);
  assert.equal(onTick.ticks, 1);
  assert.equal(onTick.rawForecast, 600);
  assert.equal(onTick.gap, 0);
  assert.equal(onTick.status, 'normal');

  // 目标前 136 秒 + 还要补 2 点：1 秒后 +1，再 8 分钟后 +1。
  const twoGap = plan(NOW, 136, 598, 137000);
  assert.equal(twoGap.gap, 2);
  assert.equal(twoGap.secondsAfterTargetToFull, 481);
  assert.equal(twoGap.status, 'normal');
});

test('周期边界与 600 次：目标前恢复次数照常计数', () => {
  assert.equal(plan(NOW, 137 + 7 * 480, 568, 137000).ticks, 8);
  assert.equal(plan(NOW, 137 + 7 * 480 - 1, 568, 137000).ticks, 7);

  // 600 次恢复：568 全部用完后从 0 开始，仍可在目标时刻刚好回到 600。
  const p600 = plan(NOW, 137 + 599 * 480, 568, 137000);
  assert.equal(p600.ticks, 600);
  assert.equal(p600.status, 'over');
  assert.equal(p600.overflowBy, 568);
  assert.equal(p600.usable, 568);
  assert.equal(p600.reserve, 0);
  assert.equal(p600.canAvoidOverflow, true);
  assert.equal(plan(NOW, 137 + 599 * 480, 0, 137000).status, 'normal');

  // 601 次恢复：即使当前为 0，到目标时也超过 600，无法用消耗避免过多。
  const p601 = plan(NOW, 137 + 600 * 480, 0, 137000);
  assert.equal(p601.ticks, 601);
  assert.equal(p601.status, 'over');
  assert.equal(p601.overflowBy, 1);
  assert.equal(p601.usable, 0);
  assert.equal(p601.canAvoidOverflow, false);
});

test('当前已满且目标前无恢复：原始预计正好 600，属于正常', () => {
  const p = plan(NOW, 60, 600, 137000);
  assert.equal(p.status, 'normal');
  assert.equal(p.ticks, 0);
  assert.equal(p.rawForecast, 600);
  assert.equal(p.gap, 0);
  assert.equal(p.reserve, 600);
  assert.equal(p.usable, 0);
  assert.equal(p.earliestFullMs, NOW);
});

test('过去或无效的目标不归入三种心力状态', () => {
  assert.equal(plan(NOW, 0, 568, 137000).status, 'past');
  assert.equal(plan(NOW, -1, 568, 137000).status, 'past');
  const invalid = core.calculatePlan({ nowMs: NOW, targetMs: NaN, current: 568, nextMs: 137000 });
  assert.equal(invalid.status, 'invalid');
  assert.equal(invalid.ticks, 0);
});

test('自动恢复时钟：不突变、跨点恢复、连续多周期、封顶 600', () => {
  const start = { anchorMs: NOW, current: 568, nextMs: 137000 };
  assert.deepEqual(plain(core.advanceClock(start, NOW + 1000)), { anchorMs: NOW + 1000, current: 568, nextMs: 136000 });

  const firstTick = core.advanceClock(start, NOW + 137000);
  assert.deepEqual(plain(firstTick), { anchorMs: NOW + 137000, current: 569, nextMs: 480000 });

  const secondTick = core.advanceClock(start, NOW + 137000 + 480000);
  assert.deepEqual(plain(secondTick), { anchorMs: NOW + 617000, current: 570, nextMs: 480000 });

  const between = core.advanceClock(start, NOW + 137000 + 480000 + 123000);
  assert.deepEqual(plain(between), { anchorMs: NOW + 740000, current: 570, nextMs: 357000 });

  const capped = core.advanceClock(start, NOW + 137000 + 100 * 480000);
  assert.equal(capped.current, 600);
  assert.equal(capped.nextMs, 480000);

  assert.deepEqual(plain(core.advanceClock(start, NOW - 1)), start);
  assert.deepEqual(start, { anchorMs: NOW, current: 568, nextMs: 137000 });
});

test('倒计时解析：支持 时:分:秒、分:秒、纯秒数并校验范围', () => {
  assert.equal(core.parseCountdown('00:02:17'), 137);
  assert.equal(core.parseCountdown('02:17'), 137);
  assert.equal(core.parseCountdown('137'), 137);
  assert.equal(core.parseCountdown('08:00'), 480);
  assert.equal(core.parseCountdown('00:08:00'), 480);
  assert.equal(core.parseCountdown('0:00'), 0);
  for (const bad of ['', 'abc', '-1', '00:00:60', '00:60', '00:08:01', '1:00:00', '00:137', null, 137]) {
    assert.equal(core.parseCountdown(bad), null, '应拒绝 ' + String(bad));
  }
});

test('倒计时与目标输入格式：输出补零、解析拒绝溢出日期', () => {
  assert.equal(core.formatCountdown(137), '00:02:17');
  assert.equal(core.formatCountdown(15017), '04:10:17');
  assert.equal(core.formatCountdown(90061), '25:01:01');
  assert.equal(core.formatCountdown(-5), '00:00:00');

  const ms = new Date(2026, 11, 24, 21, 5, 9, 0).getTime();
  const local = core.formatLocalInput(ms);
  assert.equal(local, '2026-12-24T21:05:09');
  assert.equal(core.parseLocalInput(local), ms);
  assert.equal(core.parseLocalInput('2026-02-30T12:00:00'), null);
  assert.equal(core.parseLocalInput('2026-12-24T25:00:00'), null);
  assert.equal(core.parseLocalInput(''), null);
});

test('界面脚本语法有效、无外部资源，且红框标注的旧功能已移除', () => {
  const uiCode = uiMatch[0].replace(/^<script>\s*/, '').replace(/<\/script>\s*<\/body>$/, '');
  new vm.Script(uiCode, { filename: 'ui.js' });
  assert.equal(/<script[^>]+src=/.test(html), false);
  assert.equal(/<link[^>]+href=["']https?:/.test(html), false);
  assert.equal(/(?:src|href)\s*=\s*["']https?:|url\(\s*["']?https?:/i.test(html), false);

  for (const removedId of ['ticksValue', 'ticksHint', 'formulaCode']) {
    assert.equal(html.includes('id="' + removedId + '"'), false, '应移除 #' + removedId);
  }
  for (const removedPreset of ['3600', '14400', '86400']) {
    assert.equal(html.includes('data-preset="' + removedPreset + '"'), false, '应移除快捷目标 ' + removedPreset);
  }
  assert.equal((html.match(/data-preset=/g) || []).length, 1);
  assert.equal(html.includes('1 小时后'), false);
  assert.equal(html.includes('4 小时后'), false);
  assert.equal(html.includes('24 小时后'), false);
  assert.equal(html.includes('默认规则来自截图'), false);
  assert.equal(html.includes('当下最低保留 = 600'), false);
  assert.equal(html.includes('目标前恢复机会'), false);
  assert.equal(html.includes('现在至少保留'), false);
  assert.equal(html.includes('现在至多保留'), true);
  assert.equal(html.includes('id="staminaReminder"'), true);
  assert.equal(html.includes('id="staminaClaimsValue"'), false, '体力摘要不再显示可领取次数');
  assert.equal(html.includes('目标前可领取</span>'), false);
  assert.equal(html.includes('id="staminaTargetInput"'), false, '体力不再有独立的目标输入框');
  assert.equal(html.includes('id="staminaTargetPreview"'), false);
  assert.equal(html.includes('data-stamina-preset'), false);
  assert.equal((html.match(/type="datetime-local"/g) || []).length, 1, '页面只保留一个目标时刻输入框');
  assert.equal(html.includes('id="sharedTargetDisplay"'), true);
  assert.equal(html.includes('共同目标时刻'), true);
});

// ── 体力提醒：上限 2500，每天 05:00 上线 +450 ─────────────────────────────
const STAMINA_FIRST_CLAIM = new Date(2026, 11, 25, 5, 0, 0, 0).getTime();
function staminaClaimAfter(days) {
  return new Date(2026, 11, 25 + days, 5, 0, 0, 0).getTime();
}
function staminaPlan(nowMs, targetMs, current) {
  return core.calculateStaminaPlan({
    nowMs,
    targetMs,
    current,
    rules: core.STAMINA_RULES
  });
}

test('体力规则与下次领取：19 点后取次日 05:00，05:00 前取当天 05:00', () => {
  assert.deepEqual(plain(core.STAMINA_RULES), { max: 2500, gainPerClaim: 450, resetHour: 5, resetMinute: 0 });
  assert.equal(core.nextStaminaClaimMs(NOW), STAMINA_FIRST_CLAIM);
  const beforeFive = new Date(2026, 11, 25, 4, 59, 59, 0).getTime();
  const atFive = new Date(2026, 11, 25, 5, 0, 0, 0).getTime();
  assert.equal(core.nextStaminaClaimMs(beforeFive), atFive);
  assert.equal(core.nextStaminaClaimMs(atFive), new Date(2026, 11, 26, 5, 0, 0, 0).getTime());
});

test('体力默认样例：1100/2500，四次领取后封顶，现在至多保留 700', () => {
  const target = core.staminaFullAtMs(NOW, 1100, core.STAMINA_RULES);
  assert.equal(target, staminaClaimAfter(3));
  const p = staminaPlan(NOW, target, 1100);
  assert.equal(p.status, 'over');
  assert.equal(p.future, true);
  assert.equal(p.claims, 4);
  assert.equal(p.recoverableTotal, 1800);
  assert.equal(p.rawForecast, 2900);
  assert.equal(p.predicted, 2500);
  assert.equal(p.atMostReserve, 700);
  assert.equal(p.usable, 400);
  assert.equal(p.overflowBy, 400);
  assert.equal(p.gap, 0);
  assert.equal(p.canAvoidOverflow, true);
  assert.equal(p.earliestFullMs, target);
  assert.equal(p.claimsToFullFromNow, 4);

  // 消耗提示的 400 点后，四次领取正好回到 2500，不再溢出。
  const afterSpend = staminaPlan(NOW, target, 1100 - p.usable);
  assert.equal(afterSpend.status, 'ok');
  assert.equal(afterSpend.atMostReserve, 700);
  assert.equal(afterSpend.rawForecast, 2500);
  assert.equal(afterSpend.overflowBy, 0);
});

test('体力领取次数：05:00 前不计，正好 05:00 计入，每天一点', () => {
  assert.equal(staminaPlan(NOW, STAMINA_FIRST_CLAIM - 1000, 1100).claims, 0);
  assert.equal(staminaPlan(NOW, STAMINA_FIRST_CLAIM, 1100).claims, 1);
  assert.equal(staminaPlan(NOW, new Date(2026, 11, 25, 19, 0, 0).getTime(), 1100).claims, 1);
  assert.equal(staminaPlan(NOW, staminaClaimAfter(1), 1100).claims, 2);
  assert.equal(staminaPlan(NOW, staminaClaimAfter(4), 1100).claims, 5);
  // 凌晨 04:00 距下一次 05:00 只差 1 小时；选当天 05:00 正好算一次。
  const dawn = new Date(2026, 11, 25, 4, 0, 0).getTime();
  const sameDawn = new Date(2026, 11, 25, 5, 0, 0).getTime();
  assert.equal(staminaPlan(dawn, sameDawn, 1100).claims, 1);
});

test('体力正常边界：2050 + 450 = 2500；2051 即预计溢出 1 点', () => {
  const exact = staminaPlan(NOW, STAMINA_FIRST_CLAIM, 2050);
  assert.equal(exact.status, 'ok');
  assert.equal(exact.atMostReserve, 2050);
  assert.equal(exact.rawForecast, 2500);
  assert.equal(exact.predicted, 2500);
  assert.equal(exact.gap, 0);
  assert.equal(exact.usable, 0);

  const over = staminaPlan(NOW, STAMINA_FIRST_CLAIM, 2051);
  assert.equal(over.status, 'over');
  assert.equal(over.atMostReserve, 2050);
  assert.equal(over.usable, 1);
  assert.equal(over.overflowBy, 1);
  assert.equal(over.canAvoidOverflow, true);
});

test('体力目标前没有领取：至多保留 2500，预计等于当前体力', () => {
  const beforeClaim = STAMINA_FIRST_CLAIM - 60000;
  const p = staminaPlan(NOW, beforeClaim, 1100);
  assert.equal(p.status, 'ok');
  assert.equal(p.claims, 0);
  assert.equal(p.atMostReserve, 2500);
  assert.equal(p.usable, 0);
  assert.equal(p.predicted, 1100);
  assert.equal(p.gap, 1400);
  assert.equal(p.earliestFullMs, staminaClaimAfter(3));

  const full = staminaPlan(NOW, beforeClaim, 2500);
  assert.equal(full.status, 'ok');
  assert.equal(full.gap, 0);
  assert.equal(full.earliestFullMs, NOW);
});

test('体力五次领取的边界：250 + 5×450 正好 2500；1100 可用 850', () => {
  const target = staminaClaimAfter(4);
  const exact = staminaPlan(NOW, target, 250);
  assert.equal(exact.claims, 5);
  assert.equal(exact.atMostReserve, 250);
  assert.equal(exact.rawForecast, 2500);
  assert.equal(exact.status, 'ok');
  assert.equal(exact.usable, 0);

  const over = staminaPlan(NOW, target, 1100);
  assert.equal(over.claims, 5);
  assert.equal(over.atMostReserve, 250);
  assert.equal(over.usable, 850);
  assert.equal(over.overflowBy, 850);
  assert.equal(over.canAvoidOverflow, true);
  assert.equal(staminaPlan(NOW, target, 1100 - over.usable).rawForecast, 2500);
});

test('体力六次领取：从 0 也会让原始预计到 2700，无法靠消耗消除溢出', () => {
  const sixth = staminaClaimAfter(5);
  const zero = staminaPlan(NOW, sixth, 0);
  assert.equal(zero.claims, 6);
  assert.equal(zero.rawForecast, 2700);
  assert.equal(zero.predicted, 2500);
  assert.equal(zero.atMostReserve, 0);
  assert.equal(zero.usable, 0);
  assert.equal(zero.overflowBy, 200);
  assert.equal(zero.canAvoidOverflow, false);
  assert.equal(zero.fillsBeforeTarget, false);
  assert.equal(zero.earliestFullMs, sixth);

  const withSome = staminaPlan(NOW, sixth, 1100);
  assert.equal(withSome.rawForecast, 3800);
  assert.equal(withSome.atMostReserve, 0);
  assert.equal(withSome.usable, 1100);
  assert.equal(withSome.overflowBy, 1300);
  assert.equal(withSome.canAvoidOverflow, false);
  assert.equal(withSome.fillsBeforeTarget, false);
  assert.equal(withSome.earliestFullMs, staminaClaimAfter(3));
});

test('体力七次及以上：从 0 起也会在目标前回满', () => {
  const seventh = staminaClaimAfter(6);
  const p = staminaPlan(NOW, seventh, 0);
  assert.equal(p.claims, 7);
  assert.equal(p.rawForecast, 3150);
  assert.equal(p.overflowBy, 650);
  assert.equal(p.atMostReserve, 0);
  assert.equal(p.canAvoidOverflow, false);
  assert.equal(p.fillsBeforeTarget, true);
  assert.equal(p.earliestFullMs, staminaClaimAfter(5));
});

test('体力最早回满时刻与 05:00 自动领取状态机', () => {
  assert.equal(core.staminaFullAtMs(NOW, 1100, core.STAMINA_RULES), staminaClaimAfter(3));
  assert.equal(core.staminaFullAtMs(NOW, 2050, core.STAMINA_RULES), STAMINA_FIRST_CLAIM);
  assert.equal(core.staminaFullAtMs(NOW, 0, core.STAMINA_RULES), staminaClaimAfter(5));
  assert.equal(core.staminaFullAtMs(NOW, 2500, core.STAMINA_RULES), NOW);

  const start = { anchorMs: NOW, current: 1100 };
  assert.deepEqual(plain(core.advanceStaminaClock(start, STAMINA_FIRST_CLAIM - 1000)), {
    anchorMs: STAMINA_FIRST_CLAIM - 1000, current: 1100
  });
  assert.deepEqual(plain(core.advanceStaminaClock(start, STAMINA_FIRST_CLAIM)), {
    anchorMs: STAMINA_FIRST_CLAIM, current: 1550
  });
  assert.deepEqual(plain(core.advanceStaminaClock(start, staminaClaimAfter(2))), {
    anchorMs: staminaClaimAfter(2), current: 2450
  });
  assert.deepEqual(plain(core.advanceStaminaClock(start, staminaClaimAfter(3))), {
    anchorMs: staminaClaimAfter(3), current: 2500
  });
  assert.equal(core.advanceStaminaClock({ anchorMs: NOW, current: 2300 }, STAMINA_FIRST_CLAIM).current, 2500);
  // 04:59:59 → 05:00:00 的 1 秒跨点领取。
  const dawn = new Date(2026, 11, 25, 4, 59, 59).getTime();
  assert.equal(core.advanceStaminaClock({ anchorMs: dawn, current: 2100 }, dawn + 1000).current, 2500);
  assert.deepEqual(plain(start), { anchorMs: NOW, current: 1100 });
});

test('体力过去或无效目标：不给出保留数值', () => {
  assert.equal(staminaPlan(NOW, NOW, 1100).status, 'past');
  assert.equal(staminaPlan(NOW, NOW - 1000, 1100).status, 'past');
  assert.equal(core.calculateStaminaPlan({ nowMs: NOW, targetMs: null, current: 1100 }).status, 'invalid');
});

console.log('\n通过 ' + passed + ' 项测试。');
