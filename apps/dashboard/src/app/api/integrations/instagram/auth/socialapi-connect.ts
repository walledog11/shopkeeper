import {
  createSocialApiClient,
  type SocialApiError,
} from '@shopkeeper/integrations/socialapi';
import { getDashboardAppUrl } from '@/lib/env';
import type { OAuthErrorCode } from '@/lib/integrations/oauth-contract';
import logger from '@/lib/server/logger';
import { getSocialApiConnectConfig } from '@/lib/socialapi/config';
import {
  createOAuthSessionCookies,
  createOAuthState,
  readOAuthNavigation,
  type AuthenticatedOAuthSession,
} from '@/app/api/integrations/_lib/oauth-session';
import { oauthCompleteResponse, oauthPageRedirect } from '@/app/api/integrations/_lib/oauth-callback';
import { findWorkspaceSocialApiBrandId } from '@/app/api/integrations/_lib/socialapi-connection';

const SOCIALAPI_CALLBACK_PATH = '/api/integrations/instagram/socialapi/callback';

/**
 * Fixed, so it can be registered with SocialAPI, whose redirect allowlist
 * compares query strings too. Our attempt state rides SocialAPI's `state`
 * instead, which it returns unchanged on the redirect.
 */
function socialApiRedirectUri(appUrl: string): string {
  return `${appUrl}${SOCIALAPI_CALLBACK_PATH}`;
}

/** Names the step and SocialAPI's own error code, never the request or its secrets. */
export function logSocialApiError(step: string, error: SocialApiError): void {
  logger.error(
    {
      category: error.category,
      code: error.code,
      httpStatus: error.httpStatus,
      providerMessage: error.message.slice(0, 500),
      requestId: error.requestId,
      step,
    },
    `[SocialAPI OAuth] ${step} failed`,
  );
}

/** Closes the popup onto the card's error message instead of leaving raw JSON in it. */
function connectFailure(request: Request, error: OAuthErrorCode): Response {
  const { mode, returnTo } = readOAuthNavigation(request);
  return oauthCompleteResponse(getDashboardAppUrl(), {
    outcome: { status: 'failed', provider: 'instagram', error },
    mode,
    returnTo,
  });
}

export async function startSocialApiInstagramConnect(
  request: Request,
  session: AuthenticatedOAuthSession,
): Promise<Response> {
  const socialApi = getSocialApiConnectConfig();
  if (!socialApi) return connectFailure(request, 'instagram_not_available');

  // A reconnect goes back into the workspace's own brand. A first connect names
  // none and SocialAPI creates one: a brand holds a single Instagram account, so
  // every workspace needs its own.
  const brandId = await findWorkspaceSocialApiBrandId(session.orgId);
  const attemptState = createOAuthState();
  const connect = await createSocialApiClient({
    apiKey: socialApi.apiKey,
    baseUrl: socialApi.baseUrl,
  }).beginInstagramConnect({
    ...(brandId ? { brandId } : {}),
    redirectUri: socialApiRedirectUri(getDashboardAppUrl()),
    state: attemptState,
  });

  if (!connect.ok) {
    logSocialApiError('Connect initiation', connect.error);
    const transient = connect.error.category === 'transient_provider_failure'
      || connect.error.category === 'rate_limit';
    return connectFailure(request, transient ? 'provider_unavailable' : 'server_error');
  }

  // The attempt cookie is written only once the provider has an authorization
  // URL waiting for it, so a vendor outage leaves no half-started attempt.
  await createOAuthSessionCookies(request, { provider: 'instagram' }, session, {}, attemptState);

  logger.info(
    { organizationId: session.orgId, reconnect: Boolean(brandId) },
    '[SocialAPI OAuth] Authorization request prepared',
  );

  // The popup submits this route as POST; the provider's authorize page must be
  // opened with GET, so the redirect must not preserve the method.
  return oauthPageRedirect(connect.data.authUrl);
}
