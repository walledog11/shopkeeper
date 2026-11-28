import type { IntegrationFailureCategory } from '@shopkeeper/analytics';
import {
  createSocialApiClient,
  type SocialApiError,
} from '@shopkeeper/integrations/socialapi';
import logger from '@/lib/server/logger';
import { getSocialApiConnectConfig } from '@/lib/socialapi/config';
import type { OAuthCallbackCompletionResult } from '@/app/api/integrations/_lib/oauth-callback-runner';
import { InstagramAccountInUseError } from '@/app/api/integrations/_lib/instagram-connection';
import { persistSocialApiConnection } from '@/app/api/integrations/_lib/socialapi-connection';
import { logSocialApiError } from '@/app/api/integrations/instagram/auth/socialapi-connect';

export type SocialApiOAuthError =
  | 'instagram_account_already_linked'
  | 'instagram_account_in_use'
  | 'instagram_account_not_ready'
  | 'instagram_not_available'
  | 'invalid_callback'
  | 'provider_unavailable'
  | 'server_error'
  | 'state_mismatch';

export type CompleteSocialApiOAuthResult = OAuthCallbackCompletionResult<SocialApiOAuthError>;

export interface CompleteSocialApiOAuthInput {
  accountId: string;
  brandId: string | null;
  organizationId: string;
  status: string | null;
}

function failure(
  error: SocialApiOAuthError,
  failureCategory: IntegrationFailureCategory,
): CompleteSocialApiOAuthResult {
  return { ok: false, error, failureCategory };
}

function providerFailureCategory(error: SocialApiError): IntegrationFailureCategory {
  if (error.category === 'rate_limit') return 'rate_limited';
  if (error.category === 'transient_provider_failure') return 'provider_unavailable';
  if (error.category === 'authentication' || error.category === 'permission') {
    return 'invalid_credentials';
  }
  return 'validation_failed';
}

/** SocialAPI reports a failed connect as `error=<code>` on the redirect. */
export function socialApiCallbackError(error: string): SocialApiOAuthError | 'access_denied' {
  switch (error) {
    case 'access_denied':
      return 'access_denied';
    case 'account.already_linked':
      return 'instagram_account_already_linked';
    case 'exchange_failed':
    case 'internal_error':
      return 'provider_unavailable';
    default:
      return 'server_error';
  }
}

export async function completeSocialApiOAuth(
  input: CompleteSocialApiOAuthInput,
): Promise<CompleteSocialApiOAuthResult> {
  const socialApi = getSocialApiConnectConfig();
  if (!socialApi) {
    logger.error('[SocialAPI OAuth] Callback while SocialAPI is not configured');
    return failure('instagram_not_available', 'validation_failed');
  }

  // SocialAPI finishes the Instagram authorization itself and redirects with the
  // account it connected. Those parameters are a claim, not proof: the account is
  // read back from our own SocialAPI workspace, in the brand the redirect names,
  // before anything is stored.
  if (input.status !== 'success' || !input.brandId) {
    logger.error(
      { brandPresent: Boolean(input.brandId), status: input.status },
      '[SocialAPI OAuth] Callback did not report a connected account',
    );
    return failure('invalid_callback', 'validation_failed');
  }

  const account = await createSocialApiClient({
    apiKey: socialApi.apiKey,
    baseUrl: socialApi.baseUrl,
  }).getInstagramAccount({ accountId: input.accountId, brandId: input.brandId });
  if (!account.ok) {
    logSocialApiError('Account verification', account.error);
    return account.error.category === 'validation'
      ? failure('invalid_callback', 'validation_failed')
      : failure('provider_unavailable', providerFailureCategory(account.error));
  }

  // A connected account that is already asking to be reconnected cannot carry
  // DMs. Refusing here is what keeps a merchant from finishing an OAuth flow
  // and then receiving nothing — the failure this transport exists to avoid.
  if (account.data.status !== 'active' || account.data.reconnectReason !== null) {
    logger.error(
      { reconnectReason: account.data.reconnectReason, status: account.data.status },
      '[SocialAPI OAuth] Connected account is not ready to receive DMs',
    );
    return failure('instagram_account_not_ready', 'validation_failed');
  }

  let persisted;
  try {
    persisted = await persistSocialApiConnection({
      brandId: input.brandId,
      connectedAt: new Date(),
      organizationId: input.organizationId,
      providerAccountId: account.data.id,
      username: account.data.username,
    });
  } catch (error) {
    if (error instanceof InstagramAccountInUseError) {
      return failure('instagram_account_in_use', 'validation_failed');
    }
    throw error;
  }

  logger.info(
    {
      integrationId: persisted.integration.id,
      organizationId: input.organizationId,
      replacedIntegrationId: persisted.replacedIntegrationId,
      username: account.data.username,
    },
    '[SocialAPI OAuth] SocialAPI Instagram integration is ready',
  );

  return { ok: true, integrationId: persisted.integration.id };
}
