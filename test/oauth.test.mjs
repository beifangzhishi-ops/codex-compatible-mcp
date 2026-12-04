import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createConfig } from '../ccm-sidecar/config.mjs';
import { relocateState } from '../scripts/relocate-state.mjs';
import {
  OAuthStore,
  createPkceChallenge,
} from '../ccm-sidecar/oauth.mjs';
import {
  closeCcmOAuthServer,
  createCcmOAuthServer,
  createOAuthOwnerServer,
  listenCcmOAuthServer,
} from '../ccm-sidecar/server.mjs';

function metadata() {
  return {
    client_name: 'ccm-oauth-test',
    redirect_uris: ['http://127.0.0.1:19001/callback'],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

// Windows may allocate test-only ephemeral ports that Fetch forbids even for
// loopback. Use the HTTP client directly when testing the sidecar's wire API.
function httpRequestLocal(url, options = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, {
      method: options.method || 'GET',
      headers: options.headers,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve(new Response(Buffer.concat(chunks), {
        status: response.statusCode,
        headers: response.headers,
      })));
    });
    request.on('error', reject);
    request.end(options.body);
  });
}

test('OAuth config exposes CCM protected-resource identities', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccm-oauth-config-'));
  try {
    const config = createConfig({
      rootDir: root,
      readConfigFile: false,
      configValues: {
        CCM_ISSUER: 'https://example.test/ccm',
        CCM_RESOURCE: 'https://example.test/ccm/mcp',
      },
      allowEphemeral: true,
    });

    assert.equal(config.issuer, 'https://example.test/ccm');
    assert.equal(config.resource, 'https://example.test/ccm/mcp');
    assert.equal(
      config.protectedResourceMetadataUrl,
      'https://example.test/.well-known/oauth-protected-resource/ccm/mcp',
    );
    assert.equal(
      config.authorizationServerMetadataUrl,
      'https://example.test/.well-known/oauth-authorization-server/ccm',
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('OAuth store enforces PKCE, refresh rotation, and family revocation', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccm-oauth-store-'));
  try {
    const resource = 'https://example.test/ccm/mcp';
    const store = new OAuthStore(path.join(root, 'state.json'));

    assert.throws(
      () => store.registerClient({
        ...metadata(),
        redirect_uris: ['http://example.com/callback'],
      }),
      (error) => error?.code === 'invalid_redirect_uri',
    );

    const client = store.registerClient(metadata());
    const verifier = 'A'.repeat(64);
    const code = store.createAuthorizationCode({
      clientId: client.clientId,
      redirectUri: metadata().redirect_uris[0],
      codeChallenge: createPkceChallenge(verifier),
      codeChallengeMethod: 'S256',
      resource,
      scope: 'mcp',
    });

    const first = store.exchangeAuthorizationCode({
      code,
      clientId: client.clientId,
      redirectUri: metadata().redirect_uris[0],
      codeVerifier: verifier,
      resource,
      tokenTtlSeconds: 3600,
    });
    assert.equal(
      store.validateAccessToken(first.accessToken, resource)?.clientId,
      client.clientId,
    );

    const second = store.exchangeRefreshToken({
      refreshToken: first.refreshToken,
      clientId: client.clientId,
      resource,
      scope: null,
      tokenTtlSeconds: 3600,
    });
    assert.notEqual(second.refreshToken, first.refreshToken);

    assert.equal(store.revokeToken(second.refreshToken), true);
    assert.equal(store.validateAccessToken(second.accessToken, resource), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});


test('OAuth sidecar serves metadata and bearer challenge', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccm-oauth-http-'));
  const config = createConfig({
    rootDir: root,
    readConfigFile: false,
    configValues: {
      CCM_ISSUER: 'https://example.test/ccm',
      CCM_RESOURCE: 'https://example.test/ccm/mcp',
    },
    port: 0,
    allowEphemeral: true,
    approvalSecret: 'A'.repeat(32),
  });
  const runtime = createCcmOAuthServer({ config });
  try {
    await listenCcmOAuthServer(runtime, 0);
    const address = runtime.server.address();
    const base = 'http://127.0.0.1:' + address.port;

    const metadataResponse = await httpRequestLocal(
      base + '/.well-known/oauth-authorization-server/ccm',
    );
    assert.equal(metadataResponse.status, 200);
    const metadataBody = await metadataResponse.json();
    assert.equal(metadataBody.issuer, 'https://example.test/ccm');
    assert.equal(metadataBody.code_challenge_methods_supported[0], 'S256');

    const protectedResponse = await httpRequestLocal(base + '/ccm/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(protectedResponse.status, 401);
    assert.match(
      protectedResponse.headers.get('www-authenticate') || '',
      /oauth-protected-resource\/ccm\/mcp/,
    );
  } finally {
    await closeCcmOAuthServer(runtime);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('OAuth sidecar safely persists initialize data and recovers a stale upstream session', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccm-oauth-session-'));
  let upstreamSession = 0;
  let activeSession = null;
  const upstream = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (payload.method === 'initialize') {
        upstreamSession += 1;
        activeSession = 'upstream-' + upstreamSession;
        response.statusCode = 200;
        response.setHeader('content-type', 'application/json');
        response.setHeader('mcp-session-id', activeSession);
        response.end(JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            serverInfo: { name: 'fake-upstream', version: '1' },
          },
        }));
        return;
      }
      if (request.headers['mcp-session-id'] !== activeSession) {
        response.statusCode = 400;
        response.end('invalid session');
        return;
      }
      response.statusCode = 200;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        jsonrpc: '2.0',
        id: payload.id,
        result: { ok: true },
      }));
    });
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;

  const config = createConfig({
    rootDir: root,
    readConfigFile: false,
    configValues: {
      CCM_ISSUER: 'https://example.test/ccm',
      CCM_RESOURCE: 'https://example.test/ccm/mcp',
    },
    port: 0,
    allowEphemeral: true,
    approvalSecret: 'A'.repeat(32),
  });
  const store = new OAuthStore(config.stateFile);
  const client = store.registerClient(metadata());
  const verifier = 'B'.repeat(64);
  const code = store.createAuthorizationCode({
    clientId: client.clientId,
    redirectUri: metadata().redirect_uris[0],
    codeChallenge: createPkceChallenge(verifier),
    codeChallengeMethod: 'S256',
    resource: config.resource,
    scope: 'mcp',
  });
  const token = store.exchangeAuthorizationCode({
    code,
    clientId: client.clientId,
    redirectUri: metadata().redirect_uris[0],
    codeVerifier: verifier,
    resource: config.resource,
    tokenTtlSeconds: 3600,
  }).accessToken;

  let runtime = createCcmOAuthServer({
    config,
    oauthStore: store,
    upstreamUrl: 'http://127.0.0.1:' + upstreamPort,
  });
  try {
    await listenCcmOAuthServer(runtime, 0);
    let base = 'http://127.0.0.1:' + runtime.server.address().port;
    const headers = {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const initialized = await fetch(base + '/ccm/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'sidecar-recovery-test', version: '1' },
        },
      }),
    });
    assert.equal(initialized.status, 200);

    const persisted = JSON.parse(
      await fs.readFile(config.upstreamSessionFile, 'utf8'),
    );
    assert.equal(persisted.version, 2);
    assert.equal(persisted.initializeRequest.payload.method, 'initialize');
    assert.equal(persisted.initializeRequest.headers.authorization, undefined);

    await closeCcmOAuthServer(runtime);
    runtime = null;
    activeSession = 'stale-session';

    runtime = createCcmOAuthServer({
      config,
      oauthStore: store,
      upstreamUrl: 'http://127.0.0.1:' + upstreamPort,
    });
    await listenCcmOAuthServer(runtime, 0);
    base = 'http://127.0.0.1:' + runtime.server.address().port;
    const toolResponse = await fetch(base + '/ccm/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'noop', arguments: {} },
      }),
    });
    assert.equal(toolResponse.status, 200);
    assert.equal(upstreamSession, 2);
  } finally {
    if (runtime) await closeCcmOAuthServer(runtime);
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('OAuth sidecar isolates repeated JSON-RPC ids across sessionless requests', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccm-oauth-isolation-'));
  let upstreamSession = 0;
  const toolSessions = [];
  const upstream = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (payload.method === 'initialize') {
        upstreamSession += 1;
        const sessionId = 'isolated-' + upstreamSession;
        response.statusCode = 200;
        response.setHeader('content-type', 'application/json');
        response.setHeader('mcp-session-id', sessionId);
        response.end(JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            serverInfo: { name: 'fake-upstream', version: '1' },
          },
        }));
        return;
      }
      if (request.method === 'DELETE') {
        response.statusCode = 200;
        response.end();
        return;
      }
      const sessionId = request.headers['mcp-session-id'];
      toolSessions.push(sessionId);
      const label = payload.params?.arguments?.label || 'unknown';
      const delay = label === 'slow' ? 60 : 5;
      setTimeout(() => {
        response.statusCode = 200;
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: { label, sessionId },
        }));
      }, delay);
    });
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;

  const config = createConfig({
    rootDir: root,
    readConfigFile: false,
    configValues: {
      CCM_ISSUER: 'https://example.test/ccm',
      CCM_RESOURCE: 'https://example.test/ccm/mcp',
    },
    port: 0,
    allowEphemeral: true,
    approvalSecret: 'A'.repeat(32),
  });
  const store = new OAuthStore(config.stateFile);
  const client = store.registerClient(metadata());
  const verifier = 'D'.repeat(64);
  const code = store.createAuthorizationCode({
    clientId: client.clientId,
    redirectUri: metadata().redirect_uris[0],
    codeChallenge: createPkceChallenge(verifier),
    codeChallengeMethod: 'S256',
    resource: config.resource,
    scope: 'mcp',
  });
  const token = store.exchangeAuthorizationCode({
    code,
    clientId: client.clientId,
    redirectUri: metadata().redirect_uris[0],
    codeVerifier: verifier,
    resource: config.resource,
    tokenTtlSeconds: 3600,
  }).accessToken;
  const runtime = createCcmOAuthServer({
    config,
    oauthStore: store,
    upstreamUrl: 'http://127.0.0.1:' + upstreamPort,
  });
  try {
    await listenCcmOAuthServer(runtime, 0);
    const base = 'http://127.0.0.1:' + runtime.server.address().port;
    const headers = {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const initialized = await fetch(base + '/ccm/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'sidecar-isolation-test', version: '1' },
        },
      }),
    });
    assert.equal(initialized.status, 200);

    const call = (label) => fetch(base + '/ccm/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'tools/call',
        params: { name: 'noop', arguments: { label } },
      }),
    }).then(async (result) => ({
      status: result.status,
      session: result.headers.get('mcp-session-id'),
      body: await result.json(),
    }));

    const [slow, fast] = await Promise.all([call('slow'), call('fast')]);
    assert.equal(slow.status, 200);
    assert.equal(fast.status, 200);
    assert.equal(slow.body.result.label, 'slow');
    assert.equal(fast.body.result.label, 'fast');
    assert.equal(slow.session, null);
    assert.equal(fast.session, null);
    assert.equal(toolSessions.length, 2);
    assert.equal(new Set(toolSessions).size, 2);
    assert.equal(upstreamSession, 3);
  } finally {
    await closeCcmOAuthServer(runtime);
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('OAuth sidecar gives each downstream initialize its own upstream session', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccm-oauth-init-scope-'));
  let upstreamSession = 0;
  const upstream = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (payload.method === 'initialize') {
        upstreamSession += 1;
        const sessionId = 'client-' + upstreamSession;
        response.statusCode = 200;
        response.setHeader('content-type', 'application/json');
        response.setHeader('mcp-session-id', sessionId);
        response.end(JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            serverInfo: { name: 'fake-upstream', version: '1' },
          },
        }));
        return;
      }
      response.statusCode = 200;
      response.end('{}');
    });
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  const config = createConfig({
    rootDir: root,
    readConfigFile: false,
    configValues: {
      CCM_ISSUER: 'https://example.test/ccm',
      CCM_RESOURCE: 'https://example.test/ccm/mcp',
    },
    port: 0,
    allowEphemeral: true,
    approvalSecret: 'A'.repeat(32),
  });
  const store = new OAuthStore(config.stateFile);
  const client = store.registerClient(metadata());
  const verifier = 'E'.repeat(64);
  const code = store.createAuthorizationCode({
    clientId: client.clientId,
    redirectUri: metadata().redirect_uris[0],
    codeChallenge: createPkceChallenge(verifier),
    codeChallengeMethod: 'S256',
    resource: config.resource,
    scope: 'mcp',
  });
  const token = store.exchangeAuthorizationCode({
    code,
    clientId: client.clientId,
    redirectUri: metadata().redirect_uris[0],
    codeVerifier: verifier,
    resource: config.resource,
    tokenTtlSeconds: 3600,
  }).accessToken;
  const runtime = createCcmOAuthServer({
    config,
    oauthStore: store,
    upstreamUrl: 'http://127.0.0.1:' + upstreamPort,
  });
  try {
    await listenCcmOAuthServer(runtime, 0);
    const base = 'http://127.0.0.1:' + runtime.server.address().port;
    const headers = {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const initialize = (id, name) => fetch(base + '/ccm/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name, version: '1' },
        },
      }),
    });
    const first = await initialize(1, 'client-a');
    const second = await initialize(1, 'client-b');
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.notEqual(
      first.headers.get('mcp-session-id'),
      second.headers.get('mcp-session-id'),
    );
    assert.equal(upstreamSession, 2);
  } finally {
    await closeCcmOAuthServer(runtime);
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('OAuth sidecar refreshes an invalid downstream session with that client initialize template', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccm-oauth-refresh-scope-'));
  let upstreamSession = 0;
  const sessionClient = new Map();
  const invalidSessions = new Set();
  const initializeClients = [];
  const initializeUserAgents = [];
  const upstream = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (payload.method === 'initialize') {
        upstreamSession += 1;
        const clientName = payload.params?.clientInfo?.name || 'unknown';
        const sessionId = 'refresh-' + upstreamSession;
        initializeClients.push(clientName);
        initializeUserAgents.push(request.headers['user-agent']);
        sessionClient.set(sessionId, clientName);
        response.statusCode = 200;
        response.setHeader('content-type', 'application/json');
        response.setHeader('mcp-session-id', sessionId);
        response.end(JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            serverInfo: { name: 'fake-upstream', version: '1' },
          },
        }));
        return;
      }
      if (request.method === 'DELETE') {
        response.statusCode = 200;
        response.end();
        return;
      }
      const sessionId = request.headers['mcp-session-id'];
      if (invalidSessions.has(sessionId)) {
        response.statusCode = 400;
        response.end('invalid session');
        return;
      }
      response.statusCode = 200;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        jsonrpc: '2.0',
        id: payload.id,
        result: { client: sessionClient.get(sessionId), userAgent: request.headers['user-agent'] },
      }));
    });
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  const config = createConfig({
    rootDir: root,
    readConfigFile: false,
    configValues: {
      CCM_ISSUER: 'https://example.test/ccm',
      CCM_RESOURCE: 'https://example.test/ccm/mcp',
    },
    port: 0,
    allowEphemeral: true,
    approvalSecret: 'A'.repeat(32),
  });
  const store = new OAuthStore(config.stateFile);
  const client = store.registerClient(metadata());
  const verifier = 'F'.repeat(64);
  const code = store.createAuthorizationCode({
    clientId: client.clientId,
    redirectUri: metadata().redirect_uris[0],
    codeChallenge: createPkceChallenge(verifier),
    codeChallengeMethod: 'S256',
    resource: config.resource,
    scope: 'mcp',
  });
  const token = store.exchangeAuthorizationCode({
    code,
    clientId: client.clientId,
    redirectUri: metadata().redirect_uris[0],
    codeVerifier: verifier,
    resource: config.resource,
    tokenTtlSeconds: 3600,
  }).accessToken;
  const runtime = createCcmOAuthServer({
    config,
    oauthStore: store,
    upstreamUrl: 'http://127.0.0.1:' + upstreamPort,
  });
  try {
    await listenCcmOAuthServer(runtime, 0);
    const base = 'http://127.0.0.1:' + runtime.server.address().port;
    const headers = {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const initialize = async (name, userAgent) => fetch(base + '/ccm/mcp', {
      method: 'POST',
      headers: { ...headers, 'user-agent': userAgent },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name, version: '1' },
        },
      }),
    });

    const clientA = await initialize('client-a', 'Google');
    const clientB = await initialize('client-b', 'openai-mcp/1.0.0');
    const sessionA = clientA.headers.get('mcp-session-id');
    const sessionB = clientB.headers.get('mcp-session-id');
    assert.notEqual(sessionA, sessionB);
    invalidSessions.add(sessionA);

    const tool = await fetch(base + '/ccm/mcp', {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sessionA, 'user-agent': 'Google' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'tools/call',
        params: { name: 'noop', arguments: {} },
      }),
    });
    assert.equal(tool.status, 200);
    const body = await tool.json();
    assert.equal(body.result.client, 'client-a');
    assert.equal(body.result.userAgent, 'Google');
    assert.deepEqual(initializeClients, ['client-a', 'client-b', 'client-a']);
    assert.deepEqual(initializeUserAgents, ['Google', 'openai-mcp/1.0.0', 'Google']);
    const call = (session, userAgent, id, authorization = headers.authorization) => httpRequestLocal(base + '/ccm/mcp', {
      method: 'POST',
      headers: { ...headers, authorization, 'user-agent': userAgent, ...(session ? { 'mcp-session-id': session } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'noop', arguments: { privateValue: 'private-argument-marker' } } }),
    });
    assert.equal((await call(sessionA, 'Google', 2)).status, 200);
    assert.equal((await call(sessionB, 'OpenAI Example', 3)).status, 200);
    assert.equal((await call(null, 'Sessionless', 4)).status, 200);
    assert.equal(initializeUserAgents.at(-1), 'Sessionless');
    assert.equal((await call('unknown-session', 'Unknown', 5)).status, 200);
    assert.equal((await call('unknown-session', 'Unknown', 6)).status, 200);
    const secondClient = store.registerClient({ ...metadata(), client_name: 'second-oauth-client' });
    const secondToken = store.mintTokenPair({ clientId: secondClient.clientId, resource: config.resource, scope: 'mcp', tokenTtlSeconds: 3600 }).accessToken;
    assert.equal((await call(sessionA, 'Other OAuth', 7, 'Bearer ' + secondToken)).status, 200);
    const log = await fs.readFile(path.join(config.logDir, 'ccm-http.log'), 'utf8');
    const entry = id => log.split('\n').find(line => line.includes(`method=tools/call rpcId=${id} tool=noop `));
    assert.match(entry(0), /userAgent="Google" oauthClientName="ccm-oauth-test" mcpClientName="client-a" mcpClientVersion="1"/);
    assert.match(entry(2), /userAgent="Google" oauthClientName="ccm-oauth-test" mcpClientName="client-a" mcpClientVersion="1"/);
    assert.match(entry(3), /userAgent="OpenAI Example" oauthClientName="ccm-oauth-test" mcpClientName="client-b" mcpClientVersion="1"/);
    for (const id of [4, 5, 6]) assert.match(entry(id), /mcpClientName=null mcpClientVersion=null/);
    assert.match(entry(7), /oauthClientName="second-oauth-client" mcpClientName=null mcpClientVersion=null/);
    for (const secret of [token, secondToken, sessionA, sessionB, 'private-argument-marker']) assert.ok(!log.includes(secret));
  } finally {
    await closeCcmOAuthServer(runtime);
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('OAuth sidecar declines session-multiplexed GET SSE instead of sharing one upstream stream', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccm-oauth-get-'));
  const config = createConfig({
    rootDir: root,
    readConfigFile: false,
    configValues: {
      CCM_ISSUER: 'https://example.test/ccm',
      CCM_RESOURCE: 'https://example.test/ccm/mcp',
    },
    port: 0,
    allowEphemeral: true,
    approvalSecret: 'A'.repeat(32),
  });
  const store = new OAuthStore(config.stateFile);
  const client = store.registerClient(metadata());
  const verifier = 'C'.repeat(64);
  const code = store.createAuthorizationCode({
    clientId: client.clientId,
    redirectUri: metadata().redirect_uris[0],
    codeChallenge: createPkceChallenge(verifier),
    codeChallengeMethod: 'S256',
    resource: config.resource,
    scope: 'mcp',
  });
  const token = store.exchangeAuthorizationCode({
    code,
    clientId: client.clientId,
    redirectUri: metadata().redirect_uris[0],
    codeVerifier: verifier,
    resource: config.resource,
    tokenTtlSeconds: 3600,
  }).accessToken;
  const runtime = createCcmOAuthServer({ config, oauthStore: store });
  try {
    await listenCcmOAuthServer(runtime, 0);
    const base = 'http://127.0.0.1:' + runtime.server.address().port;
    const response = await fetch(base + '/ccm/mcp', {
      method: 'GET',
      headers: {
        authorization: 'Bearer ' + token,
        accept: 'text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      },
    });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'POST, DELETE');
  } finally {
    await closeCcmOAuthServer(runtime);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('refresh replay tolerates immediate retry without revocation, revokes delayed replay', async () => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'ccm-oauth-replay-'));
  try {
    let now=Date.now();
    const store=new OAuthStore(path.join(root,'state.json'),()=>now);
    const client=store.registerClient(metadata());
    const args={clientId:client.clientId,resource:'https://example.test/ccm/mcp',scope:'mcp',tokenTtlSeconds:3600};
    const first=store.mintTokenPair(args);
    const second=store.exchangeRefreshToken({...args,refreshToken:first.refreshToken});
    assert.throws(()=>store.exchangeRefreshToken({...args,refreshToken:first.refreshToken}),e=>e.refreshReplay==='retry_window');
    assert.ok(store.validateAccessToken(second.accessToken,args.resource));
    now+=61_000;
    assert.throws(()=>store.exchangeRefreshToken({...args,refreshToken:first.refreshToken}),e=>e.refreshReplay==='revoked');
    assert.equal(store.validateAccessToken(second.accessToken,args.resource),null);
    assert.equal(store.listAuthorizations().length,0);
  } finally {await fs.rm(root,{recursive:true,force:true});}
});

test('parallel OAuth origins use resource-scoped tokens and CF listener denies private routes',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'ccm-oauth-dual-'));
  const config=origin=>createConfig({rootDir:root,readConfigFile:false,issuer:origin+'/ccm',resource:origin+'/ccm/mcp',approvalSecret:'test-only-secret-long-enough',port:0,allowEphemeral:true,upstreamSessionFile:path.join(root,new URL(origin).hostname+'.json')});
  const ts=createCcmOAuthServer({config:config('https://ts.example')});
  const cf=createCcmOAuthServer({config:config('https://cf.example'),oauthStore:ts.store,trustCloudflare:true});
  try {
    await listenCcmOAuthServer(ts);await listenCcmOAuthServer(cf);
    const url=r=>'http://127.0.0.1:'+r.server.address().port;
    const metadataPath='/.well-known/oauth-protected-resource/ccm/mcp';
    assert.equal((await (await httpRequestLocal(url(ts)+metadataPath)).json()).resource,'https://ts.example/ccm/mcp');
    assert.equal((await (await httpRequestLocal(url(cf)+metadataPath)).json()).resource,'https://cf.example/ccm/mcp');
    assert.equal((await httpRequestLocal(url(cf)+'/health')).status,404);
    const client=ts.store.registerClient(metadata());
    const args={clientId:client.clientId,resource:ts.config.resource,scope:'mcp',tokenTtlSeconds:3600};
    const token=ts.store.mintTokenPair(args);
    assert.equal(cf.store.validateAccessToken(token.accessToken,cf.config.resource),null);
    assert.ok(ts.store.validateAccessToken(token.accessToken,ts.config.resource));
    const fields={client_id:client.clientId,redirect_uri:metadata().redirect_uris[0],response_type:'code',code_challenge:createPkceChallenge('A'.repeat(64)),code_challenge_method:'S256',resource:cf.config.resource,scope:'mcp',approval_secret:'wrong'};
    const consent=ip=>httpRequestLocal(url(cf)+'/ccm/oauth/consent',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded','cf-connecting-ip':ip},body:new URLSearchParams(fields).toString()});
    for(let i=0;i<5;i++)assert.equal((await consent('192.0.2.1')).status,403);
    assert.equal((await consent('192.0.2.1')).status,429);
    assert.equal((await consent('192.0.2.2')).status,403);
  }finally{await closeCcmOAuthServer(ts);await closeCcmOAuthServer(cf);await fs.rm(root,{recursive:true,force:true});}
});

test('owner endpoint rotates only secret and supports explicit family revocation',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'ccm-oauth-owner-'));
  const secretFile=path.join(root,'secret.txt');
  const old='old-secret-long-enough-for-test';
  await fs.writeFile(secretFile,old);
  const config=createConfig({rootDir:root,readConfigFile:false,issuer:'https://ts.example/ccm',resource:'https://ts.example/ccm/mcp',approvalSecretFile:secretFile,port:0,allowEphemeral:true});
  const runtime=createCcmOAuthServer({config});
  const owner=createOAuthOwnerServer(runtime);
  try{
    await new Promise(resolve=>owner.listen(0,'127.0.0.1',resolve));
    const request=(action,secret=old,id)=>httpRequestLocal('http://127.0.0.1:'+owner.address().port+'/oauth-owner',{method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify({action,id})});
    const client=runtime.store.registerClient(metadata());
    const args={clientId:client.clientId,resource:config.resource,scope:'mcp',tokenTtlSeconds:3600};
    const token=runtime.store.mintTokenPair(args);
    assert.equal((await request('list','wrong')).status,403);
    assert.equal((await request('rotate')).status,200);
    const fresh=(await fs.readFile(secretFile,'utf8')).trim();
    assert.match(fresh,/^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(fresh,old);
    assert.ok(runtime.store.validateAccessToken(token.accessToken,config.resource));
    assert.equal((await request('list')).status,403);
    const result=await (await request('list',fresh)).json();
    assert.equal(result.authorizations.length,1);
    assert.equal((await request('revoke',fresh,result.authorizations[0].id)).status,200);
    assert.equal(runtime.store.validateAccessToken(token.accessToken,config.resource),null);
  } finally {await new Promise(resolve=>owner.close(resolve));await closeCcmOAuthServer(runtime);await fs.rm(root,{recursive:true,force:true});}
});

test('offline state relocation preserves Controller and both OAuth origin states and refuses collisions',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'ccm-state-relocate-'));
  try{
    const source=path.join(root,'old'), install=path.join(root,'install');
    const state=path.join(install,'.state');
    for(const dir of [path.join(source,'oauth'),path.join(source,'rules'),path.join(source,'threads','demo'),path.join(state,'controller'),path.join(state,'oauth')]) await fs.mkdir(dir,{recursive:true});
    const entries=[['oauth/ccm-oauth-state.json','oauth/ccm-oauth-state.json'],['oauth/ccm-approval-secret.txt','oauth/ccm-approval-secret.txt'],['oauth/ccm-upstream-session.json','oauth/ccm-upstream-session.json'],['oauth/ccm-upstream-session.json.cf','oauth/ccm-upstream-session.json.cf'],['rules/default.rules','controller/rules/default.rules'],['threads/demo/events.jsonl','controller/threads/demo/events.jsonl'],['global-rules.txt','controller/global-rules.txt'],['approval-receipts.json','controller/approval-receipts.json'],['trusted-package-scripts.json','controller/trusted-package-scripts.json'],['transfer-tasks.json','controller/transfer-tasks.json']];
    for(const [old] of entries) await fs.writeFile(path.join(source,old),old);
    await fs.writeFile(path.join(state,'controller','global-rules.txt'),'collision');
    assert.throws(()=>relocateState(source,install),/already exists/);
    assert.equal(await fs.readFile(path.join(source,'rules/default.rules'),'utf8'),'rules/default.rules');
    await fs.unlink(path.join(state,'controller','global-rules.txt'));
    relocateState(source,install);
    for(const [old,dest] of entries){
      assert.equal(await fs.readFile(path.join(state,dest),'utf8'),old);
      await assert.rejects(fs.stat(path.join(source,old)),{code:'ENOENT'});
    }
    relocateState(source,install);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});
