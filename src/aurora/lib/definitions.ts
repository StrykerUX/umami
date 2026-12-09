import { auroraRequest, errorJson, json } from '@/aurora/lib/api';
import { audit } from '@/aurora/lib/audit';
import { findOrgWebsite } from '@/aurora/lib/org';
import { uuid } from '@/lib/crypto';
import prisma from '@/lib/prisma';

/**
 * Upserts a saved goal or funnel (Umami "report" rows) by name on an organization website, so the
 * MCP can re-run the same definition without creating duplicates. Editor role.
 */
export async function upsertDefinition(
  request: Request,
  params: Promise<{ websiteId: string }>,
  type: 'goal' | 'funnel',
  schema: any,
) {
  const { ctx, body, error } = await auroraRequest<{
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  }>(request, schema, 'editor');

  if (error) {
    return error;
  }

  const { websiteId } = await params;

  if (!(await findOrgWebsite(ctx.orgId, websiteId))) {
    return errorJson(404, 'not-found', 'Sitio no encontrado.');
  }

  const name = body.name.trim();
  const existing = await prisma.client.report.findFirst({
    where: { websiteId, type, name },
    orderBy: { createdAt: 'asc' },
  });

  const report = existing
    ? await prisma.client.report.update({
        where: { id: existing.id },
        data: {
          description: body.description ?? existing.description,
          parameters: body.parameters as any,
        },
      })
    : await prisma.client.report.create({
        data: {
          id: uuid(),
          userId: ctx.userId,
          websiteId,
          type,
          name,
          description: body.description ?? '',
          parameters: body.parameters as any,
        },
      });

  await audit(ctx, request, `${type}.${existing ? 'update' : 'create'}`, report.id, {
    websiteId,
    name,
  });

  return json({ created: !existing, ...report });
}
