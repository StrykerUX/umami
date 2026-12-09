import { isApiKey } from '@/lib/api-key';
import { secret, uuid } from '@/lib/crypto';
import { parseSecureToken } from '@/lib/jwt';
import prisma from '@/lib/prisma';
import type { AuroraContext } from './access';

export type AuditVia = 'session' | 'api_key' | 'oauth';

/** Claim set on the internal session token minted for OAuth (MCP connector) calls. */
export const OAUTH_GRANT_CLAIM = 'agid';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Which channel authenticated the request. Derived from the verified bearer credential, never
 * from client-supplied headers: API keys by prefix, OAuth by a claim inside the encrypted token.
 */
export function requestSource(request: Request): { via: AuditVia; grantId: string | null } {
  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';

  if (token && isApiKey(token)) {
    return { via: 'api_key', grantId: null };
  }

  if (token) {
    const payload: any = parseSecureToken(token, secret());
    const grantId = payload?.[OAUTH_GRANT_CLAIM];

    if (typeof grantId === 'string' && UUID.test(grantId)) {
      return { via: 'oauth', grantId };
    }
  }

  return { via: 'session', grantId: null };
}

/** Best-effort audit entry; never fails the caller's request. */
export async function audit(
  ctx: Pick<AuroraContext, 'userId'>,
  request: Request,
  action: string,
  targetId: string | null,
  detail?: Record<string, unknown>,
) {
  const { via, grantId } = requestSource(request);

  try {
    await prisma.client.auroraAuditLog.create({
      data: {
        id: uuid(),
        userId: ctx.userId,
        via,
        grantId,
        action,
        targetId,
        detail: (detail ?? undefined) as any,
      },
    });
  } catch {
    // Audit must not break the operation it records.
  }
}
