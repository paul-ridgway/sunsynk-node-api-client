import axios, { AxiosInstance, AxiosRequestHeaders } from "axios";
import crypto from "crypto";
import { ApiError, AuthenticationError } from "./errors";
import { ApiResponse, CheckDeviceApiResponse, DayEnergyApiResponse, EventCountApiResponse, FlowApiResponse, GenerationUseApiResponse, GridRealtimeApiResponse, InverterCountApiResponse, InvertersApiResponse, MessagesCountApiResponse, NoticesApiResponse, PermissionsApiResponse, PlantApiResponse, PlantsApiResponse, RealtimeDataApiResponse, TokenApiResponse, TokenResponsePayload, UserApiResponse, WeatherApiResponse, WeatherStationProductApiResponse } from "./types";
import { DefaultRefreshTokenProvider, RefreshTokenProvider } from "./RefreshTokenProvider";

/** The token endpoint turned the refresh token down, as opposed to the refresh merely failing. */
class RefreshTokenRejectedError extends AuthenticationError {}

export class Client {

  private readonly _lan: string = 'en';
  private readonly _client: AxiosInstance;
  private _accessToken: string | undefined;
  private _accessTokenExpiresAt: Date | undefined;
  private _username: string | undefined;
  private _password: string | undefined;
  private _refreshTokenProvider: RefreshTokenProvider;
  private _expiryBufferMs: number = Client.MAX_EXPIRY_BUFFER_MS;
  private _tokenUpdate: Promise<void> | undefined;

  private static readonly MAX_EXPIRY_BUFFER_MS = 60 * 1000;

    constructor(username?: string, password?: string, refreshTokenProvider: RefreshTokenProvider = new DefaultRefreshTokenProvider(),
    private readonly _baseUrl: string = 'https://api.sunsynk.net/', private readonly _clientId: string = "csp-web") {

    this._username = username;
    this._password = password;
    this._refreshTokenProvider = refreshTokenProvider;

    this._client = axios.create({
      baseURL: this.authBaseUrl,
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Content-Type': 'application/json',
      },
    });

    this._client.interceptors.request.use(async (config) => {
      config.headers = (config.headers || {}) as AxiosRequestHeaders;

      // Auth endpoints are called with the global axios instance, so everything sent here needs a token.
      const needsRefresh = !this._accessToken || this.isTokenExpired();
      if (needsRefresh) {
        if (this._accessToken && this.isTokenExpired()) {
          console.log('[Sunsynk Client] Access token expired, refreshing...');
        } else {
          console.log('[Sunsynk Client] No access token, obtaining new token...');
        }
        await this.updateTokens();
      }
      config.headers['Authorization'] = `Bearer ${this._accessToken}`;
      return config;
    });

    this._client.interceptors.response.use(async (response) => response, async (error) => {
      if (error) {
        const url = error.config?.url || 'unknown';
        console.error(`[Sunsynk Client] API Error on ${url}:`, error.message, error.response?.status, JSON.stringify(error.response?.data, null, 2));
        const config = error.config;
        // Retry a 401 once per request. Authentication failures never get here with a
        // response attached (they are AuthenticationErrors), so this only replays API calls.
        if (error.response?.status === 401 && config && !config._sunsynkRetried) {
          config._sunsynkRetried = true;
          console.log('[Sunsynk Client] Received 401 Unauthorized, attempting token refresh...');
          // If another call already replaced the token this request was sent with, just retry with the new one.
          const sentAuthorization = config.headers?.['Authorization'];
          if (!this._accessToken || sentAuthorization === `Bearer ${this._accessToken}`) {
            await this.updateTokens();
          }
          return await this._client(config);
        }
      }
      return Promise.reject(error);
    });
  }

  setRefreshTokenProvider(refreshTokenProvider: RefreshTokenProvider) {
    this._refreshTokenProvider = refreshTokenProvider;
  }

  setCredentials(username: string, password: string) {
    this._username = username;
    this._password = password;
  }

  private isTokenExpired(): boolean {
    if (!this._accessTokenExpiresAt) {
      return true;
    }
    // Consider the token expired shortly before its actual expiry to avoid edge cases
    const isExpired = Date.now() >= (this._accessTokenExpiresAt.getTime() - this._expiryBufferMs);
    if (isExpired) {
      console.log(`[Sunsynk Client] Token expired at ${this._accessTokenExpiresAt.toISOString()}`);
    }
    return isExpired;
  }

  async getUser() {
    return this.unwrap(await this._client.get<UserApiResponse>(`/api/v1/user?lan=${this._lan}`));
  }

  async getPlants(page: number = 1, limit: number = 10) {
    return this.unwrap(await this._client.get<PlantsApiResponse>(`/api/v1/plants?page=${page}&limit=${limit}`));
  }

  async getFlow(plantId: number, date: Date) {
    return this.unwrap(await this._client.get<FlowApiResponse>(`/api/v1/plant/energy/${plantId}/flow?date=${date.toISOString().split('T')[0]}`));
  }

  async getDetailedFlow(inverterId: number) {
    return this.unwrap(await this._client.get<FlowApiResponse>(`/api/v1/inverter/${inverterId}/flow`));
  }

  async getPermissions() {
    return this.unwrap(await this._client.get<PermissionsApiResponse>(`/api/v1/permission?lan=${this._lan}`));
  }

  async getEventCount(plantId: number) {
    return this.unwrap(await this._client.get<EventCountApiResponse>(`/api/v1/plant/${plantId}/eventCount`));
  }

  async getInverterCount(plantId: number) {
    return this.unwrap(await this._client.get<InverterCountApiResponse>(`/api/v1/plant/${plantId}/inverterCount`));
  }

  async getInverters(plantId: number, page: number = 1, limit: number = 10, status: number = -1, sn: string = '', type: number = -2) {
    return this.unwrap(await this._client.get<InvertersApiResponse>(`/api/v1/plant/${plantId}/inverters?page=${page}&limit=${limit}&status=${status}&sn=${encodeURIComponent(sn)}&id=${plantId}&type=${type}`));
  }

  async getWeatherStationProduct(plantId: number) {
    return this.unwrap(await this._client.get<WeatherStationProductApiResponse>(`/api/v1/getWeatherStationProduct?stationId=${plantId}`));
  }

  async getMessagesCount() {
    return this.unwrap(await this._client.get<MessagesCountApiResponse>(`/api/v1/message/count`));
  }

  async getCheckDevice(plantId: number) {
    return this.unwrap(await this._client.get<CheckDeviceApiResponse>(`/api/v1/plant/${plantId}/check/device?stationId=${plantId}`));
  }

  async getGridRealtime(inverterSn: string) {
    return this.unwrap(await this._client.get<GridRealtimeApiResponse>(`/api/v1/inverter/grid/${this.encodePathSegment(inverterSn)}/realtime?sn=${encodeURIComponent(inverterSn)}`));
  }

  async getRealtimeData(plantId: number) {
    return this.unwrap(await this._client.get<RealtimeDataApiResponse>(`/api/v1/plant/${plantId}/realtime?id=${plantId}`));
  }

  async getPlant(plantId: number) {
    return this.unwrap(await this._client.get<PlantApiResponse>(`/api/v1/plant/${plantId}?lan=${this._lan}&id=${plantId}`));
  }

  async getGenerationUse(plantId: number) {
    return this.unwrap(await this._client.get<GenerationUseApiResponse>(`/api/v1/plant/energy/${plantId}/generation/use`));
  }

  async getWeather(date: Date, lat: number, lon: number) {
    return this.unwrap(await this._client.get<WeatherApiResponse>(`/api/v1/weather?lan=${this._lan}&date=${date.toISOString().split('T')[0]}&lonLat=${lat},${lon}`));
  }

  async getNotices(date: Date, scope: number) {
    return this.unwrap(await this._client.get<NoticesApiResponse>(`/api/v1/ss/notices/view?date=${date.toISOString().split('T')[0]}&scope=${scope}`));
  }

  async getEnergyByDay(plantId: number, date: Date) {
    return this.unwrap(await this._client.get<DayEnergyApiResponse>(`/api/v1/plant/energy/${plantId}/day?lan=${this._lan}&date=${date.toISOString().split('T')[0]}&id=${plantId}`));
  }


  /** Throws on an API-level failure (`success: false`), otherwise returns the payload. */
  private unwrap<T>(response: { data: ApiResponse<T> }): T {
    const body = response.data;
    if (body === null || body === undefined) {
      throw new ApiError('Empty response');
    }
    if (body.success === false) {
      throw new ApiError(body.msg || 'Request failed', body.code);
    }
    return body.data;
  }

  /**
   * Encodes a caller-supplied value for use as one path segment. "." and ".." are refused:
   * URL parsing collapses them (even percent-encoded), which would address a different resource.
   */
  private encodePathSegment(value: string): string {
    if (value === '.' || value === '..') {
      throw new TypeError(`Invalid path value: "${value}"`);
    }
    return encodeURIComponent(value);
  }

  /** Base URL without trailing slashes, shared by the data calls and the auth calls. */
  private get authBaseUrl(): string {
    return this._baseUrl.replace(/\/+$/, '');
  }

  private static readonly AUTH_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Content-Type': 'application/json',
  };

  private async getPublicKey(): Promise<string> {
    const nonce = Date.now();
    const source = 'sunsynk';

    // Sign algorithm from SPA JS: MD5(`nonce=${nonce}&source=${source}POWER_VIEW`)
    // The constant "POWER_VIEW" is appended to the query string
    const signString = `nonce=${nonce}&source=${source}POWER_VIEW`;
    const sign = crypto.createHash('md5').update(signString).digest('hex');

    let body: { data?: unknown; msg?: string; code?: number; success?: boolean } | undefined;
    try {
      body = (await axios.get(`${this.authBaseUrl}/anonymous/publicKey`, {
        params: {
          source: source,
          nonce: nonce,
          sign: sign,
        },
      })).data;
    } catch (error: any) {
      if (error.response) {
        const errorData = error.response.data;
        throw new AuthenticationError(
          errorData?.msg || error.message || "Failed to fetch public key",
          errorData?.code ?? error.response.status,
          error.response.status
        );
      }
      throw error;
    }

    const publicKey = body?.data;
    if (typeof publicKey !== 'string' || !publicKey) {
      throw new AuthenticationError(
        (body?.success === false && body.msg) || "Public key missing from response",
        body?.success === false ? body.code : undefined
      );
    }
    return publicKey;
  }

  private encryptPassword(publicKey: string, password: string): string {
    const publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${publicKey}\n-----END PUBLIC KEY-----`;
    const buffer = Buffer.from(password, 'utf8');
    try {
      const encrypted = crypto.publicEncrypt(
        {
          key: publicKeyPem,
          padding: crypto.constants.RSA_PKCS1_PADDING,
        },
        buffer
      );
      return encrypted.toString('base64');
    } catch (error: any) {
      throw new AuthenticationError(`Unable to encrypt password: ${error.message}`);
    }
  }

  /** Runs one token update at a time; concurrent callers share the same attempt. */
  private updateTokens(): Promise<void> {
    if (!this._tokenUpdate) {
      const update = this.doUpdateTokens();
      const clear = () => {
        if (this._tokenUpdate === update) {
          this._tokenUpdate = undefined;
        }
      };
      update.then(clear, clear);
      this._tokenUpdate = update;
    }
    return this._tokenUpdate;
  }

  private async doUpdateTokens(): Promise<void> {
    const refreshToken = this._refreshTokenProvider.getRefreshToken();

    // The refresh grant needs the username, so without one go straight to credentials.
    if (refreshToken && this._username) {
      console.log('[Sunsynk Client] Attempting token refresh with refresh token...');
      try {
        await this.getTokenWithRefreshToken(this._username, refreshToken);
        console.log('[Sunsynk Client] Successfully refreshed token using refresh token');
        return;
      } catch (error: any) {
        console.error('[Sunsynk Client] Failed to refresh token with refresh token:', error.message);
        // Only discard the refresh token when the token endpoint turned it down; other
        // failures (network, 5xx, rate limiting, key fetch) say nothing about its validity.
        if (error instanceof RefreshTokenRejectedError) {
          this._refreshTokenProvider.setRefreshToken('');
        }
        if (!this._password) {
          throw error;
        }
        console.log('[Sunsynk Client] Falling back to credential-based authentication...');
      }
    }

    console.log('[Sunsynk Client] Attempting authentication with credentials...');
    await this.getTokenWithCredentials();
    console.log('[Sunsynk Client] Successfully authenticated with credentials');
  }

  private signTokenRequest(publicKey: string, nonce: number, source: string): string {
    // Sign algorithm from SPA JS reverse-engineering:
    // sign = MD5(`nonce=${nonce}&source=${source}${first10charsOfPublicKey}`)
    const signString = `nonce=${nonce}&source=${source}${publicKey.substring(0, 10)}`;
    return crypto.createHash('md5').update(signString).digest('hex');
  }

  private storeTokens(payload: TokenResponsePayload | undefined): TokenResponsePayload {
    if (!payload || typeof payload.access_token !== 'string' || !payload.access_token
      || typeof payload.expires_in !== 'number' || !isFinite(payload.expires_in)) {
      throw new AuthenticationError("Malformed token response");
    }

    this._accessToken = payload.access_token;
    // Keep the current refresh token if the response does not carry a new one.
    if (typeof payload.refresh_token === 'string' && payload.refresh_token) {
      this._refreshTokenProvider.setRefreshToken(payload.refresh_token);
    }

    // Calculate token expiration time. Short-lived tokens get a proportionally smaller
    // buffer so that they are not treated as expired the moment they are issued.
    const expiresInMs = payload.expires_in * 1000;
    this._accessTokenExpiresAt = new Date(Date.now() + expiresInMs);
    this._expiryBufferMs = Math.min(Client.MAX_EXPIRY_BUFFER_MS, Math.max(0, expiresInMs / 2));
    return payload;
  }

  private async getTokenWithCredentials(): Promise<void> {
    if (!this._username || !this._password) {
      throw new AuthenticationError("No credentials set");
    }

    // Fetch public key for password encryption
    const publicKey = await this.getPublicKey();
    const encryptedPassword = this.encryptPassword(publicKey, this._password);

    try {
      const nonce = Date.now();
      const source = 'sunsynk';

      // Exact field order matching SPA captured request
      const requestBody = {
        sign: this.signTokenRequest(publicKey, nonce, source),
        nonce: nonce,
        username: this._username,
        password: encryptedPassword,
        grant_type: "password",
        client_id: this._clientId,
        source: source,
      };

      const resp = await axios.post<TokenApiResponse>(`${this.authBaseUrl}/oauth/token/new`, requestBody, {
        headers: Client.AUTH_HEADERS,
      });

      if (!resp.data || !resp.data.success || resp.data.msg !== "Success") {
        throw new AuthenticationError(resp.data?.msg || "Authentication failed", resp.data?.code);
      }

      const tokens = this.storeTokens(resp.data.data);
      console.log(`[Sunsynk Client] New access token obtained, expires in ${tokens.expires_in}s at ${this._accessTokenExpiresAt!.toISOString()}`);
    } catch (error: any) {
      if (error.response) {
        // Server responded with error status
        const errorData = error.response.data;
        throw new AuthenticationError(
          errorData?.msg || error.message || "Authentication failed",
          errorData?.code ?? error.response.status,
          error.response.status
        );
      }
      throw error;
    }
  }

  private async getTokenWithRefreshToken(username: string, refreshToken: string): Promise<void> {
    try {
      // Same endpoint and signing as password grant (SPA uses /oauth/token/new; /oauth/token returns 404).
      const publicKey = await this.getPublicKey();
      const nonce = Date.now();
      const source = 'sunsynk';

      const requestBody = {
        sign: this.signTokenRequest(publicKey, nonce, source),
        nonce: nonce,
        username: username,
        grant_type: "refresh_token" as const,
        refresh_token: refreshToken,
        client_id: this._clientId,
        source: source,
      };

      const resp = await axios.post<TokenApiResponse>(`${this.authBaseUrl}/oauth/token/new`, requestBody, {
        headers: Client.AUTH_HEADERS,
      });

      if (!resp.data) {
        throw new AuthenticationError('Token refresh failed');
      }
      if (!resp.data.success || resp.data.msg !== "Success") {
        const errorMsg = resp.data.msg || 'Token refresh failed';
        console.error(`[Sunsynk Client] Token refresh failed: ${errorMsg} (code: ${resp.data.code})`);
        throw new RefreshTokenRejectedError(errorMsg, resp.data.code);
      }

      const tokens = this.storeTokens(resp.data.data);
      console.log(`[Sunsynk Client] Token refreshed successfully, expires in ${tokens.expires_in}s at ${this._accessTokenExpiresAt!.toISOString()}`);
    } catch (error: any) {
      if (error.response) {
        // Server responded with error status
        const errorData = error.response.data;
        const errorMsg = errorData?.msg || error.message || "Token refresh failed";
        console.error(`[Sunsynk Client] Token refresh HTTP error: ${errorMsg} (status: ${error.response.status})`);
        // 4xx means the grant was refused, except for timeouts and rate limiting.
        const status: number = error.response.status;
        const rejected = status >= 400 && status < 500 && status !== 408 && status !== 429;
        throw new (rejected ? RefreshTokenRejectedError : AuthenticationError)(errorMsg, errorData?.code ?? status, status);
      }
      if (!(error instanceof AuthenticationError)) {
        // Network or other error
        console.error(`[Sunsynk Client] Token refresh network error: ${error.message}`);
      }
      throw error;
    }
  }
}
