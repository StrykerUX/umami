/**
 * Site provisioning over MCP end-to-end: create sites (5 per call, idempotent by domain), tracking
 * code, event plans, goals/funnels, uptime monitors, install verification from real /api/send hits
 * and the audit log. The server must run with MCP_ENABLED=1 and AURORA_MCP_WRITE=1.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import prisma from '@/lib/prisma';

const BASE = (process.env.AURORA_E2E_URL || 'http://localhost:3100').replace(/\/$/, '');
const RUN = `prov${Date.now().toString(36)}`;

async function api(method: string, path: string, body?: any, token?: string) {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: res.status, data };
}

async function rpc(key: string, method: string, params: Record<string, unknown> = {}) {
  const legacy = method === 'initialize';
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${key}`,
      'mcp-method': method,
      ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
      'mcp-protocol-version': legacy ? '2025-11-25' : '2026-07-28',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: legacy
        ? params
        : {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'aurora-e2e', version: '1.0.0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
    }),
  });
  const text = await res.text();
  expect(res.status, text).toBe(200);
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = text
      .split('\n')
      .filter(line => line.startsWith('data:'))
      .map(line => JSON.parse(line.slice(5)))
      .find(message => message.id === 1);
  }
  expect(body?.error, JSON.stringify(body?.error)).toBeUndefined();
  return body.result;
}

const call = (key: string, name: string, args: Record<string, unknown> = {}) =>
  rpc(key, 'tools/call', { name, arguments: args });

async function linkFromEmail(to: string, pathPrefix: string) {
  const rows = (await prisma.client.$queryRawUnsafe(
    `select html from aurora_email_log where $1 = any("to") order by created_at desc limit 1`,
    to,
  )) as any[];
  expect(rows.length, `no email for ${to}`).toBe(1);
  const match = rows[0].html.match(new RegExp(`https?://[^"\\s]*${pathPrefix}([^"\\s<]+)`));
  expect(match, `no ${pathPrefix} link in email`).toBeTruthy();
  return decodeURIComponent(match[1]);
}

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

async function send(websiteId: string, hostname: string, extra: Record<string, unknown> = {}) {
  const res = await fetch(`${BASE}/api/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': UA },
    body: JSON.stringify({
      type: 'event',
      payload: {
        website: websiteId,
        hostname,
        screen: '1920x1080',
        language: 'es-MX',
        title: 'Inicio',
        url: '/',
        referrer: '',
        ...extra,
      },
    }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

let admin: string;
let adminKey: string;
let viewerKey: string;
let clientId: string;
let workspaceId: string;
const sites: { websiteId: string; domain: string }[] = [];

beforeAll(async () => {
  const login = await api('POST', '/auth/login', {
    username: 'admin',
    password: process.env.AURORA_E2E_ADMIN_PASSWORD || 'umami',
  });
  expect(login.status).toBe(200);
  admin = login.data.token;
  adminKey = (await api('POST', '/me/api-keys', { name: `prov-admin-${RUN}` }, admin)).data.key;

  workspaceId = (
    await api('POST', '/aurora/workspaces', { name: `WS ${RUN}`, kind: 'external' }, admin)
  ).data.id;
  clientId = (await api('POST', '/aurora/clients', { name: `Cliente ${RUN}`, workspaceId }, admin))
    .data.id;

  const email = `pviewer-${RUN}@example.com`;
  await api('POST', '/aurora/invites', { kind: 'email', email, role: 'viewer' }, admin);
  const accept = await api('POST', '/aurora/invites/accept', {
    token: await linkFromEmail(email, '/invite/'),
    username: `pviewer_${RUN}`,
    password: `Viewer-${RUN}-pass`,
    displayName: 'Viewer',
  });
  expect(accept.status, JSON.stringify(accept.data)).toBe(200);
  viewerKey = (await api('POST', '/me/api-keys', { name: `prov-viewer-${RUN}` }, accept.data.token))
    .data.key;
});

afterAll(async () => {
  await prisma.client.$disconnect();
});

describe('site provisioning over MCP', () => {
  test('lists the provisioning tools', async () => {
    const { tools } = await rpc(adminKey, 'tools/list');
    const names = tools.map((t: any) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'aurora_create_sites',
        'aurora_get_tracking_code',
        'aurora_tracking_plan',
        'aurora_save_goal',
        'aurora_save_funnel',
        'aurora_upsert_monitor',
        'aurora_verify_install',
      ]),
    );
  });

  test('rejects more than 5 sites, bad domains and non-admin callers', async () => {
    const six = Array.from({ length: 6 }, (_, i) => ({
      name: `X${i}`,
      domain: `x${i}-${RUN}.test.com`,
    }));
    const tooMany = await call(adminKey, 'aurora_create_sites', { sites: six });
    expect(tooMany.isError).toBe(true);

    for (const domain of ['127.0.0.1', 'localhost', 'intranet.local', 'example.com:8443']) {
      const bad = await call(adminKey, 'aurora_create_sites', { sites: [{ name: 'Bad', domain }] });
      expect(bad.isError, domain).toBe(true);
      expect(bad.structuredContent.error.code).toBe('invalid_input');
    }

    const dup = await call(adminKey, 'aurora_create_sites', {
      sites: [
        { name: 'A', domain: `dup-${RUN}.com` },
        { name: 'B', domain: `https://www.dup-${RUN}.com/` },
      ],
    });
    expect(dup.structuredContent.error.code).toBe('invalid_input');

    const viewer = await call(viewerKey, 'aurora_create_sites', {
      sites: [{ name: 'V', domain: `viewer-${RUN}.com` }],
    });
    expect(viewer.structuredContent.error.code).toBe('access_denied');
  });

  test('creates 5 sites with client, tags and monitor; returns tracking code; is idempotent', async () => {
    const input = Array.from({ length: 5 }, (_, i) => ({
      name: `Sitio ${i} ${RUN}`,
      domain: i === 0 ? `https://www.s0-${RUN}.com/landing?x=1` : `s${i}-${RUN}.com`,
      clientId,
      tags: ['mcp-alta'],
      monitor: i === 0,
    }));
    const created = await call(adminKey, 'aurora_create_sites', { sites: input });
    expect(created.isError, JSON.stringify(created)).not.toBe(true);
    const out = created.structuredContent.sites;
    expect(out).toHaveLength(5);
    expect(out.every((s: any) => s.created)).toBe(true);
    expect(out[0].domain).toBe(`www.s0-${RUN}.com`);
    expect(out[0].trackingCode).toContain(`data-website-id="${out[0].websiteId}"`);
    expect(out[0].trackingCode).toContain('/script.js');
    sites.push(...out.map((s: any) => ({ websiteId: s.websiteId, domain: s.domain })));

    const rows = await prisma.client.website.findMany({
      where: { id: { in: sites.map(s => s.websiteId) } },
    });
    expect(rows).toHaveLength(5);
    const meta = await prisma.client.auroraWebsiteMeta.findUnique({
      where: { websiteId: out[1].websiteId },
    });
    expect(meta).toMatchObject({ clientId, workspaceId, tags: ['mcp-alta'] });
    const monitor = await prisma.client.auroraMonitor.findUnique({
      where: { websiteId: out[0].websiteId },
    });
    expect(monitor?.url).toBe(`https://www.s0-${RUN}.com/`);

    // Same domain again (without www): returns the existing site, nothing new.
    const again = await call(adminKey, 'aurora_create_sites', {
      sites: [{ name: 'Otra vez', domain: `s0-${RUN}.com` }],
    });
    expect(again.structuredContent.sites[0]).toMatchObject({
      created: false,
      websiteId: out[0].websiteId,
      name: `Sitio 0 ${RUN}`,
    });

    // Visible to the viewer through the existing list tool.
    const list = await call(viewerKey, 'aurora_list_sites', { clientId });
    expect(list.structuredContent.sites).toHaveLength(5);
  });

  test('audit log records who created each site and through which channel', async () => {
    const rows = await prisma.client.auroraAuditLog.findMany({
      where: { action: 'website.create', targetId: { in: sites.map(s => s.websiteId) } },
    });
    expect(rows).toHaveLength(5);
    expect(rows.every(r => r.via === 'api_key' && r.userId)).toBe(true);
  });

  test('tracking code variants and options (viewer can read)', async () => {
    const { websiteId, domain } = sites[1];
    const code = await call(viewerKey, 'aurora_get_tracking_code', {
      websiteId,
      domains: [domain],
      excludeSearch: true,
      tag: 'v1',
    });
    expect(code.isError, JSON.stringify(code)).not.toBe(true);
    const { snippets } = code.structuredContent;
    expect(snippets.html).toContain(`data-domains="${domain}"`);
    expect(snippets.html).toContain('data-exclude-search="true"');
    expect(snippets.nextjs).toContain('next/script');
    expect(snippets.gtm).toContain('setAttribute');
    expect(snippets.wordpress).toContain('wp_head');

    const bad = await call(viewerKey, 'aurora_get_tracking_code', {
      websiteId,
      domains: ['10.0.0.1'],
    });
    expect(bad.isError).toBe(true);

    const missing = await call(viewerKey, 'aurora_get_tracking_code', {
      websiteId: '00000000-0000-4000-8000-000000000000',
    });
    expect(missing.structuredContent.error.code).toBe('not_found');
  });

  test('tracking plan, goals and funnels (upsert by name)', async () => {
    const { websiteId } = sites[1];
    const plan = await call(viewerKey, 'aurora_tracking_plan', {
      events: [
        { name: 'Signup', trigger: 'click', properties: { plan: 'pro' } },
        { name: 'purchase', trigger: 'revenue' },
      ],
    });
    expect(plan.structuredContent.events[0].html).toContain('data-umami-event="signup"');

    const deniedGoal = await call(viewerKey, 'aurora_save_goal', {
      websiteId,
      name: 'Registro',
      type: 'event',
      value: 'signup',
    });
    expect(deniedGoal.structuredContent.error.code).toBe('access_denied');

    const goal = await call(adminKey, 'aurora_save_goal', {
      websiteId,
      name: 'Registro',
      type: 'event',
      value: 'signup',
    });
    expect(goal.structuredContent.created).toBe(true);
    const goal2 = await call(adminKey, 'aurora_save_goal', {
      websiteId,
      name: 'Registro',
      type: 'path',
      value: '/gracias',
    });
    expect(goal2.structuredContent).toMatchObject({
      created: false,
      goalId: goal.structuredContent.goalId,
    });

    const funnel = await call(adminKey, 'aurora_save_funnel', {
      websiteId,
      name: 'Compra',
      windowMinutes: 30,
      steps: [
        { type: 'path', value: '/precios' },
        { type: 'event', value: 'signup' },
        { type: 'event', value: 'purchase' },
      ],
    });
    expect(funnel.structuredContent.created).toBe(true);

    const reports = await prisma.client.report.findMany({ where: { websiteId } });
    expect(reports.map(r => [r.type, r.name]).sort()).toEqual([
      ['funnel', 'Compra'],
      ['goal', 'Registro'],
    ]);
    expect(reports.find(r => r.type === 'goal')?.parameters).toEqual({
      type: 'path',
      value: '/gracias',
    });

    // Umami's own tools see them.
    const funnels = await call(viewerKey, 'list_funnels', { websiteId });
    expect(JSON.stringify(funnels.structuredContent)).toContain('Compra');
  });

  test('uptime monitor: only https on the site domain', async () => {
    const { websiteId, domain } = sites[2];
    const evil = await call(adminKey, 'aurora_upsert_monitor', {
      websiteId,
      url: 'https://evil.example/',
    });
    expect(evil.structuredContent.error.code).toBe('invalid_input');
    const ok = await call(adminKey, 'aurora_upsert_monitor', { websiteId, keyword: 'Hola' });
    expect(ok.isError, JSON.stringify(ok)).not.toBe(true);
    expect(ok.structuredContent).toMatchObject({ url: `https://${domain}/`, keyword: 'Hola' });
  });

  test('verify install: never → receiving, with events and hostnames', async () => {
    const { websiteId, domain } = sites[3];
    const before = await call(viewerKey, 'aurora_verify_install', { websiteId });
    expect(before.structuredContent).toMatchObject({ status: 'never', pageviews: 0 });

    await send(websiteId, domain);
    await send(websiteId, domain, { name: 'signup', data: { plan: 'pro' } });
    await send(websiteId, 'staging.other.io');

    const after = await call(viewerKey, 'aurora_verify_install', {
      websiteId,
      expectedEvents: ['signup', 'purchase'],
    });
    expect(after.isError, JSON.stringify(after)).not.toBe(true);
    const r = after.structuredContent;
    expect(r.status).toBe('receiving');
    expect(r.pageviews).toBe(2);
    expect(r.events).toEqual([{ name: 'signup', count: 1 }]);
    expect(r.expectedEvents).toEqual([
      { name: 'signup', seen: true },
      { name: 'purchase', seen: false },
    ]);
    expect(r.hostnames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ hostname: domain, matchesDomain: true }),
        expect.objectContaining({ hostname: 'staging.other.io', matchesDomain: false }),
      ]),
    );
    expect(r.lastEventAt).toBeTruthy();
  });
});
