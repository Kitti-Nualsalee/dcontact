import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
  type CanActivate,
  type ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  toVerifiedServiceIdentity,
  toVerifiedWorkspaceIdentity,
  type OidcAccessTokenVerifier,
  type TenantLifecycleGate,
  type VerifiedOidcClaims,
  type VerifiedServiceIdentity,
  type VerifiedWorkspaceIdentity,
} from '@d-contact/workspace-session';

export const OIDC_ACCESS_TOKEN_VERIFIER = Symbol('OIDC_ACCESS_TOKEN_VERIFIER');
export const GATEWAY_DIAGNOSTICS = Symbol('GATEWAY_DIAGNOSTICS');
/** A1.8a (#447): the tenant must be ACTIVE before entering the tenant API (#393) — required so it does not fail open when wiring is forgotten */
export const TENANT_LIFECYCLE = Symbol('TENANT_LIFECYCLE');
const GATEWAY_ROLES = Symbol('GATEWAY_ROLES');
const GATEWAY_PUBLIC = Symbol('GATEWAY_PUBLIC');
const GATEWAY_SERVICE_ROLES = Symbol('GATEWAY_SERVICE_ROLES');
const GATEWAY_SERVICE_SCOPES = Symbol('GATEWAY_SERVICE_SCOPES');

export interface AuthenticatedGatewayRequest extends IncomingMessage {
  gatewayIdentity?: VerifiedWorkspaceIdentity;
  /** claims only after the verifier passes, for the specific policy of a new API; not sent back to the client */
  gatewayVerifiedClaims?: VerifiedOidcClaims;
  gatewayServiceIdentity?: VerifiedServiceIdentity;
  correlationId?: string;
}

export interface GatewayDiagnostic {
  event: 'gateway.request.authorized' | 'gateway.request.denied';
  correlationId: string;
  reason?: 'unauthenticated' | 'forbidden';
  tenantId?: string;
  userId?: string;
  clientId?: string;
}

export interface GatewayDiagnosticSink {
  write(diagnostic: GatewayDiagnostic): void;
}

export const GatewayRoles = (...roles: string[]) => SetMetadata(GATEWAY_ROLES, roles);
/**
 * a route that proves identity by its own means instead of a bearer token — S2.5 (#359 §B) uses this for `POST /webhook/line`
 * where the provider does not hold our token and the authority is the HMAC signature over the raw body only
 * the handler of such a route must verify itself before touching the payload every time
 */
export const GatewayPublic = () => SetMetadata(GATEWAY_PUBLIC, true);
export const GatewayServiceRoles = (...roles: string[]) =>
  SetMetadata(GATEWAY_SERVICE_ROLES, roles);
export const GatewayServiceScopes = (...scopes: string[]) =>
  SetMetadata(GATEWAY_SERVICE_SCOPES, scopes);

export interface GatewayAccess {
  public: boolean;
  /** the workspace roles that pass; `undefined` = any signed-in user of the tenant */
  roles: readonly string[] | undefined;
  service: boolean;
}

/** what the guard below enforces on a route: the handler's own decorator, else the one of its class */
export function gatewayAccessOf(handler: object, controller: object): GatewayAccess {
  const read = <T>(key: symbol): T | undefined =>
    (Reflect.getMetadata(key, handler) ?? Reflect.getMetadata(key, controller)) as T | undefined;
  return {
    public: read<boolean>(GATEWAY_PUBLIC) === true,
    roles: read<readonly string[]>(GATEWAY_ROLES),
    service: !!(read(GATEWAY_SERVICE_ROLES) ?? read(GATEWAY_SERVICE_SCOPES)),
  };
}

function requestCorrelationId(request: IncomingMessage): string {
  const supplied = request.headers['x-correlation-id'];
  if (typeof supplied === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(supplied)) return supplied;
  return randomUUID();
}

@Injectable()
export class OidcGlobalGuard implements CanActivate {
  constructor(
    @Inject(OIDC_ACCESS_TOKEN_VERIFIER)
    private readonly verifier: OidcAccessTokenVerifier,
    @Inject(GATEWAY_DIAGNOSTICS)
    private readonly diagnostics: GatewayDiagnosticSink,
    @Inject(Reflector)
    private readonly reflector: Reflector,
    @Inject(TENANT_LIFECYCLE)
    private readonly lifecycle: TenantLifecycleGate,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedGatewayRequest>();
    const response = context.switchToHttp().getResponse<ServerResponse>();
    const correlationId = requestCorrelationId(request);
    request.correlationId = correlationId;
    response.setHeader('x-correlation-id', correlationId);

    if (
      this.reflector.getAllAndOverride<boolean>(GATEWAY_PUBLIC, [
        context.getHandler(),
        context.getClass(),
      ]) === true
    ) {
      return true;
    }

    const authorization = request.headers.authorization;
    let claims: VerifiedOidcClaims;
    try {
      if (!authorization?.startsWith('Bearer ')) throw new Error('missing bearer token');
      const accessToken = authorization.slice('Bearer '.length).trim();
      if (!accessToken) throw new Error('missing bearer token');
      claims = await this.verifier.verifyAccessToken(accessToken);
    } catch {
      this.diagnostics.write({
        event: 'gateway.request.denied',
        correlationId,
        reason: 'unauthenticated',
      });
      throw new UnauthorizedException();
    }

    request.gatewayVerifiedClaims = claims;

    const requiredServiceRoles = this.reflector.getAllAndOverride<readonly string[]>(
      GATEWAY_SERVICE_ROLES,
      [context.getHandler(), context.getClass()],
    );
    const requiredServiceScopes = this.reflector.getAllAndOverride<readonly string[]>(
      GATEWAY_SERVICE_SCOPES,
      [context.getHandler(), context.getClass()],
    );
    const requiredWorkspaceRoles = this.reflector.getAllAndOverride<readonly string[]>(
      GATEWAY_ROLES,
      [context.getHandler(), context.getClass()],
    );

    if (requiredServiceRoles || requiredServiceScopes) {
      let serviceIdentity: VerifiedServiceIdentity | undefined;
      try {
        serviceIdentity = toVerifiedServiceIdentity(claims);
      } catch {
        // the token is not a service principal shape; if the route also supports workspace, fall back
        // to trying workspace (a dual-mode route), otherwise keep the original behavior: unauthenticated
        if (requiredWorkspaceRoles === undefined) {
          this.diagnostics.write({
            event: 'gateway.request.denied',
            correlationId,
            reason: 'unauthenticated',
          });
          throw new UnauthorizedException();
        }
      }
      if (serviceIdentity) {
        if (
          requiredServiceRoles &&
          !serviceIdentity.roles.some((role) => requiredServiceRoles.includes(role))
        ) {
          this.diagnostics.write({
            event: 'gateway.request.denied',
            correlationId,
            reason: 'forbidden',
            tenantId: serviceIdentity.tenantId,
            clientId: serviceIdentity.clientId,
          });
          throw new ForbiddenException();
        }
        if (
          requiredServiceScopes &&
          !requiredServiceScopes.every((scope) => serviceIdentity.scopes.includes(scope))
        ) {
          this.diagnostics.write({
            event: 'gateway.request.denied',
            correlationId,
            reason: 'forbidden',
            tenantId: serviceIdentity.tenantId,
            clientId: serviceIdentity.clientId,
          });
          throw new ForbiddenException();
        }
        if (!(await this.lifecycle.isActive(serviceIdentity.tenantId))) {
          this.diagnostics.write({
            event: 'gateway.request.denied',
            correlationId,
            reason: 'unauthenticated',
            tenantId: serviceIdentity.tenantId,
            clientId: serviceIdentity.clientId,
          });
          throw new UnauthorizedException();
        }
        request.gatewayServiceIdentity = serviceIdentity;
        this.diagnostics.write({
          event: 'gateway.request.authorized',
          correlationId,
          tenantId: serviceIdentity.tenantId,
          clientId: serviceIdentity.clientId,
        });
        return true;
      }
    }

    let identity: VerifiedWorkspaceIdentity;
    try {
      identity = toVerifiedWorkspaceIdentity(claims);
    } catch {
      this.diagnostics.write({
        event: 'gateway.request.denied',
        correlationId,
        reason: 'unauthenticated',
      });
      throw new UnauthorizedException();
    }

    // a tenant that is not ACTIVE yet (e.g. the first admin of a tenant still PROVISIONING) = treated like an unusable token
    if (!(await this.lifecycle.isActive(identity.tenantId))) {
      this.diagnostics.write({
        event: 'gateway.request.denied',
        correlationId,
        reason: 'unauthenticated',
        tenantId: identity.tenantId,
        userId: identity.userId,
      });
      throw new UnauthorizedException();
    }

    const requiredRoles = requiredWorkspaceRoles ?? [];
    if (requiredRoles.length > 0 && !identity.roles.some((role) => requiredRoles.includes(role))) {
      this.diagnostics.write({
        event: 'gateway.request.denied',
        correlationId,
        reason: 'forbidden',
        tenantId: identity.tenantId,
        userId: identity.userId,
      });
      throw new ForbiddenException();
    }

    request.gatewayIdentity = identity;
    this.diagnostics.write({
      event: 'gateway.request.authorized',
      correlationId,
      tenantId: identity.tenantId,
      userId: identity.userId,
    });
    return true;
  }
}
