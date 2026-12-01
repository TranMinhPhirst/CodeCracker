
/* Optional Chromium end-to-end test. Set CHROME_PATH when Chrome is installed elsewhere. */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createGameServer } = require('../server');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function auditAccessibility(page, screen) {
  const source = await fs.readFile(require.resolve('axe-core/axe.min.js'), 'utf8');
  await page.run(source + '\n;void 0;');
  const result = await page.send('Runtime.evaluate', {
    expression: `axe.run({runOnly:{type:"tag",values:["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa"]}}).then(({violations}) =>
      violations.map(({id,nodes}) => ({id,targets:nodes.map(({target})=>target)})))`,
    awaitPromise: true,
    returnByValue: true
  });
  assert.ok(!result.exceptionDetails, JSON.stringify(result));
  assert.deepEqual(result.result.value, [], 'Accessibility violations on ' + screen);
}

(async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codecracker-e2e-'));
  const game = process.env.CODECRACKER_TEST_URL ? null : createGameServer();
  if (game) {
    game.server.listen(0, '127.0.0.1');
    await once(game.server, 'listening');
  }
  const base = process.env.CODECRACKER_TEST_URL || 'http://127.0.0.1:' + game.server.address().port;
  const defaultChrome = {
    win32: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  };
  const chromePath = process.env.CHROME_PATH || defaultChrome[process.platform] || 'google-chrome';
  const chromeArgs = ['--headless', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', '--user-data-dir=' + directory];
  // The hosted Linux runner restricts Chrome's user-namespace sandbox. Only use
  // this option in that runner when Chrome is pointed at the local test fixture.
  if (process.env.GITHUB_ACTIONS === 'true' && process.platform === 'linux' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname)) {
    chromeArgs.push('--no-sandbox');
  }
  if (process.env.CODECRACKER_TEST_CA_PIN) {
    chromeArgs.push('--ignore-certificate-errors-spki-list=' + process.env.CODECRACKER_TEST_CA_PIN);
  }
  const chrome = spawn(chromePath, chromeArgs, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let launchError;
  let chromeStderr = '';
  chrome.once('error', error => { launchError = error; });
  chrome.stderr.setEncoding('utf8');
  chrome.stderr.on('data', chunk => { chromeStderr = (chromeStderr + chunk).slice(-6000); });
  const pages = [];
  let browser;
  try {
    let debug;
    for (let attempt = 0; attempt < 100; attempt++) {
      debug = await fs.readFile(path.join(directory, 'DevToolsActivePort'), 'utf8').catch(() => null);
      if (debug || launchError || chrome.exitCode !== null || chrome.signalCode !== null) break;
      await delay(100);
    }
    assert.ok(debug, ['Chromium did not start at ' + chromePath, launchError?.message,
      chromeStderr.trim(), 'Exit code: ' + chrome.exitCode].filter(Boolean).join('\n'));
    const endpoint = 'http://127.0.0.1:' + debug.trim().split(String.fromCharCode(10))[0];

    async function page({ pollingOnly = false } = {}) {
      const tab = await fetch(endpoint + '/json/new?about:blank', { method: 'PUT' }).then(r => r.json());
      const ws = new WebSocket(tab.webSocketDebuggerUrl);
      await once(ws, 'open');
      let id = 0;
      const pending = new Map();
      const errors = [];
      ws.onmessage = event => {
        const data = JSON.parse(event.data);
        if (data.method === 'Runtime.exceptionThrown') errors.push(data.params);
        pending.get(data.id)?.(data);
      };
      function send(method, params = {}) {
        return new Promise((resolve, reject) => {
          const requestId = ++id;
          const timer = setTimeout(() => { pending.delete(requestId); reject(Error(method + ' timed out')); }, 10000);
          pending.set(requestId, data => {
            clearTimeout(timer);
            pending.delete(requestId);
            if (data.error) reject(Error(data.error.message));
            else resolve(data.result);
          });
          ws.send(JSON.stringify({ id: requestId, method, params }));
        });
      }
      async function run(expression) {
        const result = await send('Runtime.evaluate', { expression, returnByValue: true });
        assert.ok(!result.exceptionDetails, JSON.stringify(result));
        return result.result.value;
      }
      const click = selector => run('document.querySelector(' + JSON.stringify(selector) + ').click()');
      async function until(expression) {
        for (let attempt = 0; attempt < 120; attempt++) {
          const value = await run(expression);
          if (value) return value;
          await delay(50);
        }
        throw Error('Timed out: ' + expression + '\n' + JSON.stringify({ state: await run('({url:location.href,connected:window.qaSocket?.connected,active:document.querySelector(".screen.active")?.id,notice:document.querySelector("#session-notice")?.textContent})'), errors }));
      }
      await send('Runtime.enable');
      await send('Page.enable');
      await send('Emulation.setFocusEmulationEnabled', { enabled: true });
      await send('Page.addScriptToEvaluateOnNewDocument', { source: `
        window.qaEvents = [];
        Object.defineProperty(window, 'io', { configurable: true, set(fn) {
          Object.defineProperty(window, 'io', { configurable: true, value(options) {
            const socket = fn(${pollingOnly} ? { ...options, transports: ['polling'] } : options);
            window.qaSocket = socket;
            socket.onAny((event, data) => qaEvents.push({ event, data }));
            return socket;
          } });
        } });
      ` });
      await send('Page.navigate', { url: base });
      await until('window.qaSocket?.connected');
      const result = { ws, send, run, click, until, errors };
      pages.push(result);
      return result;
    }

    for (let index = 0; index < 4; index++) {
      const p = await page();
      if (index === 0) {
        await auditAccessibility(p, 'menu');
        await p.click('#btn-1p');
        await p.until('document.querySelector("#game-screen").classList.contains("active")');
        await p.run('window.confirm = () => true');
        await p.click('#btn-back-game');
        await p.until('document.querySelector("#menu-screen").classList.contains("active")');
        await p.click('#btn-2p');
        assert.ok(await p.run('document.querySelector("#menu-screen").classList.contains("active") && document.querySelector("#nickname-error").textContent.includes("nhập tên")'));
      }
      await p.run('document.querySelector("#nickname").value=' + JSON.stringify(['WWWWWWWWWWWWWWWWWWWW', 'An', '<Bình>', 'Chi'][index]) +
        ';document.querySelector("#nickname").dispatchEvent(new Event("change"))');
      await p.click('[data-mode="perm5"]');
      await p.click('#btn-2p');
    }
    const host = pages[0];
    await host.until('qaSocket.io.engine.transport.name === "websocket"');
    await host.click('#btn-create-room');
    const code = await host.until('document.querySelector("#room-code-display").textContent.match(/^[A-Z2-9]{5}$/)?.[0]');
    await host.run('Object.defineProperty(navigator, "clipboard", {configurable:true, value:{writeText: async value => window.qaCopied = value}})');
    await host.click('#btn-copy-code');
    assert.equal(await host.run('qaCopied'), code);
    await host.click('#btn-copy-invite');
    const invite = await host.until('window.qaCopied.startsWith("http") && qaCopied');
    const invited = pages[3];
    await invited.send('Page.navigate', { url: invite });
    await invited.until('window.qaSocket?.connected && document.querySelector("#lobby-screen").classList.contains("active")');
    assert.equal(await invited.run('document.querySelector("#input-room-code").value'), code);
    await invited.run('document.querySelector("#nickname").value = "Chi"; document.querySelector("#nickname").dispatchEvent(new Event("change"))');
    for (const p of pages.slice(1)) {
      await p.run('document.querySelector("#input-room-code").value=' + JSON.stringify(code));
      await p.run('document.querySelector("#join-form").requestSubmit()');
      await p.until('!document.querySelector("#room-info").classList.contains("hidden")');
    }
    await host.until('document.querySelectorAll("#players-list-box li").length===4');
    assert.equal(await host.run('document.querySelectorAll("#players-list-box .kick-player").length'), 3);
    assert.equal(await pages[1].run('document.querySelectorAll("#players-list-box .kick-player").length'), 0);
    await host.until('document.querySelector("#players-list-box").textContent.includes("<Bình>")');
    await auditAccessibility(host, 'lobby');
    assert.equal(await host.run('document.querySelector("#players-list-box bình") !== null'), false);
    for (const width of [320,390]) {
      await host.send('Emulation.setDeviceMetricsOverride', {width,height:900,deviceScaleFactor:1,mobile:false});
      assert.ok(await host.run('document.documentElement.scrollWidth<=document.documentElement.clientWidth'), 'Overflow at ' + width + 'px: ' + JSON.stringify(await host.run('Array.from(document.querySelectorAll("#app *")).filter(e=>e.getBoundingClientRect().right>innerWidth).map(e=>e.className).slice(0,8)')));
    }
    await host.send('Emulation.setDeviceMetricsOverride', {width:390,height:400,deviceScaleFactor:1,mobile:false});
    await host.click('#btn-start-host');
    for (const p of pages) await p.until('document.querySelector("#game-screen").classList.contains("active")');
    assert.ok(await host.run('document.activeElement.id === "guess-code"'));
    assert.ok(await host.run('document.querySelector("#btn-guess").getBoundingClientRect().bottom <= innerHeight'),
      'The submit button should be reachable immediately when the short viewport focuses the guess input');
    await auditAccessibility(host, 'game at 390 × 400');
    await pages[1].run('qaSocket.disconnect();true');
    await host.until('document.querySelector("#turn-indicator-text").textContent.includes("Tạm dừng")');
    assert.ok(await host.run('document.activeElement.id === "turn-indicator"'),
      'A pause should move focus from the hidden guess form to the visible pause status');
    await pages[1].run('qaSocket.connect();true');
    await pages[1].until('qaEvents.some(e=>e.event==="session-restored") && qaSocket.connected');
    await host.until('document.activeElement.id === "guess-code"');
    assert.equal(await pages[1].run('document.querySelectorAll("#grid-1p .guess-row").length'), 0);
    await host.send('Emulation.setDeviceMetricsOverride', {width:390,height:900,deviceScaleFactor:1,mobile:false});
    for (const p of pages) {
      assert.equal(await p.run('document.querySelectorAll("#turn-roster li").length'), 4);
      assert.ok(await p.run('document.querySelector("#turn-roster [aria-current]").textContent.includes("Đến lượt")'));
    }

    // Reload a participant in the middle of a live game, using the real per-tab token.
    await pages[2].send('Page.reload');
    await pages[2].until('window.qaSocket?.connected && document.querySelector("#game-screen").classList.contains("active")');
    assert.equal(await pages[2].run('qaEvents.find(e=>e.event==="session-restored").data.playerNumber'), 3);
    assert.ok(await pages[2].run('document.querySelector("#turn-roster .p3").textContent.includes("<Bình>")'));

    const permutations = [];
    function permute(prefix, remaining) {
      if (!remaining.length) permutations.push(prefix);
      for (let i = 0; i < remaining.length; i++) permute(prefix + remaining[i], remaining.slice(0, i) + remaining.slice(i + 1));
    }
    permute('', '12345');
    let winner;
    for (const [index, guess] of permutations.entries()) {
      const turn = await host.run('qaEvents.filter(e=>e.event==="game-started-2p"||e.event==="turn-update"||e.event==="room-presence").at(-1).data.currentTurn');
      const p = pages[turn - 1];
      await p.until('!document.querySelector("#guess-form").classList.contains("hidden")');
      await p.run('document.querySelector("#guess-code").value=' + JSON.stringify(guess) +
        ';document.querySelector("#guess-code").dispatchEvent(new Event("input",{bubbles:true}));document.querySelector("#guess-form").requestSubmit()');
      for (const other of pages) await other.until('document.querySelectorAll("#grid-1p .guess-row").length===' + (index + 1));
      const name = ['WWWWWWWWWWWWWWWWWWWW', 'An', '<Bình>', 'Chi'][turn - 1];
      assert.equal(await host.run('document.querySelector("#grid-1p .guess-row:last-child .player-tag-badge").textContent'), name);
      const result = await host.run('qaEvents.filter(e=>e.event==="guess-broadcast-2p").at(-1).data.result');
      if (index === 0) {
        // Count new restoration events so an earlier reconnect cannot satisfy this check.
        const restores = await pages[1].run('qaEvents.filter(e=>e.event==="session-restored").length');
        await pages[1].run('qaSocket.io.engine.close();true');
        await pages[1].until('qaEvents.filter(e=>e.event==="session-restored").length > ' + restores + ' && qaSocket.connected');
        assert.equal(await pages[1].run('document.querySelectorAll("#grid-1p .guess-row").length'), 1);
      }
      if (result === 5) { winner = turn; break; }
      await host.until('qaEvents.filter(e=>e.event==="turn-update"||e.event==="room-presence").at(-1).data.currentTurn!==' + turn);
    }
    assert.ok(winner);
    await host.send('Emulation.setDeviceMetricsOverride', {width:320,height:900,deviceScaleFactor:1,mobile:false});
    assert.ok(await host.run('document.documentElement.scrollWidth<=document.documentElement.clientWidth'));
    for (const p of pages) await p.until('document.querySelector("#result-screen").classList.contains("active")');
    await auditAccessibility(host, 'result');
    assert.ok(await host.run('document.querySelector("#session-scores").textContent.includes("1 thắng")'));
    await pages[3].click('#btn-rematch');
    await pages[3].until('document.querySelector("#lobby-notice").textContent.includes("xem xong")');
    for (const p of pages.slice(0, 3)) {
      assert.ok(await p.run('document.querySelector("#result-screen").classList.contains("active")'));
    }
    await pages[2].send('Page.reload');
    await pages[2].until('document.querySelector("#result-screen").classList.contains("active")');
    await host.click('#btn-rematch');
    await host.until('document.querySelector("#btn-start-host").disabled');
    await pages[1].click('#btn-rematch');
    await pages[2].click('#btn-rematch');
    await host.until('!document.querySelector("#btn-start-host").disabled');
    for (const p of pages) {
      await p.until('document.querySelector("#lobby-screen").classList.contains("active")');
      assert.equal(await p.run('document.querySelector("#room-code-display").textContent'), code);
    }
    // Host cannot switch four players into a two-player mode.
    await host.run('document.querySelector("#room-mode").value="wordle";document.querySelector("#room-mode").dispatchEvent(new Event("change"))');
    await host.until('document.querySelector("#lobby-error").textContent.includes("quá nhiều")');
    await host.run('document.querySelector("#room-mode").value="perm5";document.querySelector("#room-mode").dispatchEvent(new Event("change"))');
    await host.click('#btn-start-host');
    for (const p of pages) await p.until('document.querySelector("#game-screen").classList.contains("active")');
    for (const width of [320,390,768,1440]) {
      await host.send('Emulation.setDeviceMetricsOverride', { width, height:900, deviceScaleFactor:1, mobile:false });
      assert.ok(await host.run('document.documentElement.scrollWidth<=document.documentElement.clientWidth'), 'Overflow at ' + width + 'px: ' + JSON.stringify(await host.run('Array.from(document.querySelectorAll("#app *")).filter(e=>e.getBoundingClientRect().right>innerWidth).map(e=>e.className).slice(0,8)')));
    }
    await host.run('window.confirm = () => true');
    await host.click('#btn-back-game');
    await host.until('document.querySelector("#menu-screen").classList.contains("active")');
    for (const p of pages.slice(1)) {
      await p.until('document.querySelector("#turn-roster").children.length === 3');
      assert.ok(await p.run('document.querySelector("#game-screen").classList.contains("active")'));
      assert.ok(await p.run('document.querySelector("#turn-roster [aria-current]").textContent.includes("An")'));
      assert.ok(await p.run('document.querySelector("#turn-roster [aria-current]").textContent.includes("Chủ phòng")'));
    }
    for (const p of pages.slice(1)) {
      await p.run('window.confirm = () => true');
      if (await p.run('document.querySelector("#game-screen").classList.contains("active")')) {
        await p.click('#btn-back-game');
      } else {
        await p.click('#btn-back-lobby');
      }
      await p.until('document.querySelector("#menu-screen").classList.contains("active")');
    }
    for (const [index, p] of pages.entries()) {
      await p.click('[data-mode="perm5"]');
      await p.click('#btn-2p');
      await p.click('#btn-random-match');
      await p.until('!document.querySelector("#room-info").classList.contains("hidden")');
      await host.until('document.querySelector("#room-submode-display").textContent.includes("Phòng ghép ngẫu nhiên (' + (index + 1) + '/4 người)")');
    }
    await host.until('!document.querySelector("#btn-start-host").disabled');
    assert.equal(await host.run('document.querySelectorAll("#players-list-box .kick-player").length'), 3);
    await host.click('#players-list-box li:nth-child(4) .kick-player');
    assert.equal(await host.run('document.querySelector("#players-list-box li:nth-child(4) .kick-player").dataset.confirm'), 'true');
    await host.click('#players-list-box li:nth-child(4) .kick-player');
    await pages[3].until('document.querySelector("#menu-screen").classList.contains("active") && document.querySelector("#session-notice").textContent.includes("mời bạn rời")');
    for (const p of pages.slice(0, 3)) await p.until('document.querySelector("#players-list-box") && document.querySelectorAll("#players-list-box li").length === 3');

    await host.click('#btn-start-host');
    for (const p of pages.slice(0, 3)) {
      await p.until('document.querySelector("#game-screen").classList.contains("active")');
      assert.equal(await p.run('document.querySelectorAll("#turn-roster .kick-player").length'), 0);
    }

    for (const p of pages.slice(0, 3)) {
      await p.click('#btn-back-game');
      await p.until('document.querySelector("#menu-screen").classList.contains("active")');
    }
    const opponent = pages[3];
    for (const [p, name] of [[host, 'Minh'], [opponent, 'Chi']]) {
      await p.run('document.querySelector("#nickname").value=' + JSON.stringify(name) +
        ';document.querySelector("#nickname").dispatchEvent(new Event("change"))');
      await p.click('[data-mode="highlow"]');
      await p.click('#btn-2p');
      await p.click('#btn-random-match');
      await p.until('!document.querySelector("#room-info").classList.contains("hidden")');
    }
    await host.until('!document.querySelector("#btn-start-host").disabled');
    await host.click('#btn-start-host');
    async function submitDigits(p, form, input, value) {
      await p.run('document.querySelector(' + JSON.stringify(input) + ').value=' + JSON.stringify(value) +
        ';document.querySelector(' + JSON.stringify(input) + ').dispatchEvent(new Event("input", {bubbles:true}));' +
        'document.querySelector(' + JSON.stringify(form) + ').requestSubmit()');
    }
    for (const [p, code] of [[host, '0001'], [opponent, '0002']]) {
      await p.until('document.querySelector("#secret-screen").classList.contains("active")');
      if (p === host) await auditAccessibility(p, 'secret entry');
      await submitDigits(p, '#secret-form', '#secret-code', code);
    }
    await host.until('document.querySelector("#game-screen").classList.contains("active")');
    assert.equal(await host.run('document.querySelector("#mode-label").textContent'), 'Minh');
    assert.equal(await host.run('Array.from(document.querySelectorAll(".board-label"), label => label.textContent).join(", ")'), 'Minh (Bạn), Chi');
    await opponent.until('document.querySelector("#turn-indicator-text").textContent === "Lượt của Minh"');
    await submitDigits(host, '#guess-form', '#guess-code', '0002');
    await host.until('document.querySelector("#turn-indicator-text").textContent === "Lượt của Chi"');
    await submitDigits(opponent, '#guess-form', '#guess-code', '0000');
    await host.until('document.querySelector("#result-screen").classList.contains("active")');
    assert.equal(await host.run('Array.from(document.querySelectorAll(".secret-label"), label => label.textContent).join(", ")'), 'Mật mã của Minh, Mật mã của Chi');

    const pollingPage = await page({ pollingOnly: true });
    assert.equal(await pollingPage.run('qaSocket.io.engine.transport.name'), 'polling');
    await pollingPage.click('#btn-1p');
    await pollingPage.until('qaEvents.some(({event}) => event === "game-started-1p")');
    assert.equal(await pollingPage.run('qaSocket.io.engine.transport.name'), 'polling');

    for (const p of pages) assert.equal(p.errors.length, 0, JSON.stringify(p.errors));
    console.log('PASS four-player UI, invite, reconnect, rematch, responsive, random queue, host kick, WebSocket, polling and axe on five screens');
    browser = new WebSocket('ws://127.0.0.1:' + debug.trim().split(String.fromCharCode(10))[0] + debug.trim().split(String.fromCharCode(10))[1]);
    await once(browser, 'open');
    browser.send(JSON.stringify({ id:1, method:'Browser.close' }));
  } finally {
    pages.forEach(p => p.ws.close());
    browser?.close();
    chrome.kill();
    if (game) await game.close();
    // Only delete the verified, uniquely created temporary directory.
    if (path.dirname(directory) === os.tmpdir() && path.basename(directory).startsWith('codecracker-e2e-')) {
      await fs.rm(directory, { recursive:true, force:true, maxRetries:5, retryDelay:200 });
    }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
