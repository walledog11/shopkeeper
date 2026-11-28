import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getInstagramAccount, persist } = vi.hoisted(() => ({
  getInstagramAccount: vi.fn(),
  persist: vi.fn(),
}));

vi.mock('@shopkeeper/integrations/socialapi', () => ({
  createSocialApiClient: () => ({ getInstagramAccount }),
  SOCIALAPI_PRODUCTION_BASE_URL: 'https://api.social-api.ai/v1',
}));

vi.mock('@/app/api/integrations/_lib/socialapi-connection', () => ({
  findWorkspaceSocialApiBrandId: vi.fn(),
  persistSocialApiConnection: persist,
}));

import { InstagramAccountInUseError } from '@/app/api/integrations/_lib/instagram-connection';
import { completeSocialApiOAuth, socialApiCallbackError } from './complete-socialapi-oauth';

function input(overrides: Partial<Parameters<typeof completeSocialApiOAuth>[0]> = {}) {
  return {
    accountId: 'acc_1',
    brandId: 'brand_1',
    organizationId: 'db-org-id',
    status: 'success',
    ...overrides,
  };
}

describe('completeSocialApiOAuth', () => {
  beforeEach(() => {
    vi.stubEnv('SOCIALAPI_API_KEY', 'sapi-key');
    getInstagramAccount.mockResolvedValue({
      ok: true,
      data: {
        id: 'acc_1',
        brandId: 'brand_1',
        platform: 'instagram',
        username: 'merchant',
        name: 'Merchant',
        status: 'active',
        reconnectReason: null,
      },
      httpStatus: 200,
      requestId: null,
    });
    persist.mockResolvedValue({
      integration: { id: 'integration-1' },
      replacedIntegrationId: null,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it('reads the reported account back from its brand and persists it', async () => {
    const result = await completeSocialApiOAuth(input());

    expect(result).toEqual({ ok: true, integrationId: 'integration-1' });
    expect(getInstagramAccount).toHaveBeenCalledWith({ accountId: 'acc_1', brandId: 'brand_1' });
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({
      brandId: 'brand_1',
      organizationId: 'db-org-id',
      providerAccountId: 'acc_1',
      username: 'merchant',
    }));
  });

  it('rejects a redirect that does not report a connected account', async () => {
    const result = await completeSocialApiOAuth(input({ status: 'selection_required' }));

    expect(result).toEqual({
      ok: false,
      error: 'invalid_callback',
      failureCategory: 'validation_failed',
    });
    expect(getInstagramAccount).not.toHaveBeenCalled();
  });

  it('rejects a callback once SocialAPI is no longer configured', async () => {
    vi.stubEnv('SOCIALAPI_API_KEY', '');

    const result = await completeSocialApiOAuth(input());

    expect(result).toEqual({
      ok: false,
      error: 'instagram_not_available',
      failureCategory: 'validation_failed',
    });
    expect(getInstagramAccount).not.toHaveBeenCalled();
  });

  // Persisting an account the vendor already wants reconnected would finish the
  // OAuth flow and then deliver nothing — the exact failure this transport exists
  // to avoid.
  it('refuses an account that is not ready to receive DMs', async () => {
    getInstagramAccount.mockResolvedValue({
      ok: true,
      data: {
        id: 'acc_1',
        brandId: 'brand_1',
        platform: 'instagram',
        username: 'merchant',
        name: null,
        status: 'active',
        reconnectReason: 'token_expired',
      },
      httpStatus: 200,
      requestId: null,
    });

    const result = await completeSocialApiOAuth(input());

    expect(result).toEqual({
      ok: false,
      error: 'instagram_account_not_ready',
      failureCategory: 'validation_failed',
    });
    expect(persist).not.toHaveBeenCalled();
  });

  it('refuses an account that is not in the brand the redirect named', async () => {
    getInstagramAccount.mockResolvedValue({
      ok: false,
      error: {
        category: 'validation',
        httpStatus: 200,
        code: null,
        message: 'SocialAPI Instagram account was not found for the assigned brand',
        requestId: null,
      },
    });

    const result = await completeSocialApiOAuth(input());

    expect(result).toEqual({
      ok: false,
      error: 'invalid_callback',
      failureCategory: 'validation_failed',
    });
    expect(persist).not.toHaveBeenCalled();
  });

  it('reports an account another workspace already holds', async () => {
    persist.mockRejectedValue(new InstagramAccountInUseError());

    const result = await completeSocialApiOAuth(input());

    expect(result).toEqual({
      ok: false,
      error: 'instagram_account_in_use',
      failureCategory: 'validation_failed',
    });
  });
});

describe('socialApiCallbackError', () => {
  it('keeps a cancellation a cancellation and names a different account', () => {
    expect(socialApiCallbackError('access_denied')).toBe('access_denied');
    expect(socialApiCallbackError('account.already_linked')).toBe('instagram_account_already_linked');
    expect(socialApiCallbackError('billing.brands_limit')).toBe('server_error');
  });
});
