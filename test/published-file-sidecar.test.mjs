import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createConfig } from '../ccm-sidecar/config.mjs';
import { createCcmOAuthServer, listenCcmOAuthServer, closeCcmOAuthServer, createPrivatePublicationServer } from '../ccm-sidecar/server.mjs';

async function listenPrivate(runtime) {
  const server = createPrivatePublicationServer(runtime);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return server;
}

test('HTTPS file sidecar streams 16 MiB without OAuth and redacts URL tokens', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccm-publish-proxy-'));
  const token = '12345678-1234-4234-8234-123456789abc';
  const bytes = Buffer.alloc(16 * 1024 * 1024, 0x61);
  const upstream = http.createServer((req, res) => {
    if (req.url !== '/ccm/download/' + token) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream',
      'Content-Length': bytes.length, 'Content-Disposition': 'attachment; filename="test.bin"' });
    res.end(bytes);
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const config = createConfig({
    rootDir: root, readConfigFile: false, port: 0, allowEphemeral: true, approvalSecret: 'A'.repeat(32),
    configValues: { CCM_ISSUER: 'https://example.test/ccm', CCM_RESOURCE: 'https://example.test/ccm/mcp' },
  });
  const server = createCcmOAuthServer({ config, downloadUpstreamPort: upstream.address().port });
  const cf = createCcmOAuthServer({ config, oauthStore: server.store, trustCloudflare: true, downloadUpstreamPort: upstream.address().port });
  const privateServer = await listenPrivate(server);
  try {
    await listenCcmOAuthServer(server, 0);
    await listenCcmOAuthServer(cf, 0);
    const base = 'http://127.0.0.1:' + privateServer.address().port;
    const url = base + '/ccm/download/' + token;
    assert.equal((await fetch(base + '/ccm/download/start/' + token)).status, 404);
    const received = await fetch(url);
    assert.equal(received.status, 200);
    assert.equal((await received.arrayBuffer()).byteLength, bytes.length);
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
    const tracked = await fetch(url + '?utm_source=chatgpt.com');
    assert.equal(tracked.status, 200);
    assert.equal((await tracked.arrayBuffer()).byteLength, bytes.length);
    assert.equal((await fetch(url + '?leak=1', { method: 'POST' })).status, 405);
    assert.equal((await fetch(base + '/ccm/download/not-a-token?utm_source=chatgpt.com')).status, 404);
    assert.equal((await fetch(base + '/ccm/mcp', { method: 'POST' })).status, 404);
    assert.equal((await fetch(base + '/ccm/preview/icon.png')).status, 404);
    assert.equal((await fetch(base + '/oauth-owner', { method: 'POST' })).status, 404);
    for (const publicServer of [server, cf]) {
      const publicBase = 'http://127.0.0.1:' + publicServer.server.address().port;
      assert.equal((await fetch(publicBase + '/ccm/download/' + token)).status, 404);
      assert.equal((await fetch(publicBase + '/ccm/preview/' + token)).status, 404);
      assert.equal((await fetch(publicBase + '/ccm/mcp', { method: 'POST' })).status, 401);
      assert.equal((await fetch(publicBase + '/ccm/preview/icon.png')).status, 200);
    }
    const trace = await fs.readFile(path.join(config.logDir, 'ccm-http.log'), 'utf8');
    assert.ok(!trace.includes(token));
    assert.match(trace, /\[redacted\]/);
  } finally {
    await new Promise(resolve => privateServer.close(resolve));
    await closeCcmOAuthServer(cf);
    await closeCcmOAuthServer(server);
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('File sidecar blocks invalid upstream Content-Length and redirects', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccm-publish-limit-'));
  const token = '12345678-1234-4234-8234-123456789abc';
  let redirect = false;
  const upstream = http.createServer((_req, res) => {
    if (redirect) { res.writeHead(302, { location: 'https://example.com' }); res.end(); }
    else { res.writeHead(200, { 'content-length': String(Number.MAX_SAFE_INTEGER + 1) }); res.end(); }
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const config = createConfig({ rootDir: root, readConfigFile: false, port: 0, allowEphemeral: true,
    approvalSecret: 'A'.repeat(32),
    configValues: { CCM_ISSUER: 'https://example.test/ccm', CCM_RESOURCE: 'https://example.test/ccm/mcp' } });
  const server = createCcmOAuthServer({ config, downloadUpstreamPort: upstream.address().port });
  const privateServer = await listenPrivate(server);
  try {
    const url = 'http://127.0.0.1:' + privateServer.address().port + '/ccm/download/' + token;
    assert.equal((await fetch(url)).status, 502);
    redirect = true;
    assert.equal((await fetch(url)).status, 502);
  } finally {
    await new Promise(resolve => privateServer.close(resolve));
    await closeCcmOAuthServer(server);
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Sidecar proxies safe plain-text view over existing preview route', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccm-text-proxy-'));
  const token = '12345678-1234-4234-8234-123456789abc';
  const payload = Buffer.from('<script>non-executable source</script>');
  const upstream = http.createServer((req, res) => {
    if (req.url !== '/ccm/preview/' + token) { res.writeHead(404); res.end(); return; }
    if (req.headers.range === 'bytes=0-3') {
      res.writeHead(206, { 'Content-Type': 'text/plain', 'Content-Length': 4,
        'Content-Range': 'bytes 0-3/' + payload.length, 'Accept-Ranges': 'bytes' });
      res.end(payload.subarray(0, 4));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': payload.length, 'Content-Disposition': 'inline' });
    res.end(payload);
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const config = createConfig({ rootDir: root, readConfigFile: false, port: 0,
    allowEphemeral: true, approvalSecret: 'A'.repeat(32),
    configValues: { CCM_ISSUER: 'https://example.test/ccm', CCM_RESOURCE: 'https://example.test/ccm/mcp' } });
  const server = createCcmOAuthServer({ config, downloadUpstreamPort: upstream.address().port });
  const privateServer = await listenPrivate(server);
  try {
    const base = 'http://127.0.0.1:' + privateServer.address().port;
    const url = base + '/ccm/preview/' + token;
    const result = await fetch(url + '?utm_source=chatgpt.com');
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(result.headers.get('content-disposition'), 'inline');
    assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await result.text(), payload.toString());
    const part = await fetch(url, { headers: { Range: 'bytes=0-3' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 0-3/' + payload.length);
    assert.equal(await part.text(), payload.subarray(0, 4).toString());
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
    assert.equal((await fetch(base + '/ccm/preview/not-a-token')).status, 404);
  } finally {
    await new Promise(resolve => privateServer.close(resolve));
    await closeCcmOAuthServer(server);
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});
