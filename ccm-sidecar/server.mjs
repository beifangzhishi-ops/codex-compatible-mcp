import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CCM_ICON_PATH, CCM_ICON_ROUTE, readCcmIcon } from '../src/server-icon.mjs';
import { loadConfig, createConfig } from './config.mjs';
import {
  OAuthError,
  OAuthStore,
  OAUTH_SCOPE,
  constantTimeEqual,
  createPkceChallenge,
  createOpaqueValue,
} from './oauth.mjs';

const MAX_BODY_BYTES = 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 120000;
const MAX_UPSTREAM_RESPONSE_BYTES = 8 * 1024 * 1024;
const DOWNLOAD_ROUTE = /^\/ccm\/(download|preview)\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;
const MCP_SESSION_HEADER = 'mcp-session-id';
const REQUEST_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'authorization',
]);
const RESPONSE_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const AUTHORIZATION_PATH = '/ccm/authorize';
const TOKEN_PATH = '/ccm/token';
const REGISTER_PATH = '/ccm/register';
const REVOKE_PATH = '/ccm/revoke';
const CONSENT_PATH = '/ccm/oauth/consent';
const MCP_PATH = '/ccm/mcp';
const REGISTRATION_WINDOW_MS = 10 * 60 * 1000;
const REGISTRATION_MAX_ATTEMPTS = 20;
const AUTHORIZATION_DISCOVERY_PATHS = new Set([
  '/.well-known/oauth-authorization-server/ccm',
  '/ccm/.well-known/oauth-authorization-server',
]);
const RESOURCE_DISCOVERY_PATHS = new Set([
  '/.well-known/oauth-protected-resource/ccm/mcp',
  '/ccm/mcp/.well-known/oauth-protected-resource',
]);

function logMessage(logger, method, message) {
  if (logger && typeof logger[method] === 'function') {
    logger[method](message);
  }
}

function setNoStore(response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Pragma', 'no-cache');
}

function setCors(response) {
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Session-Id');
}

function sendJson(response, status, payload, options = {}) {
  const body = JSON.stringify(payload);
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  if (options.noStore) {
    setNoStore(response);
  }
  if (options.cors) {
    setCors(response);
  }
  response.end(body);
}

function sendHtml(response, status, body) {
  response.statusCode = status;
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  setNoStore(response);
  response.end(body);
}

function readBody(request, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const fail = (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
    request.on('data', (chunk) => {
      if (settled) {
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        request.resume();
        fail(new OAuthError('invalid_request', 'Request body is too large.', 413));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });
    request.on('aborted', () => {
      fail(new OAuthError('invalid_request', 'Request was aborted.'));
    });
    request.on('error', () => {
      fail(new OAuthError('invalid_request', 'Request body could not be read.'));
    });
  });
}

function getContentType(request) {
  return String(request.headers['content-type'] || '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
}

function sourceIP(request, runtime) {
  const ip = request.headers['cf-connecting-ip'];
  return runtime.trustCloudflare && typeof ip === 'string' && isIP(ip)
    ? ip : String(request.socket?.remoteAddress || 'unknown');
}

function recentFailures(map, key, now, windowMs) {
  for (const [k, values] of map) {
    const recent = values.filter(t => now - t < windowMs);
    if (recent.length) map.set(k, recent); else map.delete(k);
  }
  return map.get(key) || [];
}
function securityEvent(runtime, event, fields = {}) {
  appendHttpTrace(runtime, 'SECURITY ' + JSON.stringify({event, ...fields}));
}
function recordConsentFailure(request, runtime) {
  const now = Date.now(), key = sourceIP(request, runtime);
  const map = runtime.consentFailures;
  const recent = recentFailures(map, key, now, 15 * 60_000);
  if (map.size < 4096 || map.has(key)) map.set(key, [...recent, now]);
  runtime.globalConsentFailures = runtime.globalConsentFailures.filter(t => now - t < 600_000);
  if (runtime.globalConsentFailures.length < 20) {
    runtime.globalConsentFailures.push(now);
    if (runtime.globalConsentFailures.length === 20) securityEvent(runtime, 'consent_failure_threshold');
  }
  securityEvent(runtime, 'consent_failed', {ip:key});
}
function consumeRegistrationBudget(request, runtime) {
  const now = Date.now();
  const key = sourceIP(request, runtime);
  const recent = recentFailures(runtime.registrationAttempts, key, now, REGISTRATION_WINDOW_MS);
  if (recent.length >= REGISTRATION_MAX_ATTEMPTS) {
    throw new OAuthError('temporarily_unavailable', 'Too many client registration attempts.', 429);
  }
  recent.push(now);
  if (runtime.registrationAttempts.size < 4096 || runtime.registrationAttempts.has(key)) runtime.registrationAttempts.set(key, recent);
}

async function readJson(request) {
  const body = await readBody(request);
  try {
    return JSON.parse(body);
  } catch {
    throw new OAuthError('invalid_request', 'Request body must be valid JSON.');
  }
}

async function readForm(request) {
  const body = await readBody(request);
  return new URLSearchParams(body);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderConsentPage(request) {
  const fields = [
    ['client_id', request.clientId], ['redirect_uri', request.redirectUri],
    ['response_type', 'code'], ['code_challenge', request.codeChallenge],
    ['code_challenge_method', request.codeChallengeMethod], ['resource', request.resource],
    ['scope', request.scope],
  ];
  if (request.state) fields.push(['state', request.state]);
  const hiddenFields = fields.map(([name, value]) => '<input type="hidden" name="' + escapeHtml(name) + '" value="' + escapeHtml(value) + '">').join('');
  const clientLabel = request.clientName ? '<p>Requested by: ' + escapeHtml(request.clientName) + '</p>' : '';
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CCM authorization</title></head><body>' +
    '<main><h1>CCM authorization</h1>' + clientLabel +
    '<p>Enter the local approval secret to allow this client to access CCM tools.</p>' +
    '<form method="post" action="' + CONSENT_PATH + '">' + hiddenFields +
    '<label>Approval secret <input name="approval_secret" type="password" autocomplete="off" required></label>' +
    '<button type="submit">Approve and continue</button></form></main></body></html>';
}

function appendHttpTrace(runtime, message) {
  try {
    fs.appendFileSync(path.join(runtime.config.logDir, 'ccm-http.log'), '[' + new Date().toISOString() + '] ' + message + '\n', 'utf8');
  } catch {}
}

function recentSecurityEvents(runtime) {
  let fd;
  try {
    fd=fs.openSync(path.join(runtime.config.logDir,'ccm-http.log'),'r');
    const size=fs.fstatSync(fd).size, length=Math.min(size,1024*1024), buffer=Buffer.alloc(length);
    fs.readSync(fd,buffer,0,length,size-length);
    return buffer.toString('utf8').split('\n').filter(line=>/^\[.*?\] SECURITY /.test(line)).slice(-30).reverse().map(line=>{
      const end=line.indexOf('] SECURITY ');
      try{return {time:line.slice(1,end),...JSON.parse(line.slice(end+11))};}catch{return null;}
    }).filter(Boolean);
  } catch {return [];} finally {if(fd!==undefined)fs.closeSync(fd);}
}

function traceField(value) {
  if (value === undefined || value === null || value === '') return '-';
  let text;
  try { text = typeof value === 'string' ? value : JSON.stringify(value); }
  catch { text = String(value); }
  return String(text).replace(/\s+/gu, ' ').slice(0, 160);
}

function traceIdentityField(value) {
  return JSON.stringify(typeof value === 'string' ? value.slice(0, 512) : null);
}

function beginMcpTrace(response, runtime, payload, request, accessRecord) {
  const traceId = randomUUID();
  const startedAt = Date.now();
  const method = traceField(payload?.method || 'invalid-json');
  const rpcId = traceField(payload?.id);
  const tool = traceField(payload?.method === 'tools/call' ? payload?.params?.name : null);
  const device = traceField(payload?.params?.arguments?.deviceId);
  const protocol = traceField(request.headers['mcp-protocol-version']);
  const oauthClient = runtime.store.getClient(accessRecord.clientId);
  const sessionClientInfo = payload?.method === 'initialize' || payload?.method === 'server/discover'
    ? payload.params?.clientInfo
    : runtime.upstreamSession.observedClientInfo(request.headers[MCP_SESSION_HEADER], accessRecord.clientId);
  appendHttpTrace(runtime, `MCP BEGIN trace=${traceId} method=${method} rpcId=${rpcId} tool=${tool} device=${device} session=${request.headers[MCP_SESSION_HEADER] ? 'yes' : 'no'} protocol=${protocol} userAgent=${traceIdentityField(request.headers['user-agent'])} oauthClientName=${traceIdentityField(oauthClient?.clientName)} mcpClientName=${traceIdentityField(sessionClientInfo?.name)} mcpClientVersion=${traceIdentityField(sessionClientInfo?.version)}`);
  let completed = false;
  const finish = (event) => {
    if (completed) return;
    completed = true;
    appendHttpTrace(runtime, `MCP END trace=${traceId} method=${method} rpcId=${rpcId} status=${response.statusCode} elapsedMs=${Date.now() - startedAt} event=${event}`);
  };
  response.once('finish', () => finish('finish'));
  response.once('close', () => { if (!response.writableEnded) finish('close'); });
  return traceId;
}

function parseBearerToken(request) {
  const authorization = request.headers.authorization;
  if (typeof authorization !== 'string') {
    return null;
  }
  const match = authorization.match(/^Bearer ([A-Za-z0-9._~-]+)$/u);
  return match ? match[1] : null;
}

function sendUnauthorized(response, config) {
  response.setHeader(
    'WWW-Authenticate',
    'Bearer resource_metadata="' + config.protectedResourceMetadataUrl + '"',
  );
  sendJson(response, 401, { error: 'invalid_token' }, { noStore: true });
}

function buildAuthorizationServerMetadata(config) {
  return {
    issuer: config.issuer,
    authorization_endpoint: config.issuer + AUTHORIZATION_PATH.slice('/ccm'.length),
    token_endpoint: config.issuer + TOKEN_PATH.slice('/ccm'.length),
    registration_endpoint: config.issuer + REGISTER_PATH.slice('/ccm'.length),
    revocation_endpoint: config.issuer + REVOKE_PATH.slice('/ccm'.length),
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: [OAUTH_SCOPE],
    resource_indicators_supported: true,
  };
}

function buildProtectedResourceMetadata(config) {
  return {
    resource: config.resource,
    authorization_servers: [config.issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: [OAUTH_SCOPE],
  };
}

function validateScope(scopeValue) {
  const scope = scopeValue || OAUTH_SCOPE;
  const scopes = scope.split(/\s+/u).filter(Boolean);
  if (scopes.length !== 1 || scopes[0] !== OAUTH_SCOPE) {
    throw new OAuthError('invalid_scope', 'Only the mcp scope is supported.');
  }
  return OAUTH_SCOPE;
}

function validateAuthorizationRequest(parameters, runtime) {
  const clientId = parameters.get('client_id');
  const client = runtime.store.getClient(clientId);
  if (!client) {
    throw new OAuthError('invalid_client', 'OAuth client is not registered.');
  }
  const redirectUri = parameters.get('redirect_uri');
  if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
    throw new OAuthError('invalid_request', 'redirect_uri is not registered.');
  }
  if (parameters.get('response_type') !== 'code') {
    throw new OAuthError('unsupported_response_type', 'Only response_type=code is supported.');
  }
  const codeChallenge = parameters.get('code_challenge');
  const codeChallengeMethod = parameters.get('code_challenge_method');
  if (
    !codeChallenge ||
    !/^[A-Za-z0-9_-]{43,128}$/u.test(codeChallenge) ||
    codeChallengeMethod !== 'S256'
  ) {
    throw new OAuthError('invalid_request', 'PKCE S256 is required.');
  }
  const resource = parameters.get('resource') || runtime.config.resource;
  if (resource !== runtime.config.resource) {
    throw new OAuthError('invalid_target', 'The requested resource is not supported.');
  }
  const state = parameters.get('state') || '';
  if (state.length > 2048) {
    throw new OAuthError('invalid_request', 'state is too long.');
  }
  return {
    clientId,
    clientName: client.clientName,
    redirectUri,
    codeChallenge,
    codeChallengeMethod,
    resource,
    scope: validateScope(parameters.get('scope')),
    state,
  };
}

function sendOAuthError(response, error) {
  const oauthError =
    error instanceof OAuthError
      ? error
      : new OAuthError('server_error', 'OAuth request could not be completed.', 500);
  sendJson(
    response,
    oauthError.status,
    { error: oauthError.code, error_description: oauthError.description },
    { noStore: true, cors: true },
  );
}

function sendAuthorizationRedirectError(response, redirectUri, state, error) {
  const oauthError =
    error instanceof OAuthError
      ? error
      : new OAuthError('server_error', 'OAuth request could not be completed.', 500);
  const location = new URL(redirectUri);
  location.searchParams.set('error', oauthError.code);
  if (state) {
    location.searchParams.set('state', state);
  }
  response.statusCode = 302;
  response.setHeader('Location', location.toString());
  setNoStore(response);
  response.end();
}

async function handleAuthorization(request, response, runtime, url) {
  const parameters = url.searchParams;
  const client = runtime.store.getClient(parameters.get('client_id'));
  const redirectUri = parameters.get('redirect_uri');
  const safeRedirect =
    client && redirectUri && client.redirectUris.includes(redirectUri) ? redirectUri : null;
  try {
    const authorizationRequest = validateAuthorizationRequest(parameters, runtime);
    const consentUrl = new URL(runtime.config.issuer + '/oauth/consent');
    const consentFields = [
      'client_id',
      'redirect_uri',
      'response_type',
      'code_challenge',
      'code_challenge_method',
      'resource',
      'scope',
      'state',
    ];
    for (const field of consentFields) {
      const value = parameters.get(field);
      if (value !== null) {
        consentUrl.searchParams.set(field, value);
      }
    }
    response.statusCode = 302;
    response.setHeader('Location', consentUrl.toString());
    setNoStore(response);
    response.end();
    return authorizationRequest;
  } catch (error) {
    if (safeRedirect) {
      sendAuthorizationRedirectError(response, safeRedirect, parameters.get('state') || '', error);
    } else {
      sendOAuthError(response, error);
    }
    return null;
  }
}

async function handleConsent(request, response, runtime, url) {
  let parameters = url.searchParams;
  let approvalSecret = '';
  if (request.method === 'POST') {
    const form = await readForm(request);
    parameters = form;
    approvalSecret = form.get('approval_secret') || '';
  }
  let authorizationRequest;
  try {
    authorizationRequest = validateAuthorizationRequest(parameters, runtime);
  } catch (error) {
    sendOAuthError(response, error);
    return;
  }
  if (request.method === 'GET') {
    sendHtml(response, 200, renderConsentPage(authorizationRequest));
    return;
  }
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'GET, POST');
    sendJson(response, 405, { error: 'method_not_allowed' }, { noStore: true });
    return;
  }
  const ip = sourceIP(request, runtime);
  if (recentFailures(runtime.consentFailures, ip, Date.now(), 15 * 60_000).length >= 5) {
    response.setHeader('Retry-After', '900');
    sendHtml(response, 429, '<p>Too many failed authorization attempts. Retry later.</p>');
    return;
  }
  if (!constantTimeEqual(approvalSecret, loadApprovalSecret(runtime.config))) {
    recordConsentFailure(request, runtime);
    sendHtml(response, 403, '<!doctype html><meta charset="utf-8"><p>Approval secret is incorrect.</p>');
    return;
  }
  runtime.consentFailures.delete(ip);
  securityEvent(runtime, 'consent_granted', {ip, clientId:authorizationRequest.clientId, resource:runtime.config.resource});
  const code = runtime.store.createAuthorizationCode(authorizationRequest);
  const location = new URL(authorizationRequest.redirectUri);
  location.searchParams.set('code', code);
  if (authorizationRequest.state) {
    location.searchParams.set('state', authorizationRequest.state);
  }
  response.statusCode = 302;
  response.setHeader('Location', location.toString());
  setNoStore(response);
  response.end();
}

async function handleRegistration(request, response, runtime) {
  if (getContentType(request) !== 'application/json') {
    sendOAuthError(response, new OAuthError('invalid_request', 'JSON registration is required.'));
    return;
  }
  try {
    consumeRegistrationBudget(request, runtime);
    const metadata = await readJson(request);
    const client = runtime.store.registerClient(metadata);
    sendJson(
      response,
      201,
      {
        client_id: client.clientId,
        client_id_issued_at: Math.floor(client.createdAt / 1000),
        redirect_uris: client.redirectUris,
        grant_types: client.grantTypes,
        response_types: client.responseTypes,
        token_endpoint_auth_method: client.tokenEndpointAuthMethod,
        client_name: client.clientName || undefined,
      },
      { noStore: true, cors: true },
    );
  } catch (error) {
    sendOAuthError(response, error);
  }
}

async function handleToken(request, response, runtime) {
  if (getContentType(request) !== 'application/x-www-form-urlencoded') {
    sendOAuthError(
      response,
      new OAuthError('invalid_request', 'Form encoded token requests are required.'),
    );
    return;
  }
  try {
    const form = await readForm(request);
    const grantType = form.get('grant_type');
    const clientId = form.get('client_id');
    if (!runtime.store.getClient(clientId)) {
      throw new OAuthError('invalid_client', 'OAuth client is not registered.');
    }
    const resource = form.get('resource') || runtime.config.resource;
    if (resource !== runtime.config.resource) {
      throw new OAuthError('invalid_target', 'The requested resource is not supported.');
    }
    let result;
    if (grantType === 'authorization_code') {
      const codeVerifier = form.get('code_verifier') || '';
      if (!/^[A-Za-z0-9._~-]{43,128}$/u.test(codeVerifier)) {
        throw new OAuthError('invalid_grant', 'Authorization code or verifier is invalid.');
      }
      result = runtime.store.exchangeAuthorizationCode({
        code: form.get('code'),
        clientId,
        redirectUri: form.get('redirect_uri'),
        codeVerifier,
        resource,
        tokenTtlSeconds: runtime.config.tokenTtlSeconds,
      });
    } else if (grantType === 'refresh_token') {
      const scope = form.has('scope') ? validateScope(form.get('scope')) : null;
      result = runtime.store.exchangeRefreshToken({
        refreshToken: form.get('refresh_token'),
        clientId,
        resource,
        scope,
        tokenTtlSeconds: runtime.config.tokenTtlSeconds,
      });
    } else {
      throw new OAuthError(
        'unsupported_grant_type',
        'Only authorization_code and refresh_token are supported.',
      );
    }
    sendJson(
      response,
      200,
      {
        access_token: result.accessToken,
        token_type: 'Bearer',
        expires_in: result.expiresIn,
        refresh_token: result.refreshToken,
        scope: result.scope,
        resource: result.resource,
      },
      { noStore: true, cors: true },
    );
  } catch (error) {
    if (error.refreshReplay) securityEvent(runtime, 'refresh_replay', {outcome:error.refreshReplay, ip:sourceIP(request,runtime)});
    sendOAuthError(response, error);
  }
}

async function handleRevocation(request, response, runtime) {
  try {
    const body =
      getContentType(request) === 'application/json'
        ? await readJson(request)
        : Object.fromEntries((await readForm(request)).entries());
    runtime.store.revokeToken(body.token);
    response.statusCode = 200;
    setNoStore(response);
    response.end();
  } catch (error) {
    sendOAuthError(response, error);
  }
}

function getUpstreamRequestPath(runtime, url) {
  const upstreamUrl = new URL(runtime.upstreamUrl);
  const basePath = upstreamUrl.pathname.replace(/\/+$/u, '');
  return basePath + '/mcp' + url.search;
}

function buildUpstreamHeaders(sourceHeaders, body, sessionId = null) {
  const headers = {};
  for (const [name, value] of Object.entries(sourceHeaders)) {
    if (
      REQUEST_HOP_HEADERS.has(name) ||
      name === MCP_SESSION_HEADER ||
      name === 'content-length'
    ) {
      continue;
    }
    headers[name] = value;
  }
  if (body !== null && body !== undefined) {
    headers['content-length'] = Buffer.byteLength(body);
  }
  if (sessionId) {
    headers[MCP_SESSION_HEADER] = sessionId;
  }
  return headers;
}

function requestUpstreamBuffer(runtime, method, url, headers, body = null) {
  const upstreamUrl = new URL(runtime.upstreamUrl);
  return new Promise((resolve, reject) => {
    let settled = false;
    const upstreamRequest = http.request(
      {
        hostname: upstreamUrl.hostname,
        port: Number(upstreamUrl.port || 80),
        method,
        path: getUpstreamRequestPath(runtime, url),
        headers,
        timeout: UPSTREAM_TIMEOUT_MS,
      },
      (upstreamResponse) => {
        const chunks = [];
        let totalBytes = 0;
        upstreamResponse.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_UPSTREAM_RESPONSE_BYTES) {
            upstreamResponse.destroy(new Error('upstream response is too large'));
            return;
          }
          chunks.push(chunk);
        });
        upstreamResponse.on('end', () => {
          if (settled) {
            return;
          }
          settled = true;
          resolve({
            statusCode: upstreamResponse.statusCode || 502,
            headers: upstreamResponse.headers,
            body: Buffer.concat(chunks),
          });
        });
        upstreamResponse.on('error', (error) => {
          if (!settled) {
            settled = true;
            reject(error);
          }
        });
      },
    );
    upstreamRequest.on('timeout', () => {
      upstreamRequest.destroy(new Error('upstream timeout'));
    });
    upstreamRequest.on('error', (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    if (body === null || body === undefined) {
      upstreamRequest.end();
    } else {
      upstreamRequest.end(body);
    }
  });
}

function sendUpstreamResponse(
  response,
  upstreamResponse,
  { stripSessionId = false } = {},
) {
  response.statusCode = upstreamResponse.statusCode || 502;
  for (const [name, value] of Object.entries(upstreamResponse.headers || {})) {
    if (stripSessionId && name === MCP_SESSION_HEADER) {
      continue;
    }
    if (!RESPONSE_HOP_HEADERS.has(name) && value !== undefined) {
      response.setHeader(name, value);
    }
  }
  response.end(upstreamResponse.body);
}

function proxyPublishedFile(request, response, url, runtime) {
  if (request.method !== 'GET') {
    response.setHeader('Allow', 'GET');
    sendJson(response, 405, { error: 'method_not_allowed' }, { noStore: true });
    return;
  }
  if (!DOWNLOAD_ROUTE.test(url.pathname)) {
    sendJson(response, 404, { error: 'not_found' }, { noStore: true });
    return;
  }
  const upstream = http.request({
    hostname: '127.0.0.1',
    port: runtime.downloadUpstreamPort,
    path: url.pathname,
    method: 'GET',
    timeout: UPSTREAM_TIMEOUT_MS,
    headers: {
      Accept: 'application/octet-stream',
      ...(typeof request.headers.range === 'string' ? { Range: request.headers.range } : {}),
    },
  }, (source) => {
    const status = source.statusCode || 502;
    if (status === 404) {
      source.resume();
      sendJson(response, 404, { error: 'not_found' }, { noStore: true });
      return;
    }
    if (status === 416) {
      source.resume();
      response.statusCode = 416;
      if (source.headers['content-range']) response.setHeader('Content-Range', source.headers['content-range']);
      setNoStore(response);
      response.end();
      return;
    }
    const length = Number(source.headers['content-length']);
    if (![200, 206].includes(status) || !Number.isSafeInteger(length) || length < 0 ||
        (status === 206 && !/^bytes \d+-\d+\/\d+$/.test(String(source.headers['content-range'] || '')))) {
      source.destroy();
      if (!response.headersSent) sendJson(response, 502, { error: 'invalid_upstream' }, { noStore: true });
      return;
    }
    response.statusCode = status;
    for (const name of ['content-type', 'content-length', 'content-disposition', 'content-range', 'accept-ranges', 'content-security-policy', 'cache-control', 'x-content-type-options', 'referrer-policy']) {
      if (source.headers[name] !== undefined) response.setHeader(name, source.headers[name]);
    }
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    let total = 0;
    source.on('data', (chunk) => {
      total += chunk.length;
      if (total > length) {
        source.destroy();
        response.destroy();
      }
    });
    source.on('error', () => response.destroy());
    source.on('end', () => { if (total !== length) response.destroy(); });
    source.pipe(response);
  });
  upstream.on('timeout', () => upstream.destroy(new Error('upstream timeout')));
  upstream.on('error', () => {
    if (!response.headersSent) sendJson(response, 502, { error: 'upstream_unavailable' }, { noStore: true });
    else response.destroy();
  });
  response.on('close', () => upstream.destroy());
  upstream.end();
}

function parseUpstreamMessage(body) {
  const text = body.toString('utf8');
  const dataLine = text
    .split(/\r?\n/u)
    .find((line) => line.startsWith('data:'));
  const jsonText = dataLine ? dataLine.slice('data:'.length).trim() : text.trim();
  if (!jsonText) {
    return null;
  }
  try {
    return JSON.parse(jsonText);
  } catch {
    return null;
  }
}

function sendCachedInitialize(response, requestPayload, session) {
  const message = {
    ...session.initializeMessage,
    id: requestPayload.id,
  };
  response.statusCode = 200;
  response.setHeader('Content-Type', 'text/event-stream');
  response.setHeader('Cache-Control', 'no-cache');
  response.setHeader('Mcp-Session-Id', session.sessionId);
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.end('event: message\ndata: ' + JSON.stringify(message) + '\n\n');
}

const UPSTREAM_SESSION_STATE_VERSION = 2;

function persistedInitializeHeaders(sourceHeaders = {}) {
  const headers = {};
  for (const name of ['accept', 'content-type', 'mcp-protocol-version']) {
    const value = sourceHeaders[name];
    if (value !== undefined) headers[name] = value;
  }
  return headers;
}

function loadUpstreamSession(file, upstreamUrl) {
  if (!file || !fs.existsSync(file)) {
    return null;
  }
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      !state ||
      ![1, UPSTREAM_SESSION_STATE_VERSION].includes(state.version) ||
      state.upstreamUrl !== upstreamUrl ||
      typeof state.sessionId !== 'string' ||
      !state.sessionId ||
      !state.initializeMessage ||
      typeof state.initializeMessage !== 'object' ||
      !state.initializeMessage.result
    ) {
      return null;
    }
    return {
      sessionId: state.sessionId,
      initializeMessage: state.initializeMessage,
      initializeRequest:
        state.version >= 2 && state.initializeRequest?.payload
          ? {
              headers: persistedInitializeHeaders(
                state.initializeRequest.headers || {},
              ),
              payload: state.initializeRequest.payload,
            }
          : null,
    };
  } catch {
    return null;
  }
}

function saveUpstreamSession(
  file,
  upstreamUrl,
  sessionId,
  initializeMessage,
  initializeRequest,
) {
  if (!file) {
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporaryFile = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(
    temporaryFile,
    JSON.stringify({
      version: UPSTREAM_SESSION_STATE_VERSION,
      upstreamUrl,
      sessionId,
      initializeMessage,
      initializeRequest: initializeRequest
        ? {
            headers: persistedInitializeHeaders(initializeRequest.headers),
            payload: initializeRequest.payload,
          }
        : null,
    }),
    { encoding: 'utf8', mode: 0o600 },
  );
  fs.renameSync(temporaryFile, file);
}

function removeUpstreamSession(file) {
  if (!file) {
    return;
  }
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      throw error;
    }
  }
}

function isInvalidUpstreamSession(response) {
  if (response.statusCode === 404) {
    return true;
  }
  if (response.statusCode !== 400) {
    return false;
  }
  const text = response.body.toString('utf8').toLowerCase();
  return (
    text.includes('session') &&
    (text.includes('invalid') || text.includes('not found') || text.includes('no transport'))
  );
}

class UpstreamHttpError extends Error {
  constructor(message, response) {
    super(message);
    this.name = 'UpstreamHttpError';
    this.response = response;
  }
}

class UpstreamSessionManager {
  constructor(runtime) {
    this.runtime = runtime;
    const persisted = loadUpstreamSession(
      runtime.config.upstreamSessionFile,
      runtime.upstreamUrl,
    );
    this.initializeRequest = persisted?.initializeRequest || null;
    // A downstream MCP transport session must never be shared by another
    // downstream caller. The sidecar therefore persists only the initialize
    // template needed to create isolated upstream sessions; it deliberately
    // does not restore the previously active upstream session as a global
    // request namespace.
    this.sessionRecords = new Map();
  }

  async initializeFromRequest(requestHeaders, payload, observedClientId) {
    const initializeRequest = {
      headers: persistedInitializeHeaders(requestHeaders),
      payload,
    };
    this.initializeRequest = initializeRequest;
    const session = await this.createSession(initializeRequest, requestHeaders['user-agent']);
    this.sessionRecords.set(session.sessionId, {
      upstreamSessionId: session.sessionId,
      initializeRequest,
      observedClientId,
    });
    saveUpstreamSession(
      this.runtime.config.upstreamSessionFile,
      this.runtime.upstreamUrl,
      session.sessionId,
      session.initializeMessage,
      initializeRequest,
    );
    return session;
  }

  async createSession(initializeRequest = this.initializeRequest, userAgent) {
    if (!initializeRequest?.payload) {
      throw new Error('MCP initialize is required before other requests.');
    }
    const body = JSON.stringify(initializeRequest.payload);
    const response = await requestUpstreamBuffer(
      this.runtime,
      'POST',
      new URL(MCP_PATH, 'http://127.0.0.1'),
      buildUpstreamHeaders({ ...initializeRequest.headers, ...(typeof userAgent === 'string' ? { 'user-agent': userAgent } : {}) }, body),
      body,
    );
    if (response.statusCode !== 200) {
      throw new UpstreamHttpError('Upstream initialize failed.', response);
    }
    const message = parseUpstreamMessage(response.body);
    const sessionId = response.headers[MCP_SESSION_HEADER];
    if (!message || !message.result || typeof sessionId !== 'string' || !sessionId) {
      throw new Error('Upstream initialize response was incomplete.');
    }
    return { sessionId, initializeMessage: message };
  }

  resolveSessionId(downstreamSessionId) {
    return this.sessionRecords.get(downstreamSessionId)?.upstreamSessionId ||
      downstreamSessionId;
  }

  observedClientInfo(downstreamSessionId, clientId) {
    const record = this.sessionRecords.get(downstreamSessionId);
    // Never attribute a request using the global/persisted recovery template.
    return record && clientId && record.observedClientId === clientId
      ? record.initializeRequest?.payload?.params?.clientInfo : undefined;
  }

  async request(requestHeaders, url, body, downstreamSessionId = null) {
    const transient = !downstreamSessionId;
    const existingRecord = downstreamSessionId
      ? this.sessionRecords.get(downstreamSessionId)
      : null;
    const initializeRequest = existingRecord?.initializeRequest ||
      this.initializeRequest;
    const session = transient
      ? await this.createSession(initializeRequest, requestHeaders['user-agent'])
      : { sessionId: this.resolveSessionId(downstreamSessionId) };
    let response = await requestUpstreamBuffer(
      this.runtime,
      'POST',
      url,
      buildUpstreamHeaders(requestHeaders, body, session.sessionId),
      body,
    );
    if (!transient && isInvalidUpstreamSession(response)) {
      const refreshedSession = await this.createSession(initializeRequest, requestHeaders['user-agent']);
      this.sessionRecords.set(downstreamSessionId, {
        upstreamSessionId: refreshedSession.sessionId,
        initializeRequest,
        observedClientId: existingRecord?.observedClientId,
      });
      response = await requestUpstreamBuffer(
        this.runtime,
        'POST',
        url,
        buildUpstreamHeaders(requestHeaders, body, refreshedSession.sessionId),
        body,
      );
    }
    return {
      response,
      transient_session_id: transient ? session.sessionId : null,
    };
  }

  async closeTransient(sessionId) {
    if (!sessionId || !this.initializeRequest) return;
    try {
      await requestUpstreamBuffer(
        this.runtime,
        'DELETE',
        new URL(MCP_PATH, 'http://127.0.0.1'),
        buildUpstreamHeaders(
          this.initializeRequest.headers,
          null,
          sessionId,
        ),
        null,
      );
    } catch {}
  }

  async closeDownstreamSession(downstreamSessionId) {
    if (!downstreamSessionId) return;
    const record = this.sessionRecords.get(downstreamSessionId);
    const upstreamSessionId = record?.upstreamSessionId || downstreamSessionId;
    const initializeRequest = record?.initializeRequest || this.initializeRequest;
    this.sessionRecords.delete(downstreamSessionId);
    if (!initializeRequest) return;
    try {
      await requestUpstreamBuffer(
        this.runtime,
        'DELETE',
        new URL(MCP_PATH, 'http://127.0.0.1'),
        buildUpstreamHeaders(
          initializeRequest.headers,
          null,
          upstreamSessionId,
        ),
        null,
      );
    } catch {}
  }

  async close() {
    this.sessionRecords.clear();
  }

  invalidate(downstreamSessionId) {
    if (downstreamSessionId) {
      this.sessionRecords.delete(downstreamSessionId);
    }
  }
}

function proxyMcpStream(request, response, runtime, url, sessionId) {
  const upstreamUrl = new URL(runtime.upstreamUrl);
  const headers = buildUpstreamHeaders(request.headers, null, sessionId);
  const upstreamRequest = http.request(
    {
      hostname: upstreamUrl.hostname,
      port: Number(upstreamUrl.port || 80),
      method: request.method,
      path: getUpstreamRequestPath(runtime, url),
      headers,
      timeout: UPSTREAM_TIMEOUT_MS,
    },
    (upstreamResponse) => {
      if (upstreamResponse.statusCode === 404) {
        runtime.upstreamSession.invalidate(sessionId);
      }
      response.statusCode = upstreamResponse.statusCode || 502;
      for (const [name, value] of Object.entries(upstreamResponse.headers)) {
        if (!RESPONSE_HOP_HEADERS.has(name) && value !== undefined) {
          response.setHeader(name, value);
        }
      }
      upstreamResponse.on('error', () => {
        if (!response.writableEnded) {
          response.destroy();
        }
      });
      upstreamResponse.pipe(response);
    },
  );
  upstreamRequest.on('timeout', () => {
    upstreamRequest.destroy(new Error('upstream timeout'));
  });
  upstreamRequest.on('error', (error) => {
    if (!response.headersSent) {
      appendHttpTrace(runtime, 'UPSTREAM ERROR message=' + String(error?.message || error || 'unknown'));
      sendJson(response, 502, { error: 'upstream_unavailable' }, { noStore: true });
    } else if (!response.writableEnded) {
      response.destroy();
    }
  });
  request.on('aborted', () => {
    upstreamRequest.destroy();
  });
  response.on('close', () => {
    if (!response.writableFinished) {
      upstreamRequest.destroy();
    }
  });
  upstreamRequest.end();
}

async function handleProtectedMcp(request, response, runtime, url) {
  const accessToken = parseBearerToken(request);
  const accessRecord = accessToken ? runtime.store.validateAccessToken(accessToken, runtime.config.resource) : null;
  if (!accessRecord) {
    if (accessToken) {
      const key=sourceIP(request,runtime), now=Date.now();
      const failures=recentFailures(runtime.invalidTokenAttempts,key,now,60_000);
      if(failures.length>=60){response.setHeader('Retry-After','60');sendJson(response,429,{error:'too_many_requests'},{noStore:true});return;}
      if(runtime.invalidTokenAttempts.size<4096 || runtime.invalidTokenAttempts.has(key)) runtime.invalidTokenAttempts.set(key,[...failures,now]);
      if(failures.length===19) securityEvent(runtime,'invalid_token_threshold',{ip:key});
    }
    sendUnauthorized(response, runtime.config);
    return;
  }
  if (!['GET', 'POST', 'DELETE'].includes(request.method)) {
    response.setHeader('Allow', 'GET, POST, DELETE');
    sendJson(response, 405, { error: 'method_not_allowed' }, { noStore: true });
    return;
  }
  let mcpTraceId = null;
  try {
    if (request.method === 'DELETE') {
      const downstreamSessionId = request.headers[MCP_SESSION_HEADER];
      if (downstreamSessionId) {
        await runtime.upstreamSession.closeDownstreamSession(
          downstreamSessionId,
        );
      }
      response.statusCode = 204;
      setNoStore(response);
      response.end();
      return;
    }
    if (request.method === 'GET') {
      if (String(request.headers['mcp-protocol-version'] || '') === '2026-07-28') {
        const direct = await requestUpstreamBuffer(
          runtime,
          'GET',
          url,
          buildUpstreamHeaders(
            request.headers,
            null,
            request.headers[MCP_SESSION_HEADER] || null,
          ),
          null,
        );
        sendUpstreamResponse(response, direct);
        return;
      }
      // The session-multiplexed protocol path maps POST requests onto one
      // upstream MCP session. Proxying multiple downstream GET/SSE streams onto that same
      // session makes the upstream SDK reject concurrent clients with 409
      // ("Only one SSE stream is allowed per session"). Streamable HTTP
      // explicitly permits 405 when a server does not offer a GET SSE stream,
      // and the SDK client treats that as a supported transport mode.
      response.statusCode = 405;
      response.setHeader('Allow', 'POST, DELETE');
      setNoStore(response);
      response.end();
      return;
    }
    const body = await readBody(request);
    let payload = null;
    try {
      payload = JSON.parse(body);
    } catch {}
    mcpTraceId = beginMcpTrace(response, runtime, payload, request, accessRecord);
    const modernRequest = String(request.headers['mcp-protocol-version'] || '') === '2026-07-28' || payload?.method === 'server/discover';
    if (modernRequest) {
      const direct = await requestUpstreamBuffer(
        runtime,
        'POST',
        url,
        buildUpstreamHeaders(
          request.headers,
          body,
          request.headers[MCP_SESSION_HEADER] || null,
        ),
        body,
      );
      sendUpstreamResponse(response, direct);
      return;
    }
    if (payload && payload.method === 'initialize') {
      const initialized = await runtime.upstreamSession.initializeFromRequest(
        request.headers,
        payload,
        accessRecord.clientId,
      );
      sendCachedInitialize(response, payload, initialized);
      return;
    }
    const downstreamSessionId = request.headers[MCP_SESSION_HEADER] || null;
    const upstream = await runtime.upstreamSession.request(
      request.headers,
      url,
      body,
      downstreamSessionId,
    );
    try {
      sendUpstreamResponse(
        response,
        upstream.response,
        { stripSessionId: Boolean(upstream.transient_session_id) },
      );
    } finally {
      if (upstream.transient_session_id) {
        await runtime.upstreamSession.closeTransient(
          upstream.transient_session_id,
        );
      }
    }
  } catch (error) {
    if (error instanceof UpstreamHttpError) {
      sendUpstreamResponse(response, error.response);
      return;
    }
    if (error instanceof OAuthError) {
      sendOAuthError(response, error);
      return;
    }
    if (error instanceof Error && error.message.includes('MCP initialize is required')) {
      sendJson(response, 409, { error: 'mcp_initialize_required' }, { noStore: true });
      return;
    }
    appendHttpTrace(runtime, 'UPSTREAM ERROR trace=' + (mcpTraceId || '-') + ' message=' + String(error?.message || error || 'unknown'));
    sendJson(response, 502, { error: 'upstream_unavailable' }, { noStore: true });
  }
}

async function handleRequest(request, response, runtime) {
  const url = new URL(request.url || '/', 'http://127.0.0.1');
  if (runtime.trustCloudflare && !(AUTHORIZATION_DISCOVERY_PATHS.has(url.pathname) || RESOURCE_DISCOVERY_PATHS.has(url.pathname) || [AUTHORIZATION_PATH,CONSENT_PATH,REGISTER_PATH,TOKEN_PATH,REVOKE_PATH,MCP_PATH,CCM_ICON_ROUTE].includes(url.pathname))) {
    sendJson(response,404,{error:'not_found'}); return;
  }
  if (url.pathname === CCM_ICON_ROUTE) {
    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        Allow: 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      });
      response.end();
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD, OPTIONS' });
      response.end();
      return;
    }
    const icon = readCcmIcon(runtime.iconPath);
    if (!icon) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': icon.length,
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Access-Control-Allow-Origin': '*',
    });
    response.end(request.method === 'HEAD' ? undefined : icon);
    return;
  }
  if (url.pathname === '/ccm/download' || url.pathname.startsWith('/ccm/download/') ||
      url.pathname === '/ccm/preview' || url.pathname.startsWith('/ccm/preview/')) {
    sendJson(response, 404, { error: 'not_found' }, { noStore: true });
    return;
  }
  if (request.method === 'OPTIONS') {
    setCors(response);
    response.statusCode = 204;
    response.end();
    return;
  }
  if (url.pathname === '/health' && request.method === 'GET') {
    const address = runtime.server.address();
    const actualPort = address && typeof address === 'object' ? address.port : runtime.config.port;
    sendJson(response, 200, {
      status: 'ok',
      service: 'ccm-sidecar',
      host: runtime.config.host,
      port: actualPort,
      issuer: runtime.config.issuer,
      resource: runtime.config.resource,
      upstream: runtime.config.upstreamUrl,
    });
    return;
  }
  if (AUTHORIZATION_DISCOVERY_PATHS.has(url.pathname) && request.method === 'GET') {
    sendJson(response, 200, buildAuthorizationServerMetadata(runtime.config), {
      noStore: true,
      cors: true,
    });
    return;
  }
  if (RESOURCE_DISCOVERY_PATHS.has(url.pathname) && request.method === 'GET') {
    sendJson(response, 200, buildProtectedResourceMetadata(runtime.config), {
      noStore: true,
      cors: true,
    });
    return;
  }
  if (url.pathname === AUTHORIZATION_PATH && request.method === 'GET') {
    await handleAuthorization(request, response, runtime, url);
    return;
  }
  if (url.pathname === CONSENT_PATH) {
    await handleConsent(request, response, runtime, url);
    return;
  }
  if (url.pathname === REGISTER_PATH && request.method === 'POST') {
    await handleRegistration(request, response, runtime);
    return;
  }
  if (url.pathname === TOKEN_PATH && request.method === 'POST') {
    await handleToken(request, response, runtime);
    return;
  }
  if (url.pathname === REVOKE_PATH && request.method === 'POST') {
    await handleRevocation(request, response, runtime);
    return;
  }
  if (url.pathname === MCP_PATH) {
    await handleProtectedMcp(request, response, runtime, url);
    return;
  }
  sendJson(response, 404, { error: 'not_found' });
}

function loadApprovalSecret(config) {
  const directSecret = config.approvalSecret;
  const secret = directSecret ?? fs.readFileSync(config.approvalSecretFile, 'utf8').trim();
  if (typeof secret !== 'string' || secret.length < 16) {
    throw new Error('CCM approval secret is missing or too short.');
  }
  return secret;
}

export function createCcmOAuthServer(options = {}) {
  const config = options.config ?? loadConfig(options.rootDir ?? process.cwd());
  const store = options.oauthStore ?? new OAuthStore(config.stateFile);
  const logger = options.logger ?? console;
  const upstreamUrl = options.upstreamUrl ?? config.upstreamUrl;
  loadApprovalSecret(config);
  fs.mkdirSync(path.dirname(config.stateFile), { recursive: true });
  fs.mkdirSync(config.logDir, { recursive: true });
  const runtime = {
    config,
    iconPath: options.iconPath ?? CCM_ICON_PATH,
    store,
    logger,
    upstreamUrl,
    downloadUpstreamPort: options.downloadUpstreamPort ?? 18209,
    trustCloudflare: options.trustCloudflare === true,
    consentFailures: new Map(),
    invalidTokenAttempts: new Map(),
    globalConsentFailures: [],
    upstreamSession: null,
    registrationAttempts: new Map(),
    server: null,
  };
  runtime.upstreamSession = new UpstreamSessionManager(runtime);
  const server = http.createServer((request, response) => {
    const requestPath = new URL(request.url || '/', 'http://127.0.0.1').pathname;
    const safePath = /^\/ccm\/(?:download|preview)(?:\/|$)/.test(requestPath)
      ? '/ccm/file/[redacted]' : requestPath;
    response.on('finish', () => appendHttpTrace(runtime, 'HTTP ' + request.method + ' ' + safePath + ' status=' + response.statusCode));
    handleRequest(request, response, runtime).catch((error) => {
      appendHttpTrace(runtime, 'ERROR ' + request.method + ' ' + safePath +
        (safePath.includes('[redacted]') ? ' message=download failed' : ' message=' + String(error?.message || error || 'unknown')));
      if (!response.headersSent) {
        sendJson(response, 500, { error: 'internal_server_error' }, { noStore: true });
      } else if (!response.writableEnded) {
        response.destroy();
      }
      logMessage(logger, 'error', 'CCM self-host sidecar request failed.');
    });
  });
  server.on('clientError', (_error, socket) => {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });
  runtime.server = server;
  return runtime;
}

export function listenCcmOAuthServer(runtime, port = runtime.config.port, host = runtime.config.host) {
  return new Promise((resolve, reject) => {
    const handleError = (error) => {
      runtime.server.off('listening', handleListening);
      reject(error);
    };
    const handleListening = () => {
      runtime.server.off('error', handleError);
      resolve(runtime);
    };
    runtime.server.once('error', handleError);
    runtime.server.once('listening', handleListening);
    runtime.server.listen(port, host);
  });
}

export async function closeCcmOAuthServer(runtime) {
  await runtime.upstreamSession.close();
  if (!runtime.server.listening) {
    return;
  }
  await new Promise((resolve, reject) => {
    runtime.server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

// Separate listener: only the private Tailnet Serve endpoint routes here.
// Never expose MCP, OAuth, owner management or the icon on this listener.
export function createPrivatePublicationServer(runtime) {
  return http.createServer((request, response) => {
    let url;
    try { url = new URL(request.url || '/', 'http://127.0.0.1'); }
    catch { sendJson(response, 400, { error: 'invalid_url' }, { noStore: true }); return; }
    response.on('finish', () => appendHttpTrace(runtime, 'HTTP private-publication ' + request.method + ' /ccm/file/[redacted] status=' + response.statusCode));
    if (!DOWNLOAD_ROUTE.test(url.pathname)) {
      sendJson(response, 404, { error: 'not_found' }, { noStore: true });
      return;
    }
    proxyPublishedFile(request, response, url, runtime);
  });
}

export function createOAuthOwnerServer(runtime) {
  const config = runtime.config;
  return http.createServer(async (req,res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/oauth-owner' ||
        !constantTimeEqual(req.headers.authorization || '', 'Bearer '+loadApprovalSecret(config))) {
        sendJson(res,403,{error:'forbidden'},{noStore:true}); return;
      }
      const body = await readJson(req);
      if (!constantTimeEqual(req.headers.authorization || '', 'Bearer '+loadApprovalSecret(config))) {sendJson(res,403,{error:'forbidden'},{noStore:true});return;}
      if (body.action === 'list') { sendJson(res,200,{authorizations:runtime.store.listAuthorizations(),events:recentSecurityEvents(runtime)},{noStore:true}); return; }
      if (body.action === 'rotate') {
        const secret = createOpaqueValue();
        const temporary = config.approvalSecretFile+'.'+process.pid+'.tmp';
        fs.writeFileSync(temporary,secret+'\n',{mode:0o600});
        fs.renameSync(temporary,config.approvalSecretFile);
      } else if (body.action === 'revoke') runtime.store.revokeFamily(body.id);
      else if (body.action === 'revoke_all') runtime.store.revokeAll();
      else {sendJson(res,400,{error:'invalid_action'},{noStore:true});return;}
      securityEvent(runtime,'owner_'+body.action);
      sendJson(res,200,{ok:true},{noStore:true});
    } catch { sendJson(res,500,{error:'owner_action_failed'},{noStore:true}); }
  });
}

async function main() {
  const config = loadConfig(process.cwd());
  const runtime = createCcmOAuthServer({ config });
  await listenCcmOAuthServer(runtime);
  const runtimes = [runtime];
  if (config.alternateOrigin) {
    const alternate = createConfig({rootDir:config.rootDir, issuer:config.alternateOrigin+'/ccm',
      resource:config.alternateOrigin+'/ccm/mcp', port:18210,
      upstreamSessionFile:config.upstreamSessionFile+'.cf'});
    const cf = createCcmOAuthServer({config:alternate, oauthStore:runtime.store, trustCloudflare:true});
    try { await listenCcmOAuthServer(cf); runtimes.push(cf); }
    catch { securityEvent(runtime,'alternate_listener_failed'); await closeCcmOAuthServer(cf); }
  }
  const owner = createOAuthOwnerServer(runtime);
  await new Promise((resolve,reject)=>{owner.once('error',reject);owner.listen(18211,'127.0.0.1',resolve);});
  const publications = createPrivatePublicationServer(runtime);
  await new Promise((resolve,reject)=>{publications.once('error',reject);publications.listen(18212,'127.0.0.1',resolve);});
  logMessage(
    console,
    'log',
    'CCM self-host sidecar listening on ' + config.host + ':' + config.port + '.',
  );
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await Promise.all(runtimes.map(closeCcmOAuthServer));
    await Promise.all([owner, publications].map(server => new Promise(resolve => server.close(resolve))));
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const currentFile = path.resolve(fileURLToPath(import.meta.url));
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (currentFile === invokedFile) {
  main().catch(() => {
    process.stderr.write('CCM self-host sidecar failed to start. Check the CCM log.\n');
    process.exitCode = 1;
  });
}
