import { CUSTOMER_360_TAG_RUNTIME } from './customer-360-tag-runtime.js';
import {
  NavigationController,
  NAVIGATION_DATABASE,
  NAVIGATION_REGISTRY,
} from './navigation-api.js';
import { NAVIGATION_APPS } from './navigation-registry.js';
import { TenantLocaleDefaultsController, TENANT_LOCALE_DATABASE } from './tenant-locale-api.js';
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Module, type Type, type Provider } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { PrismaClient } from '@d-contact/db';
import type { VerifiedOidcClaims, OidcAccessTokenVerifier } from '@d-contact/workspace-session';
import {
  GATEWAY_DIAGNOSTICS,
  OIDC_ACCESS_TOKEN_VERIFIER,
  OidcGlobalGuard,
  TENANT_LIFECYCLE,
} from './gateway-auth.js';
import { AGENT_POLICY_DATABASE, AgentPolicyController } from './agent-policy-api.js';
import { TenantCoreSettingsController, TENANT_CORE_DATABASE } from './tenant-core-api.js';
import { CUSTOMER_360_DATABASE } from './customer-360-api.js';
import {
  CUSTOMER_360_WRITE_RUNTIME,
  createC360WriteRuntime,
  type C360WriteRuntime,
} from './customer-360-write-runtime.js';
import { CUSTOMER_360_SEARCH_LIMITER, type SharedRateLimiter } from './shared-rate-limiter.js';
import { TenantClientRateLimiter } from './tenant-client-rate-limiter.js';
import { TenantVoiceCatalogController, TENANT_VOICE_DATABASE } from './tenant-voice-catalog-api.js';

/** the issuer of every fixture token, and the second public host of the same realm (#1115) */
export const CORE_FIXTURE_ISSUER = 'https://core-idp.test/realms/dcontact';
export const CORE_FIXTURE_ALIAS_ISSUER = 'https://phone-idp.test/realms/dcontact';

export interface CoreTestBody {
  id: string;
  displayName: string;
  revision: string;
  state: string;
  readbackRequired: boolean;
  requestId: string;
  organization: { read: boolean; write: boolean };
  teamScope: string;
  error: { code: string; retryable: boolean };
  configuration: { reasons: string[] };
  command: {
    id: string;
    outcome: string;
    committedRevision: string | null;
    resourceSnapshot: { id: string; displayName: string; revision: string };
  };
}
export async function coreFixture(
  extraControllers: Type[] = [],
  verifier?: OidcAccessTokenVerifier,
  provisionedDefaults?: { locale: string; timeZone: string },
  searchLimiter?: SharedRateLimiter,
  writeRuntime?: C360WriteRuntime,
  extraProviders: Provider[] = [],
) {
  const owner = new PrismaClient();
  const db = new PrismaClient({
    datasources: { db: { url: process.env.APPLICATION_DATABASE_URL } },
  });
  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  for (const id of [tenantId, otherTenantId]) {
    await owner.tenant.create({
      data: { id, name: `Core ${id}`, slug: `core-${id}`, sipDomain: `${id}.core.test` },
    });
  }
  if (provisionedDefaults) {
    await owner.tenantSettings.create({
      data: {
        tenantId,
        locale: provisionedDefaults.locale,
        timezone: provisionedDefaults.timeZone,
        bootstrapTemplateVersion: 'fixture-v1',
        bootstrapTemplateDigest: 'a'.repeat(64),
        provisioningRequestId: randomUUID(),
      },
    });
  }
  const teamId = randomUUID();
  await owner.team.create({ data: { id: teamId, tenantId, name: 'Core care' } });
  const actors = new Map<string, { id: string; role: string; tenantId: string }>();
  for (const [token, role, scope] of [
    ['admin', 'ADMIN', tenantId],
    ['admin-two', 'ADMIN', tenantId],
    ['supervisor', 'SUPERVISOR', tenantId],
    ['agent', 'AGENT', tenantId],
    ['compliance', 'COMPLIANCE', tenantId],
    ['unbound', 'ADMIN', tenantId],
    ['disabled', 'ADMIN', tenantId],
    ['foreign', 'ADMIN', otherTenantId],
  ] as const) {
    const id = randomUUID();
    await owner.user.create({
      data: {
        id,
        tenantId: scope,
        keycloakId: id,
        role: role === 'COMPLIANCE' ? 'AGENT' : role,
        email: `${id}@core.test`,
        displayName: token,
        passwordHash: '!keycloak-managed',
        isActive: token !== 'disabled',
        teamId: scope === tenantId ? teamId : null,
      },
    });
    actors.set(token, { id, role, tenantId: scope });
    if (token !== 'unbound') {
      await owner.$executeRaw`INSERT INTO tenant_voice_identity_bindings
        (tenant_id,user_id,issuer,subject_id,client_id,tenant_slug,organization_id,identity_class,
         source_kind,evidence_ref,evidence_digest,verified_by_operator_subject,verified_at,revision,is_active)
        VALUES (${scope}::uuid,${id}::uuid,'https://core-idp.test/realms/dcontact',${id},
        'dcontact-console',${`core-${scope}`},${scope}::uuid,'TENANT_USER','VERIFIED_ENROLLMENT',
        'isolated-core-fixture',${'a'.repeat(64)},'isolated-test-operator',now(),1,true)`;
    }
  }
  const claims = async (
    token: string,
  ): Promise<VerifiedOidcClaims & { iss: string; organization: unknown }> => {
    // `dphone-mobile:<token>` = the same user signed in on D-Phone for Android (#1115);
    // `alias:` in front = signed in through the second public host of the realm (`CORE_FIXTURE_ALIAS_ISSUER`)
    const alias = token.startsWith('alias:');
    const rest = alias ? token.slice('alias:'.length) : token;
    const mobile = rest.startsWith('dphone-mobile:');
    const actor = actors.get(mobile ? rest.slice('dphone-mobile:'.length) : rest);
    if (!actor) throw Error('invalid fixture token');
    return {
      iss: alias ? CORE_FIXTURE_ALIAS_ISSUER : CORE_FIXTURE_ISSUER,
      sub: actor.id,
      azp: mobile ? 'dphone-mobile' : 'dcontact-console',
      tenant_id: actor.tenantId,
      tenant_slug: `core-${actor.tenantId}`,
      organization: { [`core-${actor.tenantId}`]: { tenant_id: [actor.tenantId] } },
      dc_user_id: actor.id,
      sid: `core-${actor.id}`,
      exp: 2_000_000_000,
      realm_access: { roles: [actor.role.toLowerCase()] },
    };
  };
  // Synthetic fixture only: production always supplies the Redis adapter.
  const fixtureLimiter = new TenantClientRateLimiter();
  const limiter: SharedRateLimiter = searchLimiter ?? {
    async consume({ tenantId, actorId, policy }) {
      return (
        fixtureLimiter.consume({
          tenantId,
          clientId: `${policy.name}:actor:${actorId}`,
          limitPerMinute: policy.actorLimit,
          windowMs: policy.windowMs,
        }) ??
        fixtureLimiter.consume({
          tenantId,
          clientId: `${policy.name}:tenant`,
          limitPerMinute: policy.tenantLimit,
          windowMs: policy.windowMs,
        })
      );
    },
  };
  const tagRuntime = { ready: true };
  function fixtureModule(limiterForInstance: SharedRateLimiter) {
    @Module({
      controllers: [
        NavigationController,
        TenantLocaleDefaultsController,
        TenantCoreSettingsController,
        AgentPolicyController,
        TenantVoiceCatalogController,
        ...extraControllers,
      ],
      providers: [
        { provide: NAVIGATION_DATABASE, useValue: db },
        { provide: NAVIGATION_REGISTRY, useValue: NAVIGATION_APPS },
        { provide: TENANT_LOCALE_DATABASE, useValue: db },
        { provide: TENANT_CORE_DATABASE, useValue: db },
        { provide: AGENT_POLICY_DATABASE, useValue: db },
        { provide: CUSTOMER_360_DATABASE, useValue: db },
        { provide: CUSTOMER_360_TAG_RUNTIME, useValue: tagRuntime },
        { provide: CUSTOMER_360_WRITE_RUNTIME, useValue: writeRuntime ?? createC360WriteRuntime() },
        { provide: CUSTOMER_360_SEARCH_LIMITER, useValue: limiterForInstance },
        { provide: TENANT_VOICE_DATABASE, useValue: db },
        {
          provide: OIDC_ACCESS_TOKEN_VERIFIER,
          useValue: verifier ?? { verifyAccessToken: claims },
        },
        {
          provide: TENANT_LIFECYCLE,
          useValue: {
            isActive: async (id: string) =>
              !!(await db.tenant.findFirst({
                where: { id, lifecycleStatus: 'ACTIVE' },
                select: { id: true },
              })),
          },
        },
        { provide: GATEWAY_DIAGNOSTICS, useValue: { write: () => undefined } },
        { provide: APP_GUARD, useClass: OidcGlobalGuard },
        ...extraProviders,
      ],
    })
    class CoreTestModule {}
    return CoreTestModule;
  }
  const app = await NestFactory.create(fixtureModule(limiter), { logger: false });
  await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  return {
    owner,
    db,
    tagRuntime,
    base,
    tenantId,
    otherTenantId,
    teamId,
    actors,
    async startReplica(replicaLimiter: SharedRateLimiter) {
      const replica = await NestFactory.create(fixtureModule(replicaLimiter), { logger: false });
      await replica.listen(0, '127.0.0.1');
      const replicaBase = `http://127.0.0.1:${(replica.getHttpServer().address() as AddressInfo).port}`;
      return { base: replicaBase, close: () => replica.close() };
    },
    async request(
      path: string,
      token = 'admin',
      body?: unknown,
      method = body ? 'POST' : 'GET',
      extraHeaders: Record<string, string> = {},
    ) {
      const response = await fetch(`${base}/api/v1/${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...extraHeaders,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return {
        status: response.status,
        headers: { get: (name: string): string | null => response.headers.get(name) },
        body: (await response.json()) as CoreTestBody,
      };
    },
    async close() {
      await app.close();
      await db.$disconnect();
      await owner.$disconnect();
    },
  };
}
