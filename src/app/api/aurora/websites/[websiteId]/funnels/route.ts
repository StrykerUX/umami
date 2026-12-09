import { upsertDefinition } from '@/aurora/lib/definitions';
import { funnelDefinitionSchema } from '@/lib/analytics-schema';

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ websiteId: string }> },
) {
  return upsertDefinition(request, params, 'funnel', funnelDefinitionSchema);
}
