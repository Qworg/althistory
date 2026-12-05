import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request, Response } from 'express';
import { extractApiKeyFromRequest, authenticate, requireAuth, AuthenticatedRequest } from './middleware';
import { ApiKey, type Permission } from '@/models/ApiKey';

describe('Authentication Middleware', () => {
  describe('extractApiKeyFromRequest', () => {
    it('extracts key from X-API-Key header', () => {
      const req = {
        get: vi.fn((header: string) => (header === 'X-API-Key' ? 'ak_my-api-key' : undefined)),
      } as unknown as Request;

      expect(extractApiKeyFromRequest(req)).toBe('ak_my-api-key');
    });

    it('extracts key from Authorization Bearer header', () => {
      const req = {
        get: vi.fn((header: string) => (header === 'Authorization' ? 'Bearer ak_bearer-key' : undefined)),
      } as unknown as Request;

      expect(extractApiKeyFromRequest(req)).toBe('ak_bearer-key');
    });

    it('extracts key from Authorization ApiKey header', () => {
      const req = {
        get: vi.fn((header: string) => (header === 'Authorization' ? 'ApiKey ak_apikey-key' : undefined)),
      } as unknown as Request;

      expect(extractApiKeyFromRequest(req)).toBe('ak_apikey-key');
    });

    it('extracts raw token from Authorization header', () => {
      const req = {
        get: vi.fn((header: string) => (header === 'Authorization' ? 'ak_raw-key' : undefined)),
      } as unknown as Request;

      expect(extractApiKeyFromRequest(req)).toBe('ak_raw-key');
    });

    it('prefers X-API-Key header over Authorization header', () => {
      const req = {
        get: vi.fn((header: string) => {
          if (header === 'X-API-Key') return 'ak_header-key';
          if (header === 'Authorization') return 'Bearer ak_bearer-key';
          return undefined;
        }),
      } as unknown as Request;

      expect(extractApiKeyFromRequest(req)).toBe('ak_header-key');
    });

    it.each([
      ['bearer ak_lower', 'ak_lower'],
      ['BEARER ak_upper', 'ak_upper'],
      ['Bearer\tak_tab', 'ak_tab'],
      ['apikey ak_apikey', 'ak_apikey'],
      ['Token ak_token', 'ak_token'],
      ['Bearer   ak_spaces  ', 'ak_spaces'],
    ])('reads the key from Authorization: %s, whatever the case or whitespace (#71)', (authorization, expected) => {
      const req = {
        get: vi.fn((header: string) => (header === 'Authorization' ? authorization : undefined)),
      } as unknown as Request;
      expect(extractApiKeyFromRequest(req)).toBe(expected);
    });

    it.each([
      'Basic dXNlcjpwYXNz',
      'digest username="x"',
      'Negotiate abc',
      'NTLM TlRMTVNTUAAB',
      'Basic',
      'Bearer',
      'bearer   ',
      'ntlm',
    ])('reads no key from a scheme that does not carry one: %s', (authorization) => {
      const req = {
        get: vi.fn((header: string) => (header === 'Authorization' ? authorization : undefined)),
      } as unknown as Request;
      expect(extractApiKeyFromRequest(req)).toBeUndefined();
    });

    it('returns an unknown scheme as presented, so it is checked and refused rather than ignored', () => {
      const req = {
        get: vi.fn((header: string) => (header === 'Authorization' ? 'Custom ak_whatever' : undefined)),
      } as unknown as Request;
      expect(extractApiKeyFromRequest(req)).toBe('Custom ak_whatever');
    });

    it('returns undefined when no auth headers are present', () => {
      const req = {
        get: vi.fn(() => undefined),
      } as unknown as Request;

      expect(extractApiKeyFromRequest(req)).toBeUndefined();
    });
  });

  describe('authenticate middleware', () => {
    let mockAuthService: {
      authenticate: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
      mockAuthService = {
        authenticate: vi.fn(),
      };
    });

    it('authenticates request with valid Bearer token', async () => {
      const mockKey = new ApiKey({
        name: 'Test Key',
        keyHash: 'hash',
        keyPrefix: 'ak_test12',
        permissions: ['read:graphs'] as Permission[],
      });

      mockAuthService.authenticate.mockResolvedValue({
        authenticated: true,
        apiKey: mockKey,
      });

      const req = {
        get: vi.fn((header: string) => (header === 'Authorization' ? 'Bearer ak_valid-key' : undefined)),
        container: { authService: mockAuthService },
        path: '/api/graphs',
        method: 'GET',
      } as unknown as AuthenticatedRequest;

      const res = {} as Response;
      const next = vi.fn();

      authenticate(req, res, next);

      // Await promise resolution inside authenticate
      await vi.waitFor(() => {
        expect(next).toHaveBeenCalled();
      });

      expect(req.isAuthenticated).toBe(true);
      expect(req.apiKey).toBe(mockKey);
    });

    it('does not verify the key again when the request is already authenticated', async () => {
      // The application mounts `authenticate` globally and the entity guard
      // mounts it a second time. A second hash of the same key buys nothing,
      // so an authenticated request passes straight through.
      const mockKey = new ApiKey({
        name: 'Already authenticated',
        keyHash: 'hash',
        keyPrefix: 'ak_already',
        permissions: ['read:events'] as Permission[],
      });

      const req = {
        get: vi.fn(() => 'ak_valid-key'),
        container: { authService: mockAuthService },
        path: '/api/events',
        method: 'GET',
        isAuthenticated: true,
        apiKey: mockKey,
      } as unknown as AuthenticatedRequest;

      const next = vi.fn();
      authenticate(req, {} as Response, next);

      expect(next).toHaveBeenCalled();
      expect(mockAuthService.authenticate).not.toHaveBeenCalled();
      expect(req.apiKey).toBe(mockKey);
    });

    it('does not verify a key again after it has failed once (#72)', async () => {
      // A forged key used to reach bcrypt twice: once in the global mount and
      // again in the router's, because only a success was remembered.
      mockAuthService.authenticate.mockResolvedValue({
        authenticated: false,
        error: 'Invalid or expired API key',
      });
      const req = {
        get: vi.fn((header: string) => (header === 'X-API-Key' ? 'ak_forged_key' : undefined)),
        container: { authService: mockAuthService },
        path: '/api/events',
        method: 'GET',
        ip: '203.0.113.1',
      } as unknown as AuthenticatedRequest;

      const first = vi.fn();
      authenticate(req, {} as Response, first);
      await vi.waitFor(() => expect(first).toHaveBeenCalled());

      const second = vi.fn();
      authenticate(req, {} as Response, second);
      expect(second).toHaveBeenCalled();

      expect(mockAuthService.authenticate).toHaveBeenCalledTimes(1);
      expect(mockAuthService.authenticate).toHaveBeenCalledWith('ak_forged_key', { client: '203.0.113.1' });
      expect(req.isAuthenticated).toBe(false);
    });

    it('answers 429 with Retry-After when the client has failed too often (#72)', async () => {
      mockAuthService.authenticate.mockResolvedValue({
        authenticated: false,
        error: 'Too many failed API key attempts',
        retryAfterSeconds: 42,
      });
      const req = {
        get: vi.fn((header: string) => (header === 'X-API-Key' ? 'ak_forged_key' : undefined)),
        container: { authService: mockAuthService },
        path: '/api/events',
        method: 'GET',
        ip: '203.0.113.2',
      } as unknown as AuthenticatedRequest;
      const res = {
        setHeader: vi.fn(),
        status: vi.fn().mockReturnThis(),
        json: vi.fn(),
      } as unknown as Response;
      const next = vi.fn();

      authenticate(req, res, next);
      await vi.waitFor(() => expect(res.json).toHaveBeenCalled());

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(429);
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '42');
    });

    describe('LOCAL_DEV_AUTH_BYPASS (#70)', () => {
      const saved = {
        env: process.env.NODE_ENV,
        bypass: process.env.LOCAL_DEV_AUTH_BYPASS,
        admin: process.env.ADMIN_API_KEY,
      };

      beforeEach(() => {
        process.env.NODE_ENV = 'development';
        process.env.LOCAL_DEV_AUTH_BYPASS = 'true';
        process.env.ADMIN_API_KEY = 'ak_bypass_admin_key';
        mockAuthService.authenticate.mockResolvedValue({ authenticated: false, error: 'not under test' });
      });

      afterEach(() => {
        process.env.NODE_ENV = saved.env;
        if (saved.bypass === undefined) delete process.env.LOCAL_DEV_AUTH_BYPASS;
        else process.env.LOCAL_DEV_AUTH_BYPASS = saved.bypass;
        if (saved.admin === undefined) delete process.env.ADMIN_API_KEY;
        else process.env.ADMIN_API_KEY = saved.admin;
      });

      function keylessRequest(secFetchSite?: string): AuthenticatedRequest {
        return {
          get: vi.fn((header: string) => (header === 'Sec-Fetch-Site' ? secFetchSite : undefined)),
          container: { authService: mockAuthService },
          path: '/api/keys',
          method: 'POST',
          ip: '127.0.0.1',
        } as unknown as AuthenticatedRequest;
      }

      it('stands in the admin key for a keyless same-site request', async () => {
        const next = vi.fn();
        authenticate(keylessRequest('same-origin'), {} as Response, next);
        await vi.waitFor(() => expect(next).toHaveBeenCalled());
        expect(mockAuthService.authenticate.mock.calls[0][0]).toBe('ak_bypass_admin_key');
      });

      it.each(['cross-site', 'same-site'])('does not stand in for a request a browser marks %s', (site) => {
        const req = keylessRequest(site);
        const next = vi.fn();
        authenticate(req, {} as Response, next);
        expect(next).toHaveBeenCalled();
        expect(mockAuthService.authenticate).not.toHaveBeenCalled();
        expect(req.isAuthenticated).toBe(false);
      });

      it('does not stand in for a write from a foreign Origin when the browser sends no Fetch Metadata', () => {
        const req = {
          get: vi.fn(
            (header: string) =>
              (({ Origin: 'http://evil.example', Host: '192.168.1.5:3000' }) as Record<string, string>)[header]
          ),
          container: { authService: mockAuthService },
          path: '/api/keys',
          method: 'POST',
          ip: '192.168.1.9',
        } as unknown as AuthenticatedRequest;
        const next = vi.fn();
        authenticate(req, {} as Response, next);
        expect(next).toHaveBeenCalled();
        expect(mockAuthService.authenticate).not.toHaveBeenCalled();
      });
    });

    it('leaves request unauthenticated when no headers are provided', () => {
      const req = {
        get: vi.fn(() => undefined),
        container: { authService: mockAuthService },
        path: '/api/graphs',
        method: 'GET',
      } as unknown as AuthenticatedRequest;

      const res = {} as Response;
      const next = vi.fn();

      authenticate(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(req.isAuthenticated).toBe(false);
      expect(req.apiKey).toBeUndefined();
      expect(mockAuthService.authenticate).not.toHaveBeenCalled();
    });
  });

  describe('requireAuth middleware', () => {
    it('calls next when request is authenticated with an apiKey', () => {
      const req = {
        isAuthenticated: true,
        apiKey: {} as ApiKey,
      } as AuthenticatedRequest;

      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn(),
      } as unknown as Response;

      const next = vi.fn();

      requireAuth(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it('returns 401 when request is not authenticated', () => {
      const req = {
        isAuthenticated: false,
        apiKey: undefined,
        path: '/api/graphs',
        get: () => undefined,
      } as unknown as AuthenticatedRequest;

      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn(),
      } as unknown as Response;

      const next = vi.fn();

      requireAuth(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({
            code: 'API_KEY_REQUIRED',
            message: 'API key is required',
          }),
        })
      );
    });

    it('tells a request whose key was refused that the key is invalid, not that one is required (#116)', () => {
      const req = {
        isAuthenticated: false,
        apiKey: undefined,
        path: '/api/graphs',
        requestId: 'req_1',
        get: (name: string) => (name.toLowerCase() === 'x-api-key' ? 'ak_revoked' : undefined),
      } as unknown as AuthenticatedRequest;
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn(),
      } as unknown as Response;

      const next = vi.fn();
      requireAuth(req, res, next);
      expect(next).not.toHaveBeenCalled();

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.objectContaining({
          code: 'KEY_INVALID',
          message: 'Invalid or expired API key',
          path: '/api/graphs',
          requestId: 'req_1',
        }),
      });
    });
  });
});
