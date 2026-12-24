'use strict';

/**
 * 无第三方依赖的浏览器集成测试。
 * 用本机 Chrome / Edge 的无头模式打开 index.html，通过 DevTools 协议操作真实页面。
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const chromeCandidates = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].filter(Boolean);
const chromePath = chromeCandidates.find((candidate) => fs.existsSync(candidate));
if (!chromePath) throw new Error('没有找到 Chrome 或 Edge，可用 CHROME_PATH 指定浏览器路径。');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const getFreePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.on('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    server.close(() => resolve(port));
  });
});

async function connect(port) {
  let lastError;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const list = await fetch('http://127.0.0.1:' + port + '/json/list').then((response) => response.json());
      const page = list.find((entry) => entry.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  throw lastError || new Error('浏览器调试端口没有就绪');
}

async function main() {
  const port = await getFreePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yyxl-cdp-'));
  const browser = spawn(chromePath, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profile,
    'about:blank'
  ], { stdio: 'ignore', windowsHide: true });

  let socket;
  let passed = 0;
  const evaluate = async (expression) => {
    const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    }
    return response.result.value;
  };
  const pending = new Map();
  let nextId = 0;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const check = async (name, run) => {
    try {
      await run();
      passed += 1;
      console.log('  PASS  ' + name);
    } catch (error) {
      console.error('  FAIL  ' + name);
      throw error;
    }
  };
  const text = (id) => evaluate('document.getElementById(' + JSON.stringify(id) + ').textContent');
  const setField = (id, value) => evaluate(`(() => {
    const field = document.getElementById(${JSON.stringify(id)});
    field.focus();
    field.value = ${JSON.stringify(String(value))};
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  // 真实鼠标点击会把焦点从输入框移到按钮；程序化 click 不会，所以先触发 blur 更贴近实际操作。
  const click = (selector) => evaluate(`(() => {
    const target = document.querySelector(${JSON.stringify(selector)});
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    target.click();
    return true;
  })()`);
  // 从此刻往后第 offset 次 05:00 领取（offset=0 即下一次），转成 datetime-local 字符串。
  const staminaTargetAt = (offset) => evaluate(`(() => {
    const core = window.RecoveryCore;
    const now = Math.floor(Date.now() / 1000) * 1000;
    const first = core.nextStaminaClaimMs(now, core.STAMINA_RULES);
    return core.formatLocalInput(core.staminaClaimAtOffset(first, ${offset}, core.STAMINA_RULES));
  })()`);
  const waitFor = async (expression, timeout = 5000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (await evaluate(expression)) return;
      await sleep(80);
    }
    throw new Error('等待页面状态超时：' + expression);
  };

  try {
    socket = new WebSocket(await connect(port));
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id || !pending.has(message.id)) return;
      const handler = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) handler.reject(new Error(message.error.message));
      else handler.resolve(message.result);
    });
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 940, deviceScaleFactor: 1, mobile: false
    });
    await send('Page.navigate', { url: pathToFileURL(path.join(root, 'index.html')).href });
    await waitFor('document.readyState === "complete" && document.getElementById("heroNumber").textContent !== ""');
    await waitFor('document.getElementById("statusBadge").textContent === "心力保留正常"');

    await check('首屏：默认刚好准点满值，状态为心力保留正常', async () => {
      assert.equal(await evaluate('window.innerWidth'), 1440);
      assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true);
      assert.equal(await evaluate('document.querySelector(".hero-label").textContent'), '现在至多保留');
      assert.equal(await text('heroNumber'), '568');
      assert.equal(await text('usableValue'), '0');
      assert.equal(await text('targetValue'), '600');
      assert.equal(await text('statusBadge'), '心力保留正常');
      assert.equal(await text('countdownValue'), '04:10:17');
      assert.equal(await text('recoveryDetail'), '32 次 × 1 点 = +32 点');
      assert.equal(await text('afterTargetDetail'), '无需再补（0 秒）');
      assert.match(await text('heroMessage'), /预计正好 600 \/ 600/);
      assert.match(await text('heroMessage'), /心力保留正常/);
      assert.equal(await evaluate('document.getElementById("targetInput").value.length'), 19);
    });

    await check('红框功能已移除：快捷时段、恢复机会指标、保留公式、右侧页脚、体力领取摘要', async () => {
      const audit = await evaluate(`(() => ({
        presets: [...document.querySelectorAll('[data-preset]')].map((node) => node.textContent.trim()),
        removedIds: ['ticksValue', 'ticksHint', 'formulaCode', 'staminaClaimsValue', 'staminaTargetInput', 'staminaTargetPreview'].filter((id) => document.getElementById(id)),
        metrics: document.querySelectorAll('.metric').length,
        staminaStats: document.querySelectorAll('.stamina-stat').length,
        dateTimeInputs: document.querySelectorAll('input[type="datetime-local"]').length,
        formulaLabels: [...document.querySelectorAll('.formula-row > span')].map((node) => node.textContent.trim()),
        footer: document.querySelector('.page-footer').textContent.trim(),
        targetLabel: document.querySelector('label[for="targetInput"]').textContent.trim()
      }))()`);
      assert.deepEqual(audit.presets, ['自然回满时刻']);
      assert.deepEqual(audit.removedIds, []);
      assert.equal(audit.metrics, 2);
      assert.equal(audit.staminaStats, 2);
      assert.equal(audit.dateTimeInputs, 1);
      assert.equal(audit.targetLabel, '共同目标时刻');
      assert.deepEqual(audit.formulaLabels, ['目标前可恢复', '目标后补满还需', '最早自然回满']);
      assert.equal(audit.footer, '离线可用 · 所有计算只在本机完成');
      assert.equal(audit.formulaLabels.some((label) => label.includes('最低保留')), false);
    });

    await check('心力保留过多：580 + 32 = 612，超出 12 点，现在用掉 12 点即可', async () => {
      await setField('currentInput', 580);
      assert.equal(await text('statusBadge'), '心力保留过多');
      assert.equal(await text('heroNumber'), '568');
      assert.equal(await text('usableValue'), '12');
      assert.equal(await text('targetValue'), '600');
      assert.equal(await text('usableHint'), '至少用掉 12 点可避免溢出');
      assert.equal(await text('targetHint'), '不消耗会超出满值 12 点');
      assert.equal(await text('afterTargetDetail'), '目标前已回满');
      assert.match(await text('heroMessage'), /超出满值 12 点/);
      assert.match(await text('heroMessage'), /用掉 12 点/);
      await evaluate('document.getElementById("currentInput").blur()');
      assert.equal(await evaluate('document.getElementById("currentInput").value'), '580');
      assert.equal(await evaluate('document.getElementById("currentRange").value'), '580');

      // 用掉建议的 12 点，状态回到正常。
      await setField('currentInput', 568);
      assert.equal(await text('statusBadge'), '心力保留正常');
      assert.equal(await text('usableValue'), '0');
      assert.equal(await text('targetValue'), '600');
    });

    await check('滑杆与步进按钮：590 点为保留过多，可自由使用 22 点', async () => {
      await setField('currentRange', 590);
      assert.equal(await text('statusBadge'), '心力保留过多');
      assert.equal(await text('usableValue'), '22');
      await evaluate('document.getElementById("currentRange").blur()');
      await click('[data-adjust="-1"]');
      assert.equal(await evaluate('document.getElementById("currentInput").value'), '589');
      assert.equal(await text('usableValue'), '21');
      await click('[data-adjust="1"]');
      assert.equal(await evaluate('document.getElementById("currentInput").value'), '590');
      assert.equal(await text('usableValue'), '22');
    });

    await check('心力保留正常：560 + 32 = 592，还差 8 点，目标后 1 小时 4 分补满', async () => {
      await setField('currentInput', 560);
      assert.equal(await text('statusBadge'), '心力保留正常');
      assert.equal(await text('heroNumber'), '568');
      assert.equal(await text('usableValue'), '0');
      assert.equal(await text('targetValue'), '592');
      assert.equal(await text('targetHint'), '还差 8 点，可在 2 小时内补满');
      assert.equal(await text('afterTargetDetail'), '1 小时 4 分 0 秒');
      assert.match(await text('heroMessage'), /还差 8 点/);
      assert.match(await text('heroMessage'), /不超过 2 小时/);
      assert.match(await text('heroMessage'), /心力保留正常/);
    });

    await check('心力保留较少：550 + 32 = 582，目标后要 2 小时 24 分', async () => {
      await setField('currentInput', 550);
      assert.equal(await text('statusBadge'), '心力保留较少');
      assert.equal(await text('heroNumber'), '568');
      assert.equal(await text('usableValue'), '0');
      assert.equal(await text('targetValue'), '582');
      assert.equal(await text('targetHint'), '还差 18 点，补满超过 2 小时');
      assert.equal(await text('afterTargetDetail'), '2 小时 24 分 0 秒');
      assert.match(await text('heroMessage'), /还需 2 小时 24 分 0 秒/);
      assert.match(await text('heroMessage'), /超过 2 小时/);
      assert.match(await text('heroMessage'), /心力保留较少/);
    });

    await check('2 小时分界：差 15 点为正常（恰好 2 小时），差 16 点为较少', async () => {
      await setField('currentInput', 553);
      assert.equal(await text('statusBadge'), '心力保留正常');
      assert.equal(await text('targetHint'), '还差 15 点，可在 2 小时内补满');
      assert.equal(await text('afterTargetDetail'), '2 小时 0 分 0 秒');

      await setField('currentInput', 552);
      assert.equal(await text('statusBadge'), '心力保留较少');
      assert.equal(await text('targetHint'), '还差 16 点，补满超过 2 小时');
      assert.equal(await text('afterTargetDetail'), '2 小时 8 分 0 秒');
    });

    await check('倒计时输入校验：拒绝超过 08:00 的值，并给出错误状态', async () => {
      await setField('nextTickInput', '00:08:01');
      assert.equal(await evaluate('document.getElementById("tickError").hidden'), false);
      assert.equal(await evaluate('document.getElementById("nextTickInput").getAttribute("aria-invalid")'), 'true');
      await setField('nextTickInput', '02:17');
      assert.equal(await evaluate('document.getElementById("tickError").hidden'), true);
      assert.equal(await evaluate('document.getElementById("nextTickInput").getAttribute("aria-invalid")'), 'false');
    });

    await check('自然回满时刻：当前 400 时自动取 200 次恢复后的时刻，结果正常', async () => {
      await click('#resetSample');
      await setField('currentInput', 400);
      assert.equal(await text('statusBadge'), '心力保留较少');
      await click('[data-preset="full"]');
      assert.equal(await text('statusBadge'), '心力保留正常');
      assert.equal(await text('heroNumber'), '400');
      assert.equal(await text('usableValue'), '0');
      assert.equal(await text('targetValue'), '600');
      assert.equal(await text('recoveryDetail'), '200 次 × 1 点 = +200 点');
      assert.equal(await text('afterTargetDetail'), '无需再补（0 秒）');
      assert.equal(await text('usableHint'), '没有可提前消耗的余量');
    });

    await check('目标过远：即使心力从 0 开始也会提前回满，属于保留过多', async () => {
      await click('#resetSample');
      assert.equal(await text('statusBadge'), '心力保留正常');
      const future = await evaluate(`(() => {
        const date = new Date(Date.now() + 4 * 86400 * 1000);
        const p = (n) => String(n).padStart(2, '0');
        return date.getFullYear() + '-' + p(date.getMonth() + 1) + '-' + p(date.getDate()) + 'T' + p(date.getHours()) + ':' + p(date.getMinutes()) + ':' + p(date.getSeconds());
      })()`);
      await setField('targetInput', future);
      assert.equal(await text('statusBadge'), '心力保留过多');
      assert.equal(await text('heroNumber'), '0');
      assert.equal(await text('usableValue'), '568');
      assert.equal(await text('targetValue'), '600');
      assert.equal(await text('usableHint'), '可全部使用，但仍会提前回满');
      assert.equal(await text('targetHint'), '目标前就会达到满值');
      assert.equal(await text('afterTargetDetail'), '目标前已回满');
      assert.match(await text('heroMessage'), /即使心力从 0 点开始恢复/);
      assert.match(await text('heroMessage'), /心力保留过多/);
    });

    await check('过去或空的目标：不归入三种心力状态，重置后恢复默认正常', async () => {
      const past = await evaluate(`(() => {
        const date = new Date(Date.now() - 60000);
        const p = (n) => String(n).padStart(2, '0');
        return date.getFullYear() + '-' + p(date.getMonth() + 1) + '-' + p(date.getDate()) + 'T' + p(date.getHours()) + ':' + p(date.getMinutes()) + ':' + p(date.getSeconds());
      })()`);
      await setField('targetInput', past);
      assert.equal(await text('statusBadge'), '目标已过');
      assert.equal(await text('heroNumber'), '—');
      assert.equal(await text('targetValue'), '—');
      assert.equal(await text('afterTargetDetail'), '—');
      assert.match(await text('heroMessage'), /需要晚于当前时间/);
      await setField('targetInput', '');
      assert.equal(await text('statusBadge'), '等待目标时刻');
      assert.equal(await text('recoveryDetail'), '—');
      await click('#resetSample');
      assert.equal(await text('statusBadge'), '心力保留正常');
    });

    await check('到点自动恢复：倒计时 1 秒后心力加 1 并重置为 8 分钟周期', async () => {
      await click('#resetSample');
      await setField('nextTickInput', '00:00:01');
      await evaluate('document.getElementById("nextTickInput").blur()');
      await waitFor('document.getElementById("currentInput").value === "569"', 4000);
      assert.equal(await text('usableValue'), '0');
      assert.equal(await text('targetValue'), '600');
      assert.equal(await text('heroNumber'), '569');
      assert.equal(await text('statusBadge'), '心力保留正常');
      assert.equal(await evaluate('window.RecoveryCore.parseCountdown(document.getElementById("nextTickInput").value) >= 475'), true);
    });

    await check('倒计时实时递减且目标倒计时一致推进', async () => {
      await click('#resetSample');
      const first = await evaluate('window.RecoveryCore.parseCountdown(document.getElementById("nextTickInput").value)');
      const beforeTarget = await evaluate('document.getElementById("countdownValue").textContent.split(":").reduce((total, part) => total * 60 + Number(part), 0)');
      await sleep(1250);
      const second = await evaluate('window.RecoveryCore.parseCountdown(document.getElementById("nextTickInput").value)');
      const afterTarget = await evaluate('document.getElementById("countdownValue").textContent.split(":").reduce((total, part) => total * 60 + Number(part), 0)');
      assert.ok(first - second >= 1 && first - second <= 3, '下次恢复应每秒减 1');
      assert.ok(beforeTarget - afterTarget >= 1 && beforeTarget - afterTarget <= 3, '目标倒计时应每秒减 1');
      assert.equal(await text('heroNumber'), '568');
      assert.equal(await text('statusBadge'), '心力保留正常');
    });

    await check('共同目标：只有一个目标输入框，体力与心力按同一时刻计算', async () => {
      await click('#resetSample');
      await click('#resetStaminaSample');
      const shared = await evaluate(`(() => {
        const core = window.RecoveryCore;
        const now = Math.floor(Date.now() / 1000) * 1000;
        const target = core.parseLocalInput(document.getElementById('targetInput').value);
        const plan = core.calculateStaminaPlan({ nowMs: now, targetMs: target, current: 1100, rules: core.STAMINA_RULES });
        return {
          atMost: plan.atMostReserve,
          predicted: plan.predicted,
          targetValue: document.getElementById('targetInput').value,
          sharedText: document.getElementById('sharedTargetDisplay').textContent,
          dateInputs: document.querySelectorAll('input[type="datetime-local"]').length
        };
      })()`);
      assert.equal(shared.dateInputs, 1);
      assert.equal(await evaluate('document.getElementById("staminaTargetInput")'), null);
      assert.equal(await evaluate('document.getElementById("staminaTargetPreview")'), null);
      assert.equal(await evaluate('document.getElementById("staminaClaimsValue")'), null);
      assert.equal(await evaluate('document.getElementById("staminaReminder").querySelectorAll(".stamina-stat").length'), 2);
      assert.equal(await evaluate('document.getElementById("staminaInput").value'), '1100');
      assert.equal(await text('staminaAtMost'), Number(shared.atMost).toLocaleString('zh-CN'));
      assert.equal(await text('staminaPredictedValue'), Number(shared.predicted).toLocaleString('zh-CN'));
      assert.equal(await text('sharedTargetHint'), '只在上方设定一次，心力与体力按同一时刻同步计算。');
      assert.ok(shared.sharedText.length > 0);
      assert.equal(await evaluate('document.getElementById("sharedTargetCard").classList.contains("is-muted")'), false);

      // 只改这一个目标，心力与体力同时切换到第四次 05:00 领取。
      const displayBefore = await text('sharedTargetDisplay');
      const fourthClaim = await staminaTargetAt(3);
      await setField('targetInput', fourthClaim);
      assert.equal(await evaluate('window.RecoveryCore.formatLocalInput(window.RecoveryCore.parseLocalInput(document.getElementById("targetInput").value))'), fourthClaim);
      assert.notEqual(await text('sharedTargetDisplay'), displayBefore);
      assert.equal(await text('statusBadge'), '心力保留过多');
      assert.equal(await text('staminaAtMost'), '700');
      assert.equal(await text('staminaCurrentValue'), '1,100');
      assert.equal(await text('staminaPredictedValue'), '2,500');
      assert.equal(await text('staminaBadge'), '需消耗 400 点');
      assert.match(await text('staminaMessage'), /比保留上限多 400 点/);
      assert.match(await text('staminaMessage'), /现在至少消耗 400 点/);
      assert.match(await text('staminaMessage'), /目标前 4 次领取共 \+1,800 点/);
      assert.equal(await evaluate('document.getElementById("staminaReminder").classList.contains("state-over")'), true);
      assert.match(await text('staminaNextClaim'), /05:00:00$/);
      await click('#goToTarget');
      assert.equal(await evaluate('document.activeElement.id'), 'targetInput');
    });

    await check('体力提醒随数值更新：降到 700 正好满值，600 时还差 100 点', async () => {
      await setField('targetInput', await staminaTargetAt(3));
      await setField('staminaInput', 700);
      const sharedTarget = await evaluate('document.getElementById("targetInput").value');
      assert.equal(await text('staminaAtMost'), '700');
      assert.equal(await text('staminaCurrentValue'), '700');
      assert.equal(await text('staminaPredictedValue'), '2,500');
      assert.equal(await text('staminaBadge'), '到点正好满值');
      assert.match(await text('staminaMessage'), /正好 2,500 \/ 2,500/);
      assert.equal(await evaluate('document.getElementById("staminaReminder").classList.contains("state-ok")'), true);
      await evaluate('document.getElementById("staminaInput").blur()');
      assert.equal(await evaluate('document.getElementById("staminaInput").value'), '700');
      assert.equal(await evaluate('document.getElementById("staminaRange").value'), '700');

      await setField('staminaInput', 600);
      assert.equal(await text('staminaAtMost'), '700');
      assert.equal(await text('staminaPredictedValue'), '2,400');
      assert.equal(await text('staminaBadge'), '当前未超上限');
      assert.match(await text('staminaMessage'), /还差 100 点/);
      // 调整体力不会改共同目标，心力侧仍用同一时刻。
      assert.equal(await evaluate('document.getElementById("targetInput").value'), sharedTarget);
      assert.equal(await evaluate('document.getElementById("sharedTargetDisplay").textContent.length > 0'), true);
      assert.equal(await text('statusBadge'), '心力保留过多');
    });

    await check('体力滑杆与 ±50 按钮：1000 点时需消耗 300 点', async () => {
      await setField('staminaRange', 1000);
      await evaluate('document.getElementById("staminaRange").blur()');
      assert.equal(await text('staminaBadge'), '需消耗 300 点');
      assert.equal(await text('staminaAtMost'), '700');
      await click('[data-stamina-adjust="50"]');
      assert.equal(await evaluate('document.getElementById("staminaInput").value'), '1050');
      assert.equal(await text('staminaBadge'), '需消耗 350 点');
      await click('[data-stamina-adjust="-50"]');
      assert.equal(await evaluate('document.getElementById("staminaInput").value'), '1000');
      assert.equal(await text('staminaBadge'), '需消耗 300 点');
      assert.equal(await text('staminaPredictedValue'), '2,500');
    });

    await check('共同目标边界：领取前不计数，正好 05:00 计一次，2051 即提示溢出 1 点', async () => {
      await click('#resetStaminaSample');
      const nextClaim = await evaluate(`(() => {
        const core = window.RecoveryCore;
        const now = Math.floor(Date.now() / 1000) * 1000;
        return core.nextStaminaClaimMs(now, core.STAMINA_RULES);
      })()`);
      const toLocal = (ms) => evaluate('window.RecoveryCore.formatLocalInput(' + ms + ')');
      const before = await toLocal(nextClaim - 60000);
      const at = await toLocal(nextClaim);
      const after = await toLocal(nextClaim + 60000);
      await setField('staminaInput', 1100);
      await setField('targetInput', before);
      assert.equal(await text('staminaBadge'), '目标前无领取');
      assert.equal(await text('staminaAtMost'), '2,500');
      assert.equal(await text('staminaPredictedValue'), '1,100');
      assert.match(await text('staminaMessage'), /还差 1,400 点/);

      await setField('targetInput', at);
      assert.equal(await text('staminaBadge'), '当前未超上限');
      assert.equal(await text('staminaAtMost'), '2,050');
      assert.equal(await text('staminaPredictedValue'), '1,550');
      assert.match(await text('staminaMessage'), /还差 950 点/);

      await setField('targetInput', after);
      assert.equal(await text('staminaAtMost'), '2,050');
      await setField('staminaInput', 2050);
      assert.equal(await text('staminaBadge'), '到点正好满值');
      assert.equal(await text('staminaPredictedValue'), '2,500');
      await setField('staminaInput', 2051);
      assert.equal(await text('staminaBadge'), '需消耗 1 点');
      assert.equal(await text('staminaAtMost'), '2,050');
      assert.equal(await text('staminaPredictedValue'), '2,500');
      assert.match(await text('staminaMessage'), /比保留上限多 1 点/);
    });

    await check('体力样例按钮只重置体力，不改共同目标；250 点配四次领取预计 2050', async () => {
      const fourthClaim = await staminaTargetAt(3);
      await setField('targetInput', fourthClaim);
      await setField('staminaInput', 250);
      assert.equal(await text('staminaBadge'), '当前未超上限');
      assert.equal(await text('staminaAtMost'), '700');
      assert.equal(await text('staminaPredictedValue'), '2,050');
      assert.match(await text('staminaMessage'), /还差 450 点/);

      await click('#resetStaminaSample');
      assert.equal(await evaluate('document.getElementById("staminaInput").value'), '1100');
      assert.equal(await evaluate('window.RecoveryCore.formatLocalInput(window.RecoveryCore.parseLocalInput(document.getElementById("targetInput").value))'), fourthClaim);
      assert.equal(await text('staminaAtMost'), '700');
      assert.equal(await text('staminaBadge'), '需消耗 400 点');
    });

    await check('体力六次领取仍会溢出，七次起从 0 也会更早回满', async () => {
      await setField('staminaInput', 0);
      await setField('targetInput', await staminaTargetAt(5));
      assert.equal(await evaluate('document.getElementById("staminaInput").value'), '0');
      assert.equal(await text('staminaAtMost'), '0');
      assert.equal(await text('staminaBadge'), '仍会溢出');
      assert.equal(await evaluate('document.getElementById("staminaReminder").classList.contains("state-warn")'), true);
      assert.match(await text('staminaMessage'), /仍会溢出 200 点恢复量/);

      await setField('targetInput', await staminaTargetAt(6));
      assert.equal(await text('staminaAtMost'), '0');
      assert.equal(await text('staminaBadge'), '会更早回满');
      assert.match(await text('staminaMessage'), /即使把体力全部用完/);
      assert.match(await text('staminaMessage'), /也会在目标前回满/);
    });

    await check('共同目标为空或已过：两边同步提示，重置心力样例后共同恢复', async () => {
      await setField('targetInput', '');
      assert.equal(await text('statusBadge'), '等待目标时刻');
      assert.equal(await text('staminaBadge'), '等待目标时刻');
      assert.equal(await text('staminaAtMost'), '—');
      assert.equal(await text('staminaPredictedValue'), '—');
      assert.equal(await text('sharedTargetDisplay'), '尚未设定');
      assert.equal(await evaluate('document.getElementById("sharedTargetCard").classList.contains("is-muted")'), true);
      assert.match(await text('staminaMessage'), /请在上方选择一个有效的共同目标时刻/);

      const past = await evaluate(`(() => {
        const d = new Date(Date.now() - 60000);
        const p = (n) => String(n).padStart(2, '0');
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
      })()`);
      await setField('targetInput', past);
      assert.equal(await text('statusBadge'), '目标已过');
      assert.equal(await text('staminaBadge'), '目标已过');
      assert.equal(await text('staminaAtMost'), '—');
      assert.match(await text('staminaMessage'), /共同目标时刻需要晚于当前时间/);
      assert.match(await text('sharedTargetHint'), /已经是过去时刻/);

      // 体力样例按钮不会改动共同目标；心力样例按钮会连目标一起恢复。
      await click('#resetStaminaSample');
      assert.equal(await text('staminaBadge'), '目标已过');
      await click('#resetSample');
      assert.equal(await text('statusBadge'), '心力保留正常');
      assert.equal(await evaluate('document.getElementById("sharedTargetCard").classList.contains("is-muted")'), false);
      assert.notEqual(await text('staminaAtMost'), '—');
      assert.equal(await text('staminaCurrentValue'), '1,100');
    });

    await check('截图与响应式：桌面、390px 手机和 320px 窄屏均无横向溢出', async () => {
      await click('#resetSample');
      await click('#resetStaminaSample');
      await sleep(350);
      const desktopMetrics = await send('Page.getLayoutMetrics');
      const desktopWidth = Math.ceil(desktopMetrics.cssContentSize.width);
      const desktopHeight = Math.ceil(desktopMetrics.cssContentSize.height);
      const desktop = await send('Page.captureScreenshot', {
        format: 'png', fromSurface: true, captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: desktopWidth, height: desktopHeight, scale: 1 }
      });
      fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(root, 'docs', 'preview-desktop.png'), Buffer.from(desktop.data, 'base64'));

      await send('Emulation.setDeviceMetricsOverride', {
        width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenWidth: 390, screenHeight: 844
      });
      await sleep(300);
      assert.equal(await evaluate('window.innerWidth'), 390);
      const sizes = await evaluate(`(() => {
        const root = document.documentElement;
        const boxes = ['.topbar', '.workspace', '.setup', '.result', '.stamina-shell', '.stamina-reminder', '.page-footer'].map((selector) => {
          const rect = document.querySelector(selector).getBoundingClientRect();
          return { selector, left: rect.left, right: rect.right };
        });
        return { viewport: window.innerWidth, scrollWidth: root.scrollWidth, boxes };
      })()`);
      assert.ok(sizes.scrollWidth <= sizes.viewport, '页面不应出现横向滚动：' + JSON.stringify(sizes));
      for (const box of sizes.boxes) {
        assert.ok(box.left >= -0.5 && box.right <= sizes.viewport + 0.5, box.selector + ' 超出视口：' + JSON.stringify(box));
      }
      const metrics = await send('Page.getLayoutMetrics');
      const width = Math.ceil(metrics.cssContentSize.width);
      const height = Math.ceil(metrics.cssContentSize.height);
      const mobile = await send('Page.captureScreenshot', {
        format: 'png', fromSurface: true, captureBeyondViewport: true,
        clip: { x: 0, y: 0, width, height, scale: 1 }
      });
      fs.writeFileSync(path.join(root, 'docs', 'preview-mobile.png'), Buffer.from(mobile.data, 'base64'));
      assert.ok(fs.statSync(path.join(root, 'docs', 'preview-mobile.png')).size > 30000);

      await send('Emulation.setDeviceMetricsOverride', {
        width: 320, height: 720, deviceScaleFactor: 1, mobile: true, screenWidth: 320, screenHeight: 720
      });
      await sleep(200);
      assert.equal(await evaluate('window.innerWidth'), 320);
      assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true);
      const controls = await evaluate(`(() => ['.topbar', '.setup', '.stamina-control', '.target-shell', '.result', '.stamina-shell', '.stamina-edit', '.stamina-reminder', '.stamina-stats'].map((selector) => {
        const rect = document.querySelector(selector).getBoundingClientRect();
        return { selector, left: rect.left, right: rect.right };
      }))()`);
      for (const box of controls) {
        assert.ok(box.left >= -0.5 && box.right <= 320.5, box.selector + ' 在 320px 下超出视口：' + JSON.stringify(box));
      }
    });
  } finally {
    if (socket) socket.close();
    browser.kill();
    await new Promise((resolve) => {
      if (browser.exitCode !== null) resolve();
      else {
        browser.once('exit', resolve);
        setTimeout(resolve, 1500);
      }
    });
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }); } catch (error) { /* 临时目录由系统清理 */ }
  }

  console.log('\n浏览器集成测试通过 ' + passed + ' 项。');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
