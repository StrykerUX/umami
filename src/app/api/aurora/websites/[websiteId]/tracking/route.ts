import type { z } from 'zod';
import { auroraRequest, errorJson, json } from '@/aurora/lib/api';
import { findOrgWebsite } from '@/aurora/lib/org';
import { trackingQuerySchema } from '@/aurora/lib/schemas';
import { buildTrackingSnippets, getTrackerScriptUrl, normalizeDomain } from '@/aurora/lib/tracking';

/** Tracking snippets (HTML, Next.js, GTM, WordPress) for an organization website. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ websiteId: string }> },
) {
  const { ctx, query, error } = await auroraRequest<z.infer<typeof trackingQuerySchema>>(
    request,
    trackingQuerySchema,
  );

  if (error) {
    return error;
  }

  const { websiteId } = await params;
  const website = await findOrgWebsite(ctx.orgId, websiteId);

  if (!website) {
    return errorJson(404, 'not-found', 'Sitio no encontrado.');
  }

  const scriptUrl = getTrackerScriptUrl();

  if (!scriptUrl) {
    return errorJson(500, 'no-app-url', 'APP_URL no está configurado.');
  }

  const domains = query.domains?.map(normalizeDomain);

  if (domains?.some(d => !d)) {
    return errorJson(400, 'bad-domain', 'Lista de dominios inválida.');
  }

  const options = {
    domains: domains as string[] | undefined,
    excludeSearch: query.excludeSearch,
    excludeHash: query.excludeHash,
    doNotTrack: query.doNotTrack,
    autoTrack: query.autoTrack,
    performance: query.performance,
    tag: query.tag || undefined,
  };

  return json({
    websiteId: website.id,
    name: website.name,
    domain: website.domain,
    scriptUrl,
    snippets: buildTrackingSnippets(website.id, scriptUrl, options),
  });
}
