import { allTools, McpToolError } from '@umami/mcp';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const calls: { method: string; url: URL; auth: string | null; body: any; params: any }[] = [];
const responses = new Map<string, () => Response>();

function handlerFor(key: string) {
  return async (request: Request, { params }: { params: Promise<any> }) => {
    const text = await request.text();
    calls.push({
      method: request.method,
      url: new URL(request.url),
      auth: request.headers.get('authorization'),
      body: text ? JSON.parse(text) : null,
      params: await params,
    });
    const make = responses.get(`${request.method} ${key}`);
    return make ? make() : Response.json({ error: { message: 'no stub' } }, { status: 500 });
  };
}

function mockRoute(key: string) {
  return {
    GET: handlerFor(key),
    POST: handlerFor(key),
    PUT: handlerFor(key),
    PATCH: handlerFor(key),
  };
}

vi.mock('@/app/api/aurora/workspaces/route', () => mockRoute('workspaces'));
vi.mock('@/app/api/aurora/client-types/route', () => mockRoute('client-types'));
vi.mock('@/app/api/aurora/clients/route', () => mockRoute('clients'));
vi.mock('@/app/api/aurora/clients/[id]/route', () => mockRoute('client'));
vi.mock('@/app/api/aurora/websites/route', () => mockRoute('websites'));
vi.mock('@/app/api/aurora/websites/[websiteId]/meta/route', () => mockRoute('meta'));
vi.mock('@/app/api/aurora/overview/route', () => mockRoute('overview'));
vi.mock('@/app/api/aurora/reports/route', () => mockRoute('reports'));
vi.mock('@/app/api/aurora/reports/[id]/runs/route', () => mockRoute('runs'));
vi.mock('@/app/api/aurora/reports/[id]/run/route', () => mockRoute('run'));
vi.mock('@/app/api/aurora/reports/runs/[runId]/route', () => mockRoute('run-detail'));
vi.mock('@/app/api/aurora/uptime/route', () => mockRoute('uptime'));
vi.mock('@/app/api/aurora/health/details/route', () => mockRoute('health'));
vi.mock('@/app/api/aurora/websites/[websiteId]/tracking/route', () => mockRoute('tracking'));
vi.mock('@/app/api/aurora/websites/[websiteId]/install/route', () => mockRoute('install'));
vi.mock('@/app/api/aurora/websites/[websiteId]/goals/route', () => mockRoute('goals'));
vi.mock('@/app/api/aurora/websites/[websiteId]/funnels/route', () => mockRoute('funnels'));
vi.mock('@/app/api/aurora/uptime/[websiteId]/route', () => mockRoute('monitor'));

const { auroraCall, matchAuroraRoute } = await import('../mcp/dispatch');
const { getAuroraMcpTools, auroraTools, auroraWriteTools } = await import('../mcp');
const read = await import('../mcp/tools/read');
const write = await import('../mcp/tools/write');
const provision = await import('../mcp/tools/provision');

const ID = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const ctx = {
  client: { headers: { authorization: 'Bearer api_test' } } as any,
  logger: { info() {}, error() {} },
};

function stub(key: string, data: any, status = 200) {
  responses.set(key, () => Response.json(data, { status }));
}

beforeEach(() => {
  calls.length = 0;
  responses.clear();
});

describe('dispatch', () => {
  test('matches routes with params and rejects unknown ones', () => {
    expect(matchAuroraRoute('GET', `/api/aurora/clients/${ID}`)?.params).toEqual({ id: ID });
    expect(matchAuroraRoute('PUT', `/api/aurora/websites/${ID}/meta`)?.params).toEqual({
      websiteId: ID,
    });
    expect(matchAuroraRoute('DELETE', `/api/aurora/clients/${ID}`)).toBeNull();
    expect(matchAuroraRoute('GET', '/api/aurora/members')).toBeNull();
    expect(matchAuroraRoute('POST', '/api/aurora/cron')).toBeNull();
  });

  test('forwards the caller credentials, query and JSON body', async () => {
    stub('GET overview', { data: [] });
    await auroraCall(ctx, 'GET', '/api/aurora/overview', {
      query: { days: 7, clientId: undefined, workspaceId: '' },
    });
    expect(calls[0].auth).toBe('Bearer api_test');
    expect(calls[0].url.searchParams.get('days')).toBe('7');
    expect(calls[0].url.searchParams.has('clientId')).toBe(false);
    expect(calls[0].url.searchParams.has('workspaceId')).toBe(false);

    stub('PUT meta', { websiteId: ID });
    await auroraCall(ctx, 'PUT', `/api/aurora/websites/${ID}/meta`, { body: { tags: ['a'] } });
    expect(calls[1].body).toEqual({ tags: ['a'] });
    expect(calls[1].params).toEqual({ websiteId: ID });
  });

  test.each([
    [400, 'invalid_input', 'Cliente inválido.'],
    [401, 'auth_expired', undefined],
    [403, 'access_denied', 'Insufficient Aurora role.'],
    [404, 'not_found', 'Cliente no encontrado.'],
    [500, 'api_error', undefined],
  ])('maps HTTP %i to %s', async (status, code, message) => {
    stub('GET client', { error: { message: message ?? 'boom secret stack' } }, status);
    const error = await auroraCall(ctx, 'GET', `/api/aurora/clients/${ID}`).catch(e => e);
    expect(error).toBeInstanceOf(McpToolError);
    expect(error.code).toBe(code);
    if (message) expect(error.message).toBe(message);
    if (status >= 500) expect(error.message).not.toContain('secret');
  });

  test('missing credentials and unknown routes fail safely', async () => {
    await expect(
      auroraCall({ client: { headers: {} } as any }, 'GET', '/api/aurora/overview'),
    ).rejects.toMatchObject({ code: 'auth_expired' });
    await expect(auroraCall(ctx, 'GET', '/api/aurora/members')).rejects.toMatchObject({
      code: 'api_error',
    });
  });
});

describe('tool registry', () => {
  test('write tools are only exposed with AURORA_MCP_WRITE=1', () => {
    const off = getAuroraMcpTools({} as any).map(t => t.name);
    const on = getAuroraMcpTools({ AURORA_MCP_WRITE: '1' } as any).map(t => t.name);
    expect(off).not.toContain('aurora_run_report');
    expect(on).toEqual(expect.arrayContaining(['aurora_run_report', 'aurora_upsert_client']));
    expect(on.length).toBe(auroraTools.length + auroraWriteTools.length);
    expect(getAuroraMcpTools({ AURORA_MCP_WRITE: 'true' } as any).length).toBe(off.length);
  });

  test('getMcpTools keeps every Umami tool and appends Aurora tools', async () => {
    const { getMcpTools } = await import('../mcp');
    const names = (getMcpTools({} as any) ?? []).map(t => t.name);
    expect(names).toEqual(expect.arrayContaining(allTools.map(t => t.name)));
    expect(names).toContain('aurora_overview');
    expect(names.length).toBe(allTools.length + auroraTools.length);
  });

  test('reads the bearer header built by UmamiClient', async () => {
    const { UmamiClient } = await import('@umami/api-client');
    const { getAuthorization } = await import('../mcp/dispatch');
    const client = new UmamiClient({ baseUrl: 'http://x/api', token: 'api_abc' });
    expect(getAuthorization({ client: client as any })).toBe('Bearer api_abc');
  });

  test('names are unique, prefixed and do not collide with Umami tools', () => {
    const names = getAuroraMcpTools({ AURORA_MCP_WRITE: '1' } as any).map(t => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.every(n => n.startsWith('aurora_'))).toBe(true);
    const core = new Set(allTools.map(t => t.name));
    expect(names.some(n => core.has(n))).toBe(false);
  });

  test('write tools are not marked read-only', () => {
    for (const tool of auroraWriteTools) {
      expect(tool.annotations?.readOnlyHint).toBe(false);
    }
    for (const tool of auroraTools) {
      expect(tool.annotations?.readOnlyHint).not.toBe(false);
    }
  });
});

describe('read tools', () => {
  const site = (
    id: string,
    visitors: number,
    visits: number,
    bounce: number,
    prevVisitors = 0,
  ) => ({
    id,
    name: `S${id.slice(0, 1)}`,
    domain: 'x.test',
    workspaceId: null,
    clientId: null,
    current: { pageviews: visitors * 2, visitors, visits, bounceRate: bounce, avgDuration: 60 },
    previous: {
      pageviews: 0,
      visitors: prevVisitors,
      visits: prevVisitors,
      bounceRate: 0,
      avgDuration: 0,
    },
    delta: {},
    uptime: null,
  });

  test('aurora_overview aggregates with weighted bounce and sorts sites', async () => {
    stub('GET overview', {
      days: 30,
      startAt: new Date().toISOString(),
      endAt: new Date().toISOString(),
      data: [site(ID, 10, 10, 50, 5), site(ID2, 30, 30, 10, 5)],
    });
    const out: any = await read.overview.handler({ days: 30, limit: 1 }, ctx as any);
    expect(out.totals.current).toMatchObject({ visitors: 40, visits: 40, bounceRate: 20 });
    expect(out.totals.deltaPct.visitors).toBe(300);
    expect(out.sites.map((s: any) => s.websiteId)).toEqual([ID2]);
    expect(out.truncated).toBe(true);
  });

  test('aurora_list_clients hides contact emails', async () => {
    stub('GET clients', {
      data: [{ id: ID, name: 'Acme', active: true, contactEmails: ['a@b.c'], websiteCount: 2 }],
    });
    const out: any = await read.listClients.handler({}, ctx as any);
    expect(out.clients[0]).toMatchObject({ contactCount: 1, websiteCount: 2 });
    expect(JSON.stringify(out)).not.toContain('a@b.c');
  });

  test('aurora_get_report_run resolves the latest run from a reportId', async () => {
    stub('GET runs', { data: [{ id: ID2 }] });
    stub('GET run-detail', {
      id: ID2,
      scheduleId: ID,
      status: 'sent',
      sentTo: ['x@y.z'],
      shareUrl: 'https://a/r/t',
      snapshot: { totals: {} },
    });
    const out: any = await read.getReportRun.handler({ reportId: ID }, ctx as any);
    expect(out).toMatchObject({ id: ID2, recipientCount: 1, shareUrl: 'https://a/r/t' });
    expect(JSON.stringify(out)).not.toContain('x@y.z');

    stub('GET runs', { data: [] });
    await expect(read.getReportRun.handler({ reportId: ID }, ctx as any)).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(read.getReportRun.handler({}, ctx as any)).rejects.toMatchObject({
      code: 'invalid_input',
    });
  });

  test('uptime status and incidents', async () => {
    stub('GET uptime', {
      data: [
        {
          id: ID,
          name: 'A',
          monitor: {
            status: 'down',
            enabled: true,
            uptimePct: 99.5,
            checks: 10,
            alertEmails: ['ops@x.y'],
            incidents: [
              { id: 'i1', startedAt: '2026-11-01T00:00:00Z', resolvedAt: '2026-11-01T00:30:00Z' },
              { id: 'i2', startedAt: '2026-11-02T00:00:00Z', resolvedAt: null },
            ],
          },
        },
        { id: ID2, name: 'B', monitor: null },
      ],
    });
    const status: any = await read.uptimeStatus.handler({}, ctx as any);
    expect(status).toMatchObject({ down: 1, monitored: 1 });
    expect(status.sites[0].openIncident).toBe(true);
    expect(JSON.stringify(status)).not.toContain('ops@x.y');

    const inc: any = await read.listIncidents.handler({}, ctx as any);
    expect(inc.incidents.map((i: any) => i.id)).toEqual(['i2', 'i1']);
    expect(inc.incidents[1].durationMinutes).toBe(30);
    const open: any = await read.listIncidents.handler({ openOnly: true }, ctx as any);
    expect(open.incidents.map((i: any) => i.id)).toEqual(['i2']);
  });
});

describe('write tools', () => {
  test('aurora_run_report defaults to preview (send=false)', async () => {
    stub('POST run', { runId: ID2, status: 'preview', sentTo: [], url: 'https://a/r/t' });
    const out: any = await write.runReport.handler({ reportId: ID }, ctx as any);
    expect(calls[0].body).toEqual({ send: false });
    expect(out).toMatchObject({ sent: false, shareUrl: 'https://a/r/t' });
  });

  test('aurora_upsert_client creates without id and patches with id', async () => {
    stub('POST clients', { id: ID, name: 'New', contactEmails: [] });
    stub('PATCH client', { id: ID, name: 'Renamed', contactEmails: [] });
    const created: any = await write.upsertClient.handler({ name: 'New' }, ctx as any);
    const updated: any = await write.upsertClient.handler(
      { clientId: ID, name: 'Renamed' },
      ctx as any,
    );
    expect(calls.map(c => c.method)).toEqual(['POST', 'PATCH']);
    expect(calls[1].params).toEqual({ id: ID });
    expect(calls[1].body).toEqual({ name: 'Renamed' });
    expect(created.created).toBe(true);
    expect(updated.created).toBe(false);
  });

  test('a 403 from the API surfaces as access_denied', async () => {
    stub('PUT meta', { error: { message: 'Insufficient Aurora role.' } }, 403);
    await expect(
      write.classifyWebsite.handler({ websiteId: ID, tags: ['x'] }, ctx as any),
    ).rejects.toMatchObject({ code: 'access_denied' });
  });
});

describe('provisioning tools', () => {
  test('site creation and goal/funnel/monitor tools are write-gated; helpers are read-only', () => {
    const off = getAuroraMcpTools({} as any).map(t => t.name);
    const on = getAuroraMcpTools({ AURORA_MCP_WRITE: '1' } as any).map(t => t.name);
    for (const name of [
      'aurora_create_sites',
      'aurora_save_goal',
      'aurora_save_funnel',
      'aurora_upsert_monitor',
    ]) {
      expect(off).not.toContain(name);
      expect(on).toContain(name);
    }
    for (const name of [
      'aurora_get_tracking_code',
      'aurora_tracking_plan',
      'aurora_verify_install',
    ]) {
      expect(off).toContain(name);
    }
  });

  test('aurora_create_sites caps the batch at 5 and posts to the Aurora API', async () => {
    const sites = Array.from({ length: 6 }, (_, i) => ({ name: `S${i}`, domain: `s${i}.com` }));
    expect(provision.createSites.inputSchema.safeParse({ sites }).success).toBe(false);
    expect(provision.createSites.inputSchema.safeParse({ sites: sites.slice(0, 5) }).success).toBe(
      true,
    );

    stub('POST websites', {
      scriptUrl: 'https://a.test/script.js',
      data: [
        { created: true, websiteId: ID, name: 'S0', domain: 's0.com', trackingCode: '<script>' },
      ],
    });
    const result = await provision.createSites.handler({ sites: sites.slice(0, 1) }, ctx as any);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].body).toEqual({ sites: [{ name: 'S0', domain: 's0.com' }] });
    expect(result.sites[0].websiteId).toBe(ID);
  });

  test('aurora_get_tracking_code forwards options as query params', async () => {
    stub('GET tracking', { websiteId: ID, snippets: { html: 'x' } });
    await provision.getTrackingCode.handler(
      { websiteId: ID, domains: ['a.com', 'www.a.com'], excludeSearch: true },
      ctx as any,
    );
    expect(calls[0].params).toEqual({ websiteId: ID });
    expect(calls[0].url.searchParams.get('domains')).toBe('a.com,www.a.com');
    expect(calls[0].url.searchParams.get('excludeSearch')).toBe('true');
  });

  test('aurora_save_goal and aurora_save_funnel build Umami parameters', async () => {
    stub('PUT goals', { id: ID2, name: 'Signup', created: true });
    stub('PUT funnels', { id: ID2, name: 'Checkout', created: false });
    await provision.saveGoal.handler(
      { websiteId: ID, name: 'Signup', type: 'event', value: 'signup' },
      ctx as any,
    );
    await provision.saveFunnel.handler(
      {
        websiteId: ID,
        name: 'Checkout',
        windowMinutes: 30,
        steps: [
          { type: 'path', value: '/cart' },
          { type: 'event', value: 'purchase' },
        ],
      },
      ctx as any,
    );
    expect(calls[0].body.parameters).toEqual({ type: 'event', value: 'signup' });
    expect(calls[1].body.parameters).toEqual({
      window: 30,
      steps: [
        { type: 'path', value: '/cart' },
        { type: 'event', value: 'purchase' },
      ],
    });
  });

  test('aurora_upsert_monitor only accepts https URLs on the site domain', async () => {
    stub('GET websites', { data: [{ id: ID, domain: 'example.com' }] });
    stub('PUT monitor', { url: 'https://example.com/', enabled: true, status: 'unknown' });

    await expect(
      provision.upsertMonitor.handler({ websiteId: ID, url: 'https://evil.com/' }, ctx as any),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      provision.upsertMonitor.handler({ websiteId: ID, url: 'http://example.com/' }, ctx as any),
    ).rejects.toMatchObject({ code: 'invalid_input' });

    calls.length = 0;
    await provision.upsertMonitor.handler(
      { websiteId: ID, url: 'https://shop.example.com/health' },
      ctx as any,
    );
    expect(calls.find(c => c.method === 'PUT')?.body.url).toBe('https://shop.example.com/health');

    calls.length = 0;
    await provision.upsertMonitor.handler({ websiteId: ID }, ctx as any);
    expect(calls.find(c => c.method === 'PUT')?.body.url).toBe('https://example.com/');
  });

  test('aurora_tracking_plan returns code without calling the API', async () => {
    const plan = await provision.trackingPlan.handler(
      {
        events: [
          { name: 'Comprar Plan', trigger: 'click', properties: { plan: 'pro' } },
          { name: 'purchase', trigger: 'revenue', currency: 'usd' },
        ],
        identify: true,
      },
      ctx as any,
    );
    expect(calls).toHaveLength(0);
    expect(plan.events[0]).toMatchObject({ name: 'comprar-plan' });
    expect((plan.events[0] as any).html).toContain('data-umami-event-plan="pro"');
    expect((plan.events[1] as any).js).toContain('revenue: total');
    expect((plan.events[1] as any).js).toContain('"USD"');
    expect((plan.identify as any)?.js).toContain('umami.identify');
  });
});
