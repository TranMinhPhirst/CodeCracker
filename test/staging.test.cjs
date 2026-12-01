const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { createHash, X509Certificate } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function readHealth(url, cert) {
  const request = https.get(url + '/health', { ca: cert });
  const [response] = await once(request, 'response');
  const buffers = [];
  for await (const part of response) buffers.push(part);
  assert.equal(response.statusCode, 200);
  return JSON.parse(Buffer.concat(buffers));
}

async function smoke() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codecracker-staging-'));
  const keyFile = path.join(directory, 'key.pem');
  const certFile = path.join(directory, 'cert.pem');
  const revision = '0123456789abcdef'.repeat(2) + '01234567';
  let proxy;
  let app;
  const sockets = new Set();
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', keyFile, '-out', certFile], { stdio: 'pipe', windowsHide: true });
    const [key, cert] = await Promise.all([fs.readFile(keyFile), fs.readFile(certFile)]);
    const publicKey = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' });
    const pin = createHash('sha256').update(publicKey).digest('base64');

    let backendPort;
    function upstream(request) {
      return http.request({
        hostname: '127.0.0.1', port: backendPort, path: request.url, method: request.method,
        headers: { ...request.headers, 'x-forwarded-for': request.socket.remoteAddress, 'x-forwarded-proto': 'https' }
      });
    }
    proxy = https.createServer({ key, cert }, (request, response) => {
      const backend = upstream(request);
      backend.on('error', () => response.writeHead(502).end());
      backend.on('response', result => {
        response.writeHead(result.statusCode, result.headers);
        result.pipe(response);
      });
      request.pipe(backend);
    });
    proxy.on('connection', socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    proxy.on('upgrade', (request, client, head) => {
      const backend = upstream(request);
      backend.on('error', () => client.destroy());
      backend.on('response', response => {
        client.end('HTTP/1.1 ' + response.statusCode + ' ' + response.statusMessage + '\r\nConnection: close\r\n\r\n');
        response.resume();
      });
      backend.on('upgrade', (response, socket, backendHead) => {
        const headers = [];
        for (let index = 0; index < response.rawHeaders.length; index += 2) {
          headers.push(response.rawHeaders[index] + ': ' + response.rawHeaders[index + 1]);
        }
        client.write(['HTTP/1.1 101 Switching Protocols', ...headers, '', ''].join('\r\n'));
        if (backendHead.length) client.write(backendHead);
        if (head.length) socket.write(head);
        client.on('error', () => socket.destroy());
        socket.on('error', () => client.destroy());
        client.pipe(socket);
        socket.pipe(client);
      });
      backend.end();
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const url = 'https://127.0.0.1:' + proxy.address().port;

    app = spawn(process.execPath, ['server.js'], {
      env: {
        ...process.env, HOST: '127.0.0.1', NODE_ENV: 'production', PORT: '0',
        CORS_ORIGIN: '', RENDER_EXTERNAL_URL: '', RENDER_GIT_COMMIT: revision, TRUST_PROXY: '127.0.0.1'
      },
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true
    });
    app.stdout.setEncoding('utf8');
    let startup = '';
    const ready = new Promise((resolve, reject) => {
      app.once('error', reject);
      app.once('exit', code => reject(new Error('Server exited before listening with code ' + code)));
      app.stdout.on('data', chunk => {
        startup += chunk;
        const port = startup.match(/listening on port (\d+)/)?.[1];
        if (port) resolve(Number(port));
      });
    });
    const startupTimeout = new AbortController();
    try {
      backendPort = await Promise.race([ready, delay(5000, null, { signal: startupTimeout.signal }).then(() => {
        throw new Error('Timed out waiting for app startup: ' + startup);
      })]);
    } finally {
      startupTimeout.abort();
    }
    const health = await readHealth(url, cert);
    assert.equal(health.ok, true);
    assert.equal(health.revision, revision);
    const browser = spawn(process.execPath, [path.join(__dirname, 'browser.test.cjs')], {
      env: { ...process.env, CODECRACKER_TEST_URL: url, CODECRACKER_TEST_CA_PIN: pin },
      stdio: 'inherit',
      timeout: 120000,
      windowsHide: true
    });
    const [browserStatus] = await once(browser, 'exit');
    assert.equal(browserStatus, 0, 'Browser smoke test failed');
    if (process.platform !== 'win32') {
      const shutdown = once(app, 'exit');
      app.kill('SIGTERM');
      const [exitCode] = await shutdown;
      assert.equal(exitCode, 0, 'App should exit cleanly after SIGTERM');
    }
    console.log('PASS production entry point and revision through a local HTTPS reverse proxy');
  } finally {
    for (const socket of sockets) socket.destroy();
    if (proxy?.listening) await new Promise(resolve => proxy.close(resolve));
    if (app?.pid && app.exitCode === null && app.signalCode === null) {
      const exited = once(app, 'exit');
      app.kill('SIGTERM');
      await exited;
    }
    const [tempRoot, fixturePath] = await Promise.all([fs.realpath(os.tmpdir()), fs.realpath(directory)]);
    assert.equal(path.dirname(fixturePath), tempRoot);
    assert.match(path.basename(fixturePath), /^codecracker-staging-[a-z0-9]+$/i);
    await fs.rm(fixturePath, { recursive: true, force: true });
  }
}

smoke().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
