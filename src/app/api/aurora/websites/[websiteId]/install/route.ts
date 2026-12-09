import type { z } from 'zod';
import { auroraRequest, errorJson, json } from '@/aurora/lib/api';
import { findOrgWebsite } from '@/aurora/lib/org';
import { installQuerySchema } from '@/aurora/lib/schemas';
import { hostBelongsToDomain } from '@/aurora/lib/tracking';
import prisma from '@/lib/prisma';

const PAGEVIEW = 1;
const CUSTOM_EVENT = 2;

/**
 * Installation check from received data only (no request to the site itself): pageviews and
 * events in the last N minutes, hostnames seen and which expected events have arrived.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ websiteId: string }> },
) {
  const { ctx, query, error } = await auroraRequest<z.infer<typeof installQuerySchema>>(
    request,
    installQuerySchema,
  );

  if (error) {
    return error;
  }

  const { websiteId } = await params;
  const website = await findOrgWebsite(ctx.orgId, websiteId);

  if (!website) {
    return errorJson(404, 'not-found', 'Sitio no encontrado.');
  }

  const minutes = query.minutes ?? 60;
  const since = new Date(Date.now() - minutes * 60_000);
  const where = { websiteId, createdAt: { gte: since } };

  // groupBy is not callable on the extended client's union type; the model API is otherwise identical.
  const events_ = prisma.client.websiteEvent as any;
  const [pageviews, events, hosts, last]: [
    number,
    { eventName: string | null; _count: { _all: number } }[],
    { hostname: string | null; _count: { _all: number } }[],
    { createdAt: Date | null } | null,
  ] = await Promise.all([
    prisma.client.websiteEvent.count({ where: { ...where, eventType: PAGEVIEW } }),
    events_.groupBy({
      by: ['eventName'],
      where: { ...where, eventType: CUSTOM_EVENT },
      _count: { _all: true },
      orderBy: { _count: { eventName: 'desc' } },
      take: 50,
    }),
    events_.groupBy({
      by: ['hostname'],
      where,
      _count: { _all: true },
      orderBy: { _count: { hostname: 'desc' } },
      take: 10,
    }),
    prisma.client.websiteEvent.findFirst({
      where: { websiteId },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }),
  ]);

  const eventCounts = events
    .filter(e => e.eventName)
    .map(e => ({ name: e.eventName as string, count: e._count._all }));
  const seen = new Set(eventCounts.map(e => e.name));
  const expected = (query.events ?? '')
    .split(',')
    .map(e => e.trim())
    .filter(Boolean)
    .slice(0, 50);
  const hostnames = hosts
    .filter(h => h.hostname)
    .map(h => ({
      hostname: h.hostname as string,
      count: h._count._all,
      matchesDomain: website.domain
        ? hostBelongsToDomain(h.hostname as string, website.domain)
        : null,
    }));

  const installed = pageviews > 0 || eventCounts.length > 0;
  const status = !last ? 'never' : installed ? 'receiving' : 'stale';

  return json({
    websiteId,
    domain: website.domain,
    windowMinutes: minutes,
    status,
    lastEventAt: last?.createdAt ?? null,
    pageviews,
    events: eventCounts,
    expectedEvents: expected.map(name => ({ name, seen: seen.has(name) })),
    hostnames,
  });
}
