import crypto from 'node:crypto';
import { auth } from '@clerk/nextjs/server';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import type { OAuthFlowMode, OAuthProvider } from '@/lib/integrations/oauth-contract';
import { isOAuthFlowMode } from '@/lib/integrations/oauth-contract';
import { ADMIN_REQUIRED_MESSAGE, isOrgAdmin } from '@/lib/api/permissions';
import logger from '@/lib/server/logger';
import { safeReturnTo } from '@/lib/security/safe-return-to';
import { sealOAuthAttempt, unsealOAuthAttempt } from './oauth-attempt';

const OAUTH_STATE_PATTERN = /^[a-f0-9]{32}$/;

const OAUTH_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  maxAge: 600,
  path: '/',
};

export interface OAuthSessionConfig {
  provider: OAuthProvider;
}

export interface AuthenticatedOAuthSession {
  userId: string;
  orgId: string;
}

export type OAuthSessionResult =
  | { ok: true; session: AuthenticatedOAuthSession }
  | { ok: false; response: NextResponse };

// The single chokepoint for starting any provider connect flow. Connecting
// binds provider credentials to the workspace, so it is admin-only.
export async function requireAuthenticatedOAuthSession(): Promise<OAuthSessionResult> {
  const { userId, orgId } = await auth();
  if (!userId || !orgId) {
    return { ok: false, response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  }
  if (!(await isOrgAdmin())) {
    return {
      ok: false,
      response: NextResponse.json({ error: ADMIN_REQUIRED_MESSAGE }, { status: 403 }),
    };
  }
  return { ok: true, session: { userId, orgId } };
}

/**
 * Mints the correlation state that identifies one connect attempt. A provider
 * that takes ours in its start call needs it to exist before that call, so the
 * value may be supplied, but only in the shape this module would have generated.
 */
export function createOAuthState(): string {
  return crypto.randomBytes(16).toString('hex');
}

/** Whether a connect start was opened in a popup, and where it returns to. */
export function readOAuthNavigation(request: Request): { returnTo: string | null; mode: OAuthFlowMode } {
  const { searchParams } = new URL(request.url);
  const mode = searchParams.get('mode');
  return {
    returnTo: safeReturnTo(searchParams.get('returnTo')),
    mode: isOAuthFlowMode(mode) ? mode : 'redirect',
  };
}

export async function createOAuthSessionCookies(
  request: Request,
  config: OAuthSessionConfig,
  session: AuthenticatedOAuthSession,
  extra: Record<string, string | null | undefined> = {},
  suppliedState?: string,
): Promise<{ state: string; returnTo: string | null; mode: OAuthFlowMode }> {
  const { returnTo, mode } = readOAuthNavigation(request);
  if (suppliedState !== undefined && !OAUTH_STATE_PATTERN.test(suppliedState)) {
    throw new Error('OAuth state must be 32 hex characters');
  }
  const state = suppliedState ?? createOAuthState();
  const attempt = {
    provider: config.provider,
    state,
    userId: session.userId,
    orgId: session.orgId,
    returnTo,
    mode,
    extra: Object.fromEntries(
      Object.entries(extra).filter((entry): entry is [string, string] => Boolean(entry[1])),
    ),
  };
  const cookieStore = await cookies();
  cookieStore.set(
    oauthAttemptCookieName(config.provider, state),
    sealOAuthAttempt(attempt),
    OAUTH_COOKIE_OPTIONS,
  );
  return { state, returnTo, mode };
}

export interface OAuthCallbackSession {
  attemptId: string;
  clerkOrgId?: string;
  returnTo: string | null;
  mode: OAuthFlowMode;
  extra: Record<string, string | undefined>;
}

export type OAuthCallbackSessionResult =
  | { ok: true; session: OAuthCallbackSession }
  | {
      ok: false;
      analyticsContext: {
        attemptId?: string;
        clerkOrganizationId?: string;
      };
      navigation?: {
        mode: OAuthFlowMode;
        returnTo: string | null;
      };
    };

export async function validateOAuthCallbackSession(options: {
  extraCookieKeys?: readonly string[];
  logPrefix: string;
  provider: OAuthProvider;
  state: string | null;
}): Promise<OAuthCallbackSessionResult> {
  const validState = options.state && OAUTH_STATE_PATTERN.test(options.state)
    ? options.state
    : null;
  const cookieStore = await cookies();
  const cookieName = validState ? oauthAttemptCookieName(options.provider, validState) : null;
  const attempt = cookieName && validState
    ? unsealOAuthAttempt(cookieStore.get(cookieName)?.value, {
        provider: options.provider,
        state: validState,
      })
    : null;
  if (cookieName) cookieStore.delete(cookieName);

  if (!validState || !attempt) {
    logger.error(`[${options.logPrefix}] State mismatch — possible CSRF attempt`);
    return {
      ok: false,
      analyticsContext: { attemptId: validState ?? undefined },
    };
  }

  const { userId: currentUserId, orgId: currentOrgId } = await auth();
  const admin = await isOrgAdmin();
  if (
    !currentUserId
    || currentUserId !== attempt.userId
    || currentOrgId !== attempt.orgId
    || !admin
  ) {
    logger.error(
      {
        admin,
        currentOrgId,
        currentUserId,
        savedOrgId: attempt.orgId,
        savedUserId: attempt.userId,
      },
      `[${options.logPrefix}] Session authorization mismatch during OAuth callback`,
    );
    return {
      ok: false,
      analyticsContext: {
        attemptId: validState,
        clerkOrganizationId: attempt.orgId,
      },
      navigation: {
        mode: attempt.mode,
        returnTo: attempt.returnTo,
      },
    };
  }

  const extra: Record<string, string | undefined> = {};
  for (const key of options.extraCookieKeys ?? []) extra[key] = attempt.extra[key];

  return {
    ok: true,
    session: {
      attemptId: validState,
      clerkOrgId: attempt.orgId,
      returnTo: attempt.returnTo,
      mode: attempt.mode,
      extra,
    },
  };
}

function oauthAttemptCookieName(provider: OAuthProvider, state: string): string {
  return `${provider}_oauth_attempt_${state}`;
}
