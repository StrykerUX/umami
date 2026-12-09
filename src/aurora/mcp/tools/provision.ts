import { McpToolError } from '@umami/mcp';
import { z } from 'zod';
import {
  buildEventPlan,
  hostBelongsToDomain,
  IDENTIFY_SNIPPET,
  MAX_SITES_PER_CALL,
} from '@/aurora/lib/tracking';
import { auroraCall } from '../dispatch';
import { defineAuroraTool, iso } from './define';

const ADMIN = ' Requires the Admin role.';
const EDITOR = ' Requires the Editor role or higher.';

// ---------------------------------------------------------------------------
// Read-only helpers (always available)
// ---------------------------------------------------------------------------

export const getTrackingCode = defineAuroraTool({
  name: 'aurora_get_tracking_code',
  title: 'Get Aurora tracking code',
  description:
    'Returns the Umami tracker installation code for a site: plain HTML <script>, Next.js <Script>, Google Tag Manager custom HTML and WordPress (functions.php). ' +
    'Options map to tracker data attributes: domains (only count these hostnames), excludeSearch, excludeHash, doNotTrack, tag, autoTrack=false (manual tracking only), performance (Core Web Vitals). ' +
    'The website id in the snippet is public; it is not a secret.',
  inputSchema: z.object({
    websiteId: z.uuid(),
    domains: z.array(z.string().max(253)).max(10).optional(),
    excludeSearch: z.boolean().optional(),
    excludeHash: z.boolean().optional(),
    doNotTrack: z.boolean().optional(),
    tag: z
      .string()
      .max(50)
      .regex(/^[\w.-]*$/)
      .optional(),
    autoTrack: z.boolean().optional(),
    performance: z.boolean().optional(),
  }),
  async handler(input, context) {
    const { websiteId, domains, ...flags } = input;
    const result = await auroraCall(context, 'GET', `/api/aurora/websites/${websiteId}/tracking`, {
      query: { ...flags, domains: domains?.join(',') },
    });

    return {
      websiteId: result.websiteId,
      name: result.name,
      domain: result.domain,
      scriptUrl: result.scriptUrl,
      snippets: result.snippets,
      install:
        'Pega el snippet HTML dentro de <head> en todas las páginas (o usa la variante de tu plataforma). Después usa aurora_verify_install.',
    };
  },
});

const plannedEventSchema = z.object({
  name: z.string().trim().min(1).max(80).describe('Event name, e.g. "signup" or "Comprar plan".'),
  trigger: z
    .enum(['click', 'submit', 'custom', 'revenue'])
    .describe(
      'click = button/link attribute; submit = form; custom = JS call (SPA, video, scroll); revenue = purchase with amount.',
    ),
  description: z.string().max(200).optional(),
  properties: z
    .record(z.string().max(50), z.union([z.string().max(200), z.number(), z.boolean()]))
    .optional()
    .describe(
      'Static properties sent with the event. Never personal data (emails, names, phones).',
    ),
  currency: z
    .string()
    .regex(/^[A-Za-z]{3}$/)
    .optional()
    .describe('Revenue only: ISO 4217 code, default MXN.'),
});

export const trackingPlan = defineAuroraTool({
  name: 'aurora_tracking_plan',
  title: 'Build Aurora event tracking plan',
  description:
    'Turns a list of conversions/interactions into ready-to-paste tracking code: data-umami-event attributes for clicks and forms, umami.track() for custom and SPA events, revenue events (revenue + currency) and umami.identify(). ' +
    'Normalizes event names (lowercase, dashes, max 50 chars) and warns about personal data. Pure helper: it does not change anything. ' +
    'Follow with aurora_save_goal / aurora_save_funnel to measure them, and aurora_verify_install to confirm the events arrive.',
  inputSchema: z.object({
    events: z.array(plannedEventSchema).min(1).max(30),
    identify: z
      .boolean()
      .optional()
      .describe('Include the umami.identify() snippet for logged-in users.'),
  }),
  async handler(input) {
    return {
      events: input.events.map(buildEventPlan),
      identify: input.identify
        ? {
            js: IDENTIFY_SNIPPET,
            notes:
              'Llama identify tras el login con un id interno opaco; nunca emails ni nombres. Los eventos siguientes de esa sesión quedan asociados.',
          }
        : null,
      requirements:
        'El script de Aurora debe estar instalado (aurora_get_tracking_code). Con data-auto-track="false" solo cuentan las llamadas umami.track().',
    };
  },
});

export const verifyInstall = defineAuroraTool({
  name: 'aurora_verify_install',
  title: 'Verify Aurora tracker install',
  description:
    'Checks whether a site is sending data, using only what Aurora received (it never requests the site): status (receiving | stale | never), last event time, pageviews and custom events in the last N minutes (default 60), hostnames seen (flags hostnames outside the site domain) and which expected event names have arrived.',
  inputSchema: z.object({
    websiteId: z.uuid(),
    minutes: z.number().int().min(5).max(10080).optional(),
    expectedEvents: z.array(z.string().max(50)).max(50).optional(),
  }),
  async handler(input, context) {
    const result = await auroraCall(
      context,
      'GET',
      `/api/aurora/websites/${input.websiteId}/install`,
      {
        query: { minutes: input.minutes, events: input.expectedEvents?.join(',') },
      },
    );

    return { ...result, lastEventAt: iso(result.lastEventAt) };
  },
});

// ---------------------------------------------------------------------------
// Write tools (AURORA_MCP_WRITE=1)
// ---------------------------------------------------------------------------

export const createSites = defineAuroraTool({
  name: 'aurora_create_sites',
  title: 'Create Aurora sites',
  description:
    `Registers up to ${MAX_SITES_PER_CALL} websites per call in the organization and returns each one's tracking code. ` +
    'domain accepts a hostname or URL (normalized to the hostname; IPs, ports and localhost are rejected). Optional per site: workspaceId, clientId (implies its workspace), tags, monitor=true (uptime check on https://<domain>/). ' +
    'Idempotent by domain: if the domain (ignoring "www.") already exists, the existing site is returned with created=false and is not modified. ' +
    'Confirm the list with the user before calling. Then use aurora_get_tracking_code for other platforms and aurora_verify_install once installed.' +
    ADMIN,
  inputSchema: z.object({
    sites: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(100),
          domain: z.string().trim().min(3).max(500),
          workspaceId: z.uuid().optional(),
          clientId: z.uuid().optional(),
          tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
          monitor: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(MAX_SITES_PER_CALL),
  }),
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  async handler(input, context) {
    const result = await auroraCall(context, 'POST', '/api/aurora/websites', { body: input });

    return {
      scriptUrl: result.scriptUrl,
      sites: result.data,
      next: 'Instala el trackingCode en <head> de cada sitio y luego llama aurora_verify_install.',
    };
  },
});

const stepSchema = z.object({
  type: z.enum(['path', 'event']).describe('path = URL path visited; event = custom event name.'),
  value: z
    .string()
    .min(1)
    .max(500)
    .describe('Path like "/checkout" (supports * wildcards) or event name.'),
});

export const saveGoal = defineAuroraTool({
  name: 'aurora_save_goal',
  title: 'Save Aurora goal',
  description:
    'Creates or updates (by name) a saved goal on a site: a conversion measured as a visited path or a custom event. ' +
    'Saved goals appear in get_goals and the Umami Goals view.' +
    EDITOR,
  inputSchema: z.object({
    websiteId: z.uuid(),
    name: z.string().trim().min(1).max(200),
    description: z.string().max(500).optional(),
    type: stepSchema.shape.type,
    value: stepSchema.shape.value,
  }),
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  async handler(input, context) {
    const { websiteId, name, description, type, value } = input;
    const goal = await auroraCall(context, 'PUT', `/api/aurora/websites/${websiteId}/goals`, {
      body: { name, description, parameters: { type, value } },
    });

    return { created: goal.created, goalId: goal.id, websiteId, name: goal.name };
  },
});

export const saveFunnel = defineAuroraTool({
  name: 'aurora_save_funnel',
  title: 'Save Aurora funnel',
  description:
    'Creates or updates (by name) a saved funnel on a site: 2 to 8 ordered steps (paths or custom events) completed within windowMinutes. ' +
    'Run it later with run_funnel (list_funnels returns its id).' +
    EDITOR,
  inputSchema: z.object({
    websiteId: z.uuid(),
    name: z.string().trim().min(1).max(200),
    description: z.string().max(500).optional(),
    windowMinutes: z
      .number()
      .int()
      .min(1)
      .max(60 * 24 * 30)
      .default(60),
    steps: z.array(stepSchema).min(2).max(8),
  }),
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  async handler(input, context) {
    const { websiteId, name, description, windowMinutes, steps } = input;
    const funnel = await auroraCall(context, 'PUT', `/api/aurora/websites/${websiteId}/funnels`, {
      body: { name, description, parameters: { window: windowMinutes, steps } },
    });

    return { created: funnel.created, funnelId: funnel.id, websiteId, name: funnel.name };
  },
});

export const upsertMonitor = defineAuroraTool({
  name: 'aurora_upsert_monitor',
  title: 'Create or update Aurora uptime monitor',
  description:
    'Creates or updates the uptime monitor of a site. url must be https and on the site domain or a subdomain (defaults to https://<domain>/). ' +
    'keyword = text that must appear in the page; alertEmails receive down/up alerts.' +
    EDITOR,
  inputSchema: z.object({
    websiteId: z.uuid(),
    url: z.url().max(2000).optional(),
    enabled: z.boolean().optional(),
    keyword: z.string().max(200).nullable().optional(),
    alertEmails: z.array(z.email().max(320)).max(20).optional(),
    timeoutMs: z.number().int().min(1000).max(30000).optional(),
  }),
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  async handler(input, context) {
    const { websiteId, url, ...rest } = input;
    const list = await auroraCall(context, 'GET', '/api/aurora/websites');
    const site = (list.data ?? []).find((w: any) => w.id === websiteId);

    if (!site?.domain) {
      throw new McpToolError('not_found', 'Site not found or it has no domain.');
    }

    const target = new URL(url ?? `https://${site.domain}/`);

    if (target.protocol !== 'https:' || target.username || target.password) {
      throw new McpToolError('invalid_input', 'Monitor URL must be https without credentials.');
    }

    if (!hostBelongsToDomain(target.hostname, site.domain)) {
      throw new McpToolError(
        'invalid_input',
        `Monitor URL must be on ${site.domain} or one of its subdomains.`,
      );
    }

    const monitor = await auroraCall(context, 'PUT', `/api/aurora/uptime/${websiteId}`, {
      body: { url: target.href, ...rest },
    });

    return {
      websiteId,
      url: monitor.url,
      enabled: monitor.enabled,
      status: monitor.status,
      keyword: monitor.keyword ?? null,
      alertCount: monitor.alertEmails?.length ?? 0,
    };
  },
});

export const provisionReadTools = [getTrackingCode, trackingPlan, verifyInstall];
export const provisionWriteTools = [createSites, saveGoal, saveFunnel, upsertMonitor];
