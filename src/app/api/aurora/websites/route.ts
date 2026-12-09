import type { z } from 'zod';
import { auroraRequest, errorJson, json } from '@/aurora/lib/api';
import { audit } from '@/aurora/lib/audit';
import { getOrgWebsites } from '@/aurora/lib/org';
import { rateLimit } from '@/aurora/lib/rate-limit';
import { createSitesSchema } from '@/aurora/lib/schemas';
import {
  buildTrackingSnippets,
  domainKey,
  getTrackerScriptUrl,
  normalizeDomain,
} from '@/aurora/lib/tracking';
import { uuid } from '@/lib/crypto';
import prisma from '@/lib/prisma';

/** Organization websites with their Aurora classification and monitor status. */
export async function GET(request: Request) {
  const { ctx, error } = await auroraRequest(request);

  if (error) {
    return error;
  }

  const websites = await getOrgWebsites(ctx.orgId);
  const ids = websites.map(w => w.id);
  const [metas, monitors] = await Promise.all([
    prisma.client.auroraWebsiteMeta.findMany({ where: { websiteId: { in: ids } } }),
    prisma.client.auroraMonitor.findMany({ where: { websiteId: { in: ids } } }),
  ]);
  const metaMap = new Map(metas.map(m => [m.websiteId, m]));
  const monitorMap = new Map(monitors.map(m => [m.websiteId, m]));

  return json({
    data: websites.map(w => ({
      ...w,
      workspaceId: metaMap.get(w.id)?.workspaceId ?? null,
      clientId: metaMap.get(w.id)?.clientId ?? null,
      tags: metaMap.get(w.id)?.tags ?? [],
      monitor: (m =>
        m ? { status: m.status, enabled: m.enabled, lastLatencyMs: m.lastLatencyMs } : null)(
        monitorMap.get(w.id),
      ),
    })),
  });
}

/**
 * Site-creation calls per user per hour (each call holds at most 5 sites). Keyed by the
 * authenticated user and checked after the admin role check, so anonymous traffic cannot use it up.
 * AURORA_SITE_CREATE_PER_HOUR can lower it (1-20); 20 is the maximum.
 */
function createCallsPerHour(env: NodeJS.ProcessEnv = process.env) {
  const value = Number(env.AURORA_SITE_CREATE_PER_HOUR);
  return Number.isInteger(value) && value >= 1 && value <= 20 ? value : 20;
}

interface SiteResult {
  created: boolean;
  website: { id: string; name: string; domain: string | null };
  monitor: boolean;
}

/**
 * Creates up to 5 organization websites in one call, optionally classified (workspace, client,
 * tags) and with an uptime monitor. Idempotent by domain: a site whose domain (ignoring "www.")
 * already exists is returned with created=false and left unchanged. Admin only.
 */
export async function POST(request: Request) {
  const { ctx, body, error } = await auroraRequest<z.infer<typeof createSitesSchema>>(
    request,
    createSitesSchema,
    'admin',
  );

  if (error) {
    return error;
  }

  if (!rateLimit(`aurora:create-sites:${ctx.userId}`, createCallsPerHour(), 60 * 60_000)) {
    return errorJson(429, 'rate-limited', 'Demasiadas altas de sitios. Intenta en una hora.');
  }

  const sites = body.sites.map(site => ({ ...site, host: normalizeDomain(site.domain) }));
  const invalid = sites.filter(s => !s.host).map(s => s.domain);

  if (invalid.length) {
    return errorJson(
      400,
      'bad-domain',
      `Dominio inválido (usa un dominio público, sin IP, puerto ni localhost): ${invalid.join(', ')}`,
    );
  }

  const keys = sites.map(s => domainKey(s.host));
  const repeated = keys.filter((k, i) => keys.indexOf(k) !== i);

  if (repeated.length) {
    return errorJson(400, 'duplicate-domain', `Dominio repetido en la petición: ${repeated[0]}`);
  }

  const clientIds = [...new Set(sites.map(s => s.clientId).filter(Boolean))] as string[];
  const workspaceIds = [...new Set(sites.map(s => s.workspaceId).filter(Boolean))] as string[];
  const [clients, workspaces] = await Promise.all([
    prisma.client.auroraClient.findMany({ where: { id: { in: clientIds } } }),
    prisma.client.auroraWorkspace.findMany({ where: { id: { in: workspaceIds } } }),
  ]);

  if (clients.length !== clientIds.length) {
    return errorJson(400, 'bad-client', 'Cliente inválido.');
  }

  if (workspaces.length !== workspaceIds.length) {
    return errorJson(400, 'bad-workspace', 'Workspace inválido.');
  }

  const clientMap = new Map(clients.map(c => [c.id, c]));

  const results: SiteResult[] = await prisma.transaction(async (tx: any) => {
    // Serialize concurrent creations so the domain check cannot race.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('aurora:create-sites'))`;

    const existing = await tx.website.findMany({
      where: { teamId: ctx.orgId, deletedAt: null },
      select: { id: true, name: true, domain: true },
    });
    const byKey = new Map<string, SiteResult['website']>(
      existing.map((w: SiteResult['website']) => [domainKey(w.domain), w]),
    );
    const out: SiteResult[] = [];

    for (const site of sites) {
      const host = site.host as string;
      const found = byKey.get(domainKey(host));

      if (found) {
        out.push({ created: false, website: found, monitor: false });
        continue;
      }

      const website = await tx.website.create({
        data: {
          id: uuid(),
          name: site.name,
          domain: host,
          teamId: ctx.orgId,
          createdBy: ctx.userId,
        },
        select: { id: true, name: true, domain: true },
      });

      const workspaceId =
        site.workspaceId ?? (site.clientId ? clientMap.get(site.clientId)?.workspaceId : null);

      if (workspaceId || site.clientId || site.tags?.length) {
        await tx.auroraWebsiteMeta.create({
          data: {
            websiteId: website.id,
            workspaceId: workspaceId ?? null,
            clientId: site.clientId ?? null,
            tags: Array.from(new Set(site.tags ?? [])),
          },
        });
      }

      if (site.monitor) {
        await tx.auroraMonitor.create({ data: { websiteId: website.id, url: `https://${host}/` } });
      }

      byKey.set(domainKey(host), website);
      out.push({ created: true, website, monitor: !!site.monitor });
    }

    return out;
  });

  for (const result of results.filter(r => r.created)) {
    await audit(ctx, request, 'website.create', result.website.id, {
      domain: result.website.domain,
      monitor: result.monitor,
    });
  }

  const scriptUrl = getTrackerScriptUrl();

  return json({
    scriptUrl,
    data: results.map(r => ({
      created: r.created,
      websiteId: r.website.id,
      name: r.website.name,
      domain: r.website.domain,
      monitor: r.monitor,
      trackingCode: scriptUrl ? buildTrackingSnippets(r.website.id, scriptUrl).html : null,
    })),
  });
}
