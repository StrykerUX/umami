import { describe, expect, test } from 'vitest';
import {
  buildEventPlan,
  buildTrackingSnippets,
  domainKey,
  getTrackerScriptUrl,
  hostBelongsToDomain,
  normalizeDomain,
  slugEventName,
} from '../lib/tracking';

const ID = '11111111-1111-4111-8111-111111111111';

describe('normalizeDomain', () => {
  test('accepts hostnames and URLs, returns the lowercase hostname', () => {
    expect(normalizeDomain('Example.com')).toBe('example.com');
    expect(normalizeDomain('https://www.Example.com/path?q=1#x')).toBe('www.example.com');
    expect(normalizeDomain(' shop.example.co.uk ')).toBe('shop.example.co.uk');
    expect(normalizeDomain('http://example.mx/')).toBe('example.mx');
    expect(normalizeDomain('example.com.')).toBe('example.com');
  });

  test('rejects IPs, ports, localhost, internal names, credentials and junk', () => {
    for (const bad of [
      '127.0.0.1',
      'http://10.0.0.1/',
      '[::1]',
      'localhost',
      'app.localhost',
      'printer.local',
      'db.internal',
      'example.com:8080',
      'https://user:pw@example.com',
      'ftp://example.com',
      'javascript:alert(1)',
      'nodot',
      'a_b.com',
      '',
      42,
    ]) {
      expect(normalizeDomain(bad)).toBeNull();
    }
  });

  test('domainKey ignores www and hostBelongsToDomain allows subdomains only', () => {
    expect(domainKey('www.example.com')).toBe(domainKey('https://example.com'));
    expect(hostBelongsToDomain('blog.example.com', 'www.example.com')).toBe(true);
    expect(hostBelongsToDomain('example.com', 'example.com')).toBe(true);
    expect(hostBelongsToDomain('example.com.evil.io', 'example.com')).toBe(false);
    expect(hostBelongsToDomain('notexample.com', 'example.com')).toBe(false);
  });
});

describe('tracking snippets', () => {
  test('script URL follows APP_URL, BASE_PATH and TRACKER_SCRIPT_NAME', () => {
    expect(getTrackerScriptUrl({ APP_URL: 'https://a.test/' } as any)).toBe(
      'https://a.test/script.js',
    );
    expect(
      getTrackerScriptUrl({
        APP_URL: 'https://a.test',
        BASE_PATH: '/analytics',
        TRACKER_SCRIPT_NAME: 'stats.js, other.js',
      } as any),
    ).toBe('https://a.test/analytics/stats.js');
    expect(getTrackerScriptUrl({} as any)).toBeNull();
  });

  test('builds every platform variant with the options as data attributes', () => {
    const s = buildTrackingSnippets(ID, 'https://a.test/script.js', {
      domains: ['example.com', 'www.example.com'],
      excludeSearch: true,
      tag: 'v2',
      autoTrack: false,
    });
    expect(s.html).toBe(
      `<script defer src="https://a.test/script.js" data-website-id="${ID}" data-domains="example.com,www.example.com" data-exclude-search="true" data-tag="v2" data-auto-track="false"></script>`,
    );
    expect(s.nextjs).toContain(`data-website-id="${ID}"`);
    expect(s.nextjs).toContain("from 'next/script'");
    expect(s.gtm).toContain(`s.setAttribute("data-website-id", "${ID}")`);
    expect(s.wordpress).toContain("add_action('wp_head'");
  });

  test('escapes attribute values', () => {
    const s = buildTrackingSnippets(ID, 'https://a.test/script.js?"><x', {});
    expect(s.html).not.toContain('"><x');
  });
});

describe('event plan', () => {
  test('slugs names to Umami limits', () => {
    expect(slugEventName('Clic en "Comprar" ahora!')).toBe('clic-en-comprar-ahora');
    expect(slugEventName('a'.repeat(80))).toHaveLength(50);
  });

  test('click, submit, custom and revenue variants', () => {
    const click = buildEventPlan({ name: 'signup', trigger: 'click', properties: { Plan: 'pro' } });
    expect(click.html).toBe(
      '<button data-umami-event="signup" data-umami-event-plan="pro">…</button>',
    );
    expect(click.js).toBe('umami.track("signup", { "Plan": "pro" });');

    expect(buildEventPlan({ name: 'lead', trigger: 'submit' }).html).toContain('<form');
    expect(buildEventPlan({ name: 'video', trigger: 'custom' }).js).toBe(
      'if (window.umami) umami.track("video");',
    );
    expect(buildEventPlan({ name: 'purchase', trigger: 'revenue' }).js).toBe(
      'umami.track("purchase", { revenue: total, "currency": "MXN" });',
    );
  });

  test('warns about personal data and rejects empty names', () => {
    const plan = buildEventPlan({
      name: 'contact',
      trigger: 'click',
      properties: { email: 'a@b.com' },
    });
    expect(plan.warnings?.join(' ')).toMatch(/PII/);
    expect(buildEventPlan({ name: '!!!', trigger: 'click' })).toHaveProperty('error');
  });
});
