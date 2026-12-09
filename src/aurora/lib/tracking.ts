/**
 * Tracker installation helpers for Aurora: domain normalization, tracking snippets per platform
 * and event tracking plans (data-umami-event attributes, umami.track / identify / revenue).
 * Everything here is pure so it can be unit tested and reused by routes and MCP tools.
 */

import { DOMAIN_REGEX } from '@/lib/constants';

/** Max sites per create call (MCP and API). */
export const MAX_SITES_PER_CALL = 5;
/** Umami stores event names in VARCHAR(50). */
export const MAX_EVENT_NAME = 50;

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Turns user input ("https://www.Example.com/path?x") into a bare hostname ("www.example.com").
 * Returns null for anything that is not a public DNS name (IPs, localhost, single labels, ports).
 */
export function normalizeDomain(input: unknown): string | null {
  if (typeof input !== 'string') return null;

  let value = input.trim().toLowerCase();

  if (!value || value.length > 253) return null;

  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(value)) {
    value = `https://${value}`;
  }

  let url: URL;

  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) {
    return null;
  }

  const host = url.hostname.replace(/\.$/, '');

  if (
    !host.includes('.') ||
    IPV4.test(host) ||
    host.startsWith('[') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.includes('_') ||
    !DOMAIN_REGEX.test(host)
  ) {
    return null;
  }

  return host;
}

/** Comparison key: "www.example.com" and "example.com" are the same site. */
export function domainKey(domain: string | null | undefined) {
  const host = normalizeDomain(domain ?? '') ?? (domain ?? '').trim().toLowerCase();
  return host.replace(/^www\./, '');
}

/** True when `host` is the site domain or one of its subdomains. */
export function hostBelongsToDomain(host: string, domain: string) {
  const h = host.toLowerCase().replace(/\.$/, '');
  const d = domainKey(domain);
  return h === d || h.endsWith(`.${d}`);
}

// ---------------------------------------------------------------------------
// Tracking snippets
// ---------------------------------------------------------------------------

export interface TrackerOptions {
  /** Only send data when the page runs on these hostnames (data-domains). */
  domains?: string[];
  excludeSearch?: boolean;
  excludeHash?: boolean;
  doNotTrack?: boolean;
  /** Tag every event (A/B tests, environments). */
  tag?: string;
  /** false = no automatic pageviews or click tracking (manual umami.track only). */
  autoTrack?: boolean;
  /** Collect Core Web Vitals. */
  performance?: boolean;
}

/** Public tracker script URL, mirroring WebsiteTrackingCode (APP_URL + BASE_PATH + script name). */
export function getTrackerScriptUrl(env: NodeJS.ProcessEnv = process.env) {
  const name =
    (env.TRACKER_SCRIPT_NAME || '')
      .split(',')
      .map(n => n.trim().replace(/^\/+/, ''))
      .find(Boolean) || 'script.js';

  if (/^https?:\/\//i.test(name)) return name;

  const base = (env.APP_URL || '').trim().replace(/\/+$/, '');
  const basePath = (env.BASE_PATH || '').replace(/\/+$/, '');

  if (!base) return null;

  return `${base}${basePath}/${name}`;
}

function attributes(websiteId: string, options: TrackerOptions) {
  const attrs: [string, string][] = [['data-website-id', websiteId]];

  if (options.domains?.length) attrs.push(['data-domains', options.domains.join(',')]);
  if (options.excludeSearch) attrs.push(['data-exclude-search', 'true']);
  if (options.excludeHash) attrs.push(['data-exclude-hash', 'true']);
  if (options.doNotTrack) attrs.push(['data-do-not-track', 'true']);
  if (options.tag) attrs.push(['data-tag', options.tag]);
  if (options.autoTrack === false) attrs.push(['data-auto-track', 'false']);
  if (options.performance) attrs.push(['data-performance', 'true']);

  return attrs;
}

const escapeAttr = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const escapeJs = (value: string) => JSON.stringify(value);

export function buildTrackingSnippets(
  websiteId: string,
  scriptUrl: string,
  options: TrackerOptions = {},
) {
  const attrs = attributes(websiteId, options);
  const htmlAttrs = attrs.map(([k, v]) => `${k}="${escapeAttr(v)}"`).join(' ');
  const html = `<script defer src="${escapeAttr(scriptUrl)}" ${htmlAttrs}></script>`;

  const jsxAttrs = attrs.map(([k, v]) => `        ${k}=${escapeJs(v)}`).join('\n');
  const nextjs = [
    "import Script from 'next/script';",
    '',
    '// app/layout.tsx (App Router) — inside <body> o <head>',
    'export function Analytics() {',
    '  return (',
    '    <Script',
    `        src=${escapeJs(scriptUrl)}`,
    jsxAttrs,
    '        strategy="afterInteractive"',
    '    />',
    '  );',
    '}',
  ].join('\n');

  const setAttrs = attrs
    .map(([k, v]) => `  s.setAttribute(${escapeJs(k)}, ${escapeJs(v)});`)
    .join('\n');
  const gtm = [
    '<script>',
    '(function () {',
    "  var s = document.createElement('script');",
    '  s.defer = true;',
    `  s.src = ${escapeJs(scriptUrl)};`,
    setAttrs,
    '  document.head.appendChild(s);',
    '})();',
    '</script>',
  ].join('\n');

  const wordpress = [
    '<?php',
    '// functions.php del tema hijo (o un plugin tipo WPCode → "Header")',
    "add_action('wp_head', function () {",
    `  echo '${html.replace(/'/g, "\\'")}';`,
    '});',
  ].join('\n');

  return { html, nextjs, gtm, wordpress };
}

// ---------------------------------------------------------------------------
// Event tracking plan
// ---------------------------------------------------------------------------

export type EventTrigger = 'click' | 'submit' | 'custom' | 'revenue';

export interface PlannedEvent {
  name: string;
  trigger: EventTrigger;
  /** Human description of where it happens ("Botón Comprar del header"). */
  description?: string;
  /** Static properties sent with the event (data-umami-event-* or umami.track data). */
  properties?: Record<string, string | number | boolean>;
  /** Revenue events: currency ISO code (default MXN). */
  currency?: string;
}

/** Umami-friendly event name: lowercase, dashes, <= 50 chars. */
export function slugEventName(name: string) {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_EVENT_NAME);
}

const propName = (key: string) =>
  key
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');

function jsObject(props: Record<string, string | number | boolean>) {
  const entries = Object.entries(props).map(
    ([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`,
  );
  return entries.length ? `{ ${entries.join(', ')} }` : '';
}

export function buildEventPlan(event: PlannedEvent) {
  const name = slugEventName(event.name);
  const props = event.properties ?? {};
  const warnings: string[] = [];

  if (!name) {
    return { name: event.name, error: 'Nombre de evento inválido.' };
  }

  if (name !== event.name) {
    warnings.push(`Nombre normalizado a "${name}".`);
  }

  for (const [key, value] of Object.entries(props)) {
    if (/email|correo|phone|tel|nombre|name$/i.test(key) || /@/.test(String(value))) {
      warnings.push(`La propiedad "${key}" parece dato personal; no envíes PII a analytics.`);
    }
  }

  const attrs = [
    `data-umami-event="${escapeAttr(name)}"`,
    ...Object.entries(props).map(
      ([k, v]) => `data-umami-event-${propName(k)}="${escapeAttr(String(v))}"`,
    ),
  ].join(' ');

  const data = jsObject(props);
  const track = data
    ? `umami.track(${JSON.stringify(name)}, ${data});`
    : `umami.track(${JSON.stringify(name)});`;

  switch (event.trigger) {
    case 'click':
      return {
        name,
        trigger: event.trigger,
        description: event.description ?? null,
        html: `<button ${attrs}>…</button>`,
        js: track,
        notes: 'Agrega los atributos al elemento clicable (button/a). No requiere JavaScript.',
        warnings,
      };
    case 'submit':
      return {
        name,
        trigger: event.trigger,
        description: event.description ?? null,
        html: `<form ${attrs}>…</form>`,
        js: `form.addEventListener('submit', () => ${track.replace(/;$/, '')});`,
        notes:
          'Los atributos en <form> registran el envío. Si el formulario valida o envía por fetch, llama umami.track tras el éxito.',
        warnings,
      };
    case 'revenue': {
      const currency = (event.currency || 'MXN').toUpperCase();
      const revenueProps = jsObject({ ...props, currency }).replace(/^\{ /, '{ revenue: total, ');
      return {
        name,
        trigger: event.trigger,
        description: event.description ?? null,
        html: null,
        js: `umami.track(${JSON.stringify(name)}, ${revenueProps});`,
        notes:
          'Envía `revenue` (número) y `currency` (ISO 4217) tras confirmar el pago; aparecen en el reporte de Revenue.',
        warnings,
      };
    }
    default:
      return {
        name,
        trigger: event.trigger,
        description: event.description ?? null,
        html: null,
        js: `if (window.umami) ${track}`,
        notes: 'Llama esto desde tu código cuando ocurra la acción (SPA, video, scroll, etc.).',
        warnings,
      };
  }
}

export const IDENTIFY_SNIPPET =
  "umami.identify(userId /* id interno, nunca email */, { plan: 'pro' });";
