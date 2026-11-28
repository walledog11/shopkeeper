import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { beginInstagramConnect, createSessionCookies, createState, findBrand } = vi.hoisted(() => ({
  beginInstagramConnect: vi.fn(),
  createSessionCookies: vi.fn(),
  createState: vi.fn(),
  findBrand: vi.fn(),
}));

vi.mock('@shopkeeper/integrations/socialapi', () => ({
  createSocialApiClient: () => ({ beginInstagramConnect }),
  SOCIALAPI_PRODUCTION_BASE_URL: 'https://api.social-api.ai/v1',
}));

vi.mock('@/app/api/integrations/_lib/oauth-session', () => ({
  createOAuthSessionCookies: createSessionCookies,
  createOAuthState: createState,
  readOAuthNavigation: () => ({ mode: 'popup', returnTo: null }),
}));

vi.mock('@/app/api/integrations/_lib/socialapi-connection', () => ({
  findWorkspaceSocialApiBrandId: findBrand,
}));

import { startSocialApiInstagramConnect } from './socialapi-connect';

const SESSION = { orgId: 'org_1', userId: 'user_1' };
const ATTEMPT = 'a'.repeat(32);
const CALLBACK = 'https://app.example.com/api/integrations/instagram/socialapi/callback';

function request() {
  return new Request('http://localhost/api/integrations/instagram/auth?mode=popup', { method: 'POST' });
}

describe('startSocialApiInstagramConnect', () => {
  beforeEach(() => {
    vi.stubEnv('APP_URL', 'https://app.example.com');
    vi.stubEnv('SOCIALAPI_API_KEY', 'sapi-key');
    createState.mockReturnValue(ATTEMPT);
    findBrand.mockResolvedValue(null);
    createSessionCookies.mockResolvedValue({ state: ATTEMPT, returnTo: null, mode: 'popup' });
    beginInstagramConnect.mockResolvedValue({
      ok: true,
      data: { authUrl: 'https://www.instagram.com/oauth/authorize?x=1', state: 'provider-state' },
      httpStatus: 202,
      requestId: null,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  // A brand holds one Instagram account, so a first connect names none and
  // SocialAPI creates the workspace's own. Our attempt rides SocialAPI's `state`,
  // leaving the redirect URI fixed so it can be registered with the vendor.
  it('starts a first connect in a new brand with our state and a fixed redirect URI', async () => {
    const response = await startSocialApiInstagramConnect(request(), SESSION);

    // The popup starts the flow with POST; the provider's consent page must be
    // opened with GET, so the redirect must not preserve the method.
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('https://www.instagram.com/oauth/authorize?x=1');
    expect(beginInstagramConnect).toHaveBeenCalledWith({ redirectUri: CALLBACK, state: ATTEMPT });
    expect(createSessionCookies).toHaveBeenCalledWith(
      expect.anything(),
      { provider: 'instagram' },
      SESSION,
      {},
      ATTEMPT,
    );
  });

  it('reconnects into the brand the workspace already holds', async () => {
    findBrand.mockResolvedValue('brand_existing');

    await startSocialApiInstagramConnect(request(), SESSION);

    expect(findBrand).toHaveBeenCalledWith('org_1');
    expect(beginInstagramConnect).toHaveBeenCalledWith({
      brandId: 'brand_existing',
      redirectUri: CALLBACK,
      state: ATTEMPT,
    });
  });

  it('closes the popup with a message when SocialAPI is not configured', async () => {
    vi.stubEnv('SOCIALAPI_API_KEY', '');
    const response = await startSocialApiInstagramConnect(request(), SESSION);

    expect(response.status).toBe(303);
    expect(new URL(response.headers.get('location')!).searchParams.get('error')).toBe('instagram_not_available');
    expect(beginInstagramConnect).not.toHaveBeenCalled();
  });

  // A vendor outage must not leave a sealed attempt behind, and the popup must
  // land on the card's message rather than raw JSON.
  it('writes no attempt cookie and closes the popup when the provider cannot start the flow', async () => {
    beginInstagramConnect.mockResolvedValue({
      ok: false,
      error: {
        category: 'transient_provider_failure',
        httpStatus: 503,
        code: null,
        message: 'unavailable',
        requestId: null,
      },
    });

    const response = await startSocialApiInstagramConnect(request(), SESSION);

    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location')!);
    expect(location.pathname).toBe('/dashboard/integrations/oauth/complete');
    expect(location.searchParams.get('error')).toBe('provider_unavailable');
    expect(location.searchParams.get('mode')).toBe('popup');
    expect(createSessionCookies).not.toHaveBeenCalled();
  });
});
