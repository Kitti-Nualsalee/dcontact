import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Inject,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { GatewayPublic } from './gateway-auth.js';
import {
  PHONE_LINE_TARGET,
  PHONE_LINE_USERNAME,
  livePhoneLineDevices,
  phoneLineDeviceXml,
  phoneLineTargetXml,
  phoneLineUsername,
  tenantHasPhone,
} from './phone-line-credentials.js';
import { openConsultOf } from './consulted-agent.js';

export const AGENT_SIP_CREDENTIALS = Symbol('AGENT_SIP_CREDENTIALS');

export interface AgentSipCredentialLease {
  leaseId: string;
  extension: string;
  authorizationUsername: string;
  authorizationPassword: string;
  sipDomain: string;
  wssUrl: string;
  telephonyNodeId: string;
  iceServers: { urls: string[]; username?: string; credential?: string }[];
  expiresAt: string;
}

export interface AgentSipCredentialService {
  issue(input: {
    tenantId: string;
    userId: string;
    workSessionLeaseId: string;
    /**
     * #1100 who may hold the audio of this lease: `null` = the browser (refused while a voice device is attached),
     * a device id = only while that device is the attached one. Checked under the lease lock
     */
    voiceDeviceId?: string | null;
  }): Promise<AgentSipCredentialLease>;
  authenticateDirectoryRequest(authorization: string | undefined): string;
  directory(input: { telephonyNodeId: string; extension: string; sipDomain: string }): Promise<{
    extension: string;
    sipDomain: string;
    a1Hash: string;
    displayName: string;
    workSessionLeaseId: string;
    /** the attached voice device sends keypad tones as SIP INFO only (`dtmf-info`, #1113) */
    dtmfInfo?: boolean;
  } | null>;
  /**
   * #1112 (ADR-040 option B): the Phone line identity of a connected D-Phone that is not attached to a lease.
   * Refused (403) without `module_phone`, for an inactive user, or for a device that is revoked or offline;
   * the caller has already checked the `phone.use` role of the signed-in user
   */
  issuePhoneLine?(input: {
    tenantId: string;
    userId: string;
    deviceId: string;
  }): Promise<AgentSipCredentialLease>;
  /** #1112: the directory XML of a Phone line device or of `phone-<extension>`, or null when it is not one of them */
  phoneLineDirectory?(input: {
    telephonyNodeId: string;
    user: string;
    sipDomain: string;
    action: string | undefined;
  }): Promise<string | null>;
  /**
   * UAT test customer number (SIP_TEST_CUSTOMERS) for a tenant SIP domain, or null. Only for a call lookup
   * (`action=user_call`); never a registration, so nobody can sign in as a test customer
   */
  testCustomer?(input: {
    extension: string;
    sipDomain: string;
  }): Promise<TestCustomerBehavior | null>;
}

/**
 * #1061/#1086: what a UAT test customer number does when called. `answer` rings 3 seconds, answers, beeps and echoes;
 * `noanswer` rings until the caller gives up; `busy` rejects at once. See infra/freeswitch/conf/dialplan/test-customer.xml
 */
export type TestCustomerBehavior = 'answer' | 'noanswer' | 'busy';
const TEST_CUSTOMER_BEHAVIORS: readonly TestCustomerBehavior[] = ['answer', 'noanswer', 'busy'];

/**
 * Parses `SIP_TEST_CUSTOMERS`, e.g. `1990:answer,1991:noanswer,1992:busy`. Numbers use the customer number format
 * of callbacks and Outbound Preview (`1xxx`)
 */
export function parseSipTestCustomers(
  value: string | undefined,
): ReadonlyMap<string, TestCustomerBehavior> {
  const customers = new Map<string, TestCustomerBehavior>();
  for (const entry of (value ?? '').split(',').map((item) => item.trim())) {
    if (!entry) continue;
    const match = /^(1[0-9]{3}):(answer|noanswer|busy)$/.exec(entry);
    if (!match)
      throw new Error(`SIP_TEST_CUSTOMERS entry must be 1xxx:answer|noanswer|busy: ${entry}`);
    if (customers.has(match[1]!)) throw new Error(`SIP_TEST_CUSTOMERS repeats ${match[1]}`);
    customers.set(match[1]!, match[2] as TestCustomerBehavior);
  }
  return customers;
}

/** The dial-string FreeSWITCH uses for `user/<number>`: a loopback into the test customer dialplan context */
export function testCustomerDialString(extension: string, behavior: TestCustomerBehavior): string {
  if (!/^1[0-9]{3}$/.test(extension) || !TEST_CUSTOMER_BEHAVIORS.includes(behavior))
    throw new Error('invalid test customer');
  return `{dcontact_test_customer=${behavior}}loopback/${extension}/dcontact-test-customer`;
}

interface BrowserTelephonyNode {
  telephonyNodeId: string;
  wssUrl: string;
  /** #1121: the address a `mobile` voice device uses, reached over the internet (unset = `wssUrl` for every device) */
  publicWssUrl?: string;
  directoryPassword: string;
}

/**
 * #1121: a TURN relay that accepts coturn's time-limited credentials (`use-auth-secret`): the username is
 * `<expiry unix seconds>:<lease id>` and the password is base64(HMAC-SHA1(secret, username)). A new pair goes out with
 * every SIP lease, so a leaked one stops working by itself and the shared secret never leaves the server.
 */
export interface TurnRelayConfig {
  urls: string[];
  secret: string;
  ttlSeconds: number;
}

export function turnCredential(
  config: TurnRelayConfig,
  leaseId: string,
  now: Date,
): { urls: string[]; username: string; credential: string } {
  const username = `${Math.floor(now.getTime() / 1000) + config.ttlSeconds}:${leaseId}`;
  const credential = createHmac('sha1', config.secret).update(username).digest('base64');
  return { urls: [...config.urls], username, credential };
}

/** reads SIP_TURN_URLS / SIP_TURN_SECRET / SIP_TURN_TTL_SECONDS; all unset = no TURN relay */
export function parseTurnRelay(environment: NodeJS.ProcessEnv): TurnRelayConfig | undefined {
  const urls = (environment.SIP_TURN_URLS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const secret = environment.SIP_TURN_SECRET ?? '';
  if (urls.length === 0 && !secret) return undefined;
  if (urls.length === 0 || secret.length < 32)
    throw new Error('SIP_TURN_URLS and SIP_TURN_SECRET (at least 32 characters) go together');
  if (!urls.every((url) => /^turns?:[^\s?#]+(\?transport=(udp|tcp))?$/.test(url)))
    throw new Error('SIP_TURN_URLS entries must be turn: or turns: URLs');
  const ttlSeconds = Number(environment.SIP_TURN_TTL_SECONDS ?? 86_400);
  // at least an hour: a call that restarts ICE late must still get a relay with the pair it was given
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 3_600 || ttlSeconds > 7 * 86_400)
    throw new Error('SIP_TURN_TTL_SECONDS must be an integer from 3600 to 604800');
  return { urls, secret, ttlSeconds };
}

export class DatabaseAgentSipCredentialService implements AgentSipCredentialService {
  private cursor = 0;

  constructor(
    private readonly database: PrismaClient,
    private readonly nodes: readonly BrowserTelephonyNode[],
    private readonly iceServers: AgentSipCredentialLease['iceServers'],
    private readonly now: () => Date = () => new Date(),
    private readonly password: () => string = () => randomBytes(32).toString('base64url'),
    private readonly testCustomers: ReadonlyMap<string, TestCustomerBehavior> = new Map(),
    private readonly turn?: TurnRelayConfig,
  ) {}

  async issuePhoneLine(input: {
    tenantId: string;
    userId: string;
    deviceId: string;
  }): Promise<AgentSipCredentialLease> {
    if (this.nodes.length === 0) {
      throw new ServiceUnavailableException('browser telephony nodes are not configured');
    }
    const issuedAt = this.now();
    const authorizationPassword = this.password();
    const sipUsername = phoneLineUsername(input.deviceId);
    const issued = await withTenantDatabaseTransaction(
      this.database,
      input.tenantId,
      async (tx) => {
        const [device] = await tx.$queryRaw<
          { kind: string; connection_id: string | null; revoked_at: Date | null }[]
        >(Prisma.sql`
          SELECT kind, connection_id, revoked_at FROM agent_voice_devices WHERE tenant_id = ${input.tenantId}::uuid
            AND id = ${input.deviceId}::uuid AND user_id = ${input.userId}::uuid FOR UPDATE
        `);
        if (!device || device.revoked_at || !device.connection_id || device.kind === 'simulator')
          throw new ForbiddenException('voice device is not connected');
        if (!(await tenantHasPhone(tx, input.tenantId)))
          throw new ForbiddenException('tenant has no Phone');
        const user = await tx.user.findFirst({
          where: { id: input.userId, tenantId: input.tenantId, isActive: true },
          select: { tenant: { select: { sipDomain: true } } },
        });
        if (!user) throw new ForbiddenException('user is not active');
        const sipDomain = user.tenant.sipDomain;
        const existing = await tx.phoneLineCredential.findUnique({
          where: { tenantId_deviceId: { tenantId: input.tenantId, deviceId: input.deviceId } },
          select: { telephonyNodeId: true },
        });
        // the row lives as long as the device: a node taken out of the config gets the device a new one
        const node =
          (existing &&
            this.nodes.find(
              (candidate) => candidate.telephonyNodeId === existing.telephonyNodeId,
            )) ||
          this.nodes[this.cursor++ % this.nodes.length]!;
        const a1Hash = digestA1(sipUsername, sipDomain, authorizationPassword);
        await tx.phoneLineCredential.upsert({
          where: { tenantId_deviceId: { tenantId: input.tenantId, deviceId: input.deviceId } },
          create: {
            tenantId: input.tenantId,
            deviceId: input.deviceId,
            userId: input.userId,
            sipUsername,
            sipDomain,
            telephonyNodeId: node.telephonyNodeId,
            a1Hash,
            issuedAt,
          },
          update: {
            a1Hash,
            issuedAt,
            sipDomain,
            telephonyNodeId: node.telephonyNodeId,
            revokedAt: null,
          },
        });
        const wssUrl =
          device.kind === 'mobile' && node.publicWssUrl ? node.publicWssUrl : node.wssUrl;
        return { sipDomain, node, wssUrl };
      },
    );
    return {
      // the device id stands in for the lease: the device registers the Phone line while it holds no lease
      leaseId: input.deviceId,
      extension: sipUsername,
      authorizationUsername: sipUsername,
      authorizationPassword,
      sipDomain: issued.sipDomain,
      wssUrl: issued.wssUrl,
      telephonyNodeId: issued.node.telephonyNodeId,
      iceServers: [
        ...this.iceServers.map((server) => ({ ...server, urls: [...server.urls] })),
        ...(this.turn ? [turnCredential(this.turn, input.deviceId, issuedAt)] : []),
      ],
      // the directory checks the device is still connected; this is only when to ask again at the latest
      expiresAt: new Date(issuedAt.getTime() + 24 * 3_600_000).toISOString(),
    };
  }

  async phoneLineDirectory(input: {
    telephonyNodeId: string;
    user: string;
    sipDomain: string;
    action: string | undefined;
  }): Promise<string | null> {
    const device = PHONE_LINE_USERNAME.test(input.user);
    const target = PHONE_LINE_TARGET.exec(input.user);
    // the fork entry is a call target only, never something to register as
    if (!device && !(target && input.action === 'user_call')) return null;
    const tenant = await this.database.tenant.findUnique({
      where: { sipDomain: input.sipDomain },
      select: { id: true },
    });
    if (!tenant) return null;
    const now = this.now();
    return withTenantDatabaseTransaction(this.database, tenant.id, async (tx) => {
      if (!(await tenantHasPhone(tx, tenant.id))) return null;
      if (device) {
        const credential = await tx.phoneLineCredential.findFirst({
          where: {
            tenantId: tenant.id,
            sipDomain: input.sipDomain,
            sipUsername: input.user,
            telephonyNodeId: input.telephonyNodeId,
            revokedAt: null,
          },
          select: { userId: true, deviceId: true, a1Hash: true },
        });
        if (!credential) return null;
        const user = await tx.user.findFirst({
          where: { tenantId: tenant.id, id: credential.userId, isActive: true },
          select: { displayName: true },
        });
        if (!user) return null;
        const live = await livePhoneLineDevices(tx, {
          tenantId: tenant.id,
          userId: credential.userId,
          telephonyNodeId: input.telephonyNodeId,
          sipDomain: input.sipDomain,
          now,
        });
        const mine = live.find((candidate) => candidate.deviceId === credential.deviceId);
        if (!mine) return null;
        return phoneLineDeviceXml({
          sipUsername: input.user,
          sipDomain: input.sipDomain,
          a1Hash: credential.a1Hash,
          displayName: user.displayName,
          dtmfInfo: mine.dtmfInfo,
        });
      }
      const extension = target![1]!;
      const user = await tx.user.findFirst({
        where: { tenantId: tenant.id, extension, isActive: true },
        select: { id: true },
      });
      if (!user) return null;
      // the device on the user's work-session lease (Workspace audio or an attached D-Phone), when it holds one
      const lease = await tx.agentSipCredential.findFirst({
        where: {
          tenantId: tenant.id,
          userId: user.id,
          extension,
          sipDomain: input.sipDomain,
          telephonyNodeId: input.telephonyNodeId,
          revokedAt: null,
          workSessionLease: { releasedAt: null },
        },
        select: { workSessionLease: { select: { voiceDeviceId: true } } },
      });
      const leaseDevice = lease?.workSessionLease.voiceDeviceId
        ? await tx.agentVoiceDevice.findFirst({
            where: { tenantId: tenant.id, id: lease.workSessionLease.voiceDeviceId },
            select: { capabilities: true },
          })
        : null;
      const live = await livePhoneLineDevices(tx, {
        tenantId: tenant.id,
        userId: user.id,
        telephonyNodeId: input.telephonyNodeId,
        sipDomain: input.sipDomain,
        now,
      });
      const devices = [
        ...(lease
          ? [
              {
                sipUsername: extension,
                dtmfInfo: leaseDevice?.capabilities.includes('dtmf-info') === true,
              },
            ]
          : []),
        ...live,
      ];
      if (devices.length === 0) return null;
      return phoneLineTargetXml({
        target: input.user,
        sipDomain: input.sipDomain,
        a1Hash: digestA1(input.user, input.sipDomain, randomBytes(32).toString('base64url')),
        devices,
      });
    });
  }

  async testCustomer(input: {
    extension: string;
    sipDomain: string;
  }): Promise<TestCustomerBehavior | null> {
    const behavior = this.testCustomers.get(input.extension);
    if (!behavior) return null;
    const tenant = await this.database.tenant.findUnique({
      where: { sipDomain: input.sipDomain },
      select: { id: true },
    });
    if (!tenant) return null;
    // a number any user of the tenant holds is never a test customer, signed in or not: an offer to an Agent whose
    // lease lapsed must fail as unregistered, not be answered by the test customer
    const holder = await withTenantDatabaseTransaction(this.database, tenant.id, (tx) =>
      tx.user.findFirst({
        where: { tenantId: tenant.id, extension: input.extension },
        select: { id: true },
      }),
    );
    return holder ? null : behavior;
  }

  async issue(input: {
    tenantId: string;
    userId: string;
    workSessionLeaseId: string;
    voiceDeviceId?: string | null;
  }): Promise<AgentSipCredentialLease> {
    if (this.nodes.length === 0) {
      throw new ServiceUnavailableException('browser telephony nodes are not configured');
    }
    const issuedAt = this.now();
    const authorizationPassword = this.password();
    const issued = await withTenantDatabaseTransaction(
      this.database,
      input.tenantId,
      async (tx) => {
        await tx.$queryRaw(Prisma.sql`
          SELECT id FROM users WHERE tenant_id = ${input.tenantId}::uuid
            AND id = ${input.userId}::uuid FOR UPDATE
        `);
        await tx.$queryRaw(Prisma.sql`
          SELECT id FROM agent_work_session_leases WHERE tenant_id = ${input.tenantId}::uuid
            AND id = ${input.workSessionLeaseId}::uuid AND user_id = ${input.userId}::uuid FOR UPDATE
        `);
        const lease = await tx.agentWorkSessionLease.findFirst({
          where: {
            id: input.workSessionLeaseId,
            tenantId: input.tenantId,
            userId: input.userId,
            releasedAt: null,
          },
          select: { id: true, expiresAt: true, voiceDeviceId: true },
        });
        if (!lease) throw new ForbiddenException('work-session lease is not active');
        if (input.voiceDeviceId !== undefined && lease.voiceDeviceId !== input.voiceDeviceId)
          throw new ConflictException({
            code: input.voiceDeviceId === null ? 'VOICE_DEVICE_ATTACHED' : 'DEVICE_NOT_ATTACHED',
          });
        const busy =
          (await tx.interaction.count({
            where: {
              tenantId: input.tenantId,
              agentId: input.userId,
              state: { in: ['ACTIVE', 'WRAPUP'] },
            },
          })) > 0 ||
          (await openConsultOf(tx, input.tenantId, input.userId, { answered: true })) !== null;
        if (lease.expiresAt <= issuedAt && !busy) {
          throw new ForbiddenException('work-session lease is not active');
        }
        const agent = await tx.user.findFirst({
          where: {
            id: input.userId,
            tenantId: input.tenantId,
            role: 'AGENT',
            isActive: true,
          },
          select: { extension: true, tenant: { select: { sipDomain: true } } },
        });
        if (!agent?.extension) throw new ForbiddenException('agent has no SIP extension');

        const existing = await tx.agentSipCredential.findUnique({
          where: { workSessionLeaseId: lease.id },
          select: { telephonyNodeId: true },
        });
        const node = existing
          ? this.nodes.find((candidate) => candidate.telephonyNodeId === existing.telephonyNodeId)
          : this.nodes[this.cursor++ % this.nodes.length];
        if (!node) throw new ServiceUnavailableException('assigned telephony node is unavailable');
        // a phone reaches the node over the internet; desktop apps and the browser stay on the usual address
        const device =
          typeof input.voiceDeviceId === 'string'
            ? await tx.agentVoiceDevice.findFirst({
                where: { tenantId: input.tenantId, id: input.voiceDeviceId },
                select: { kind: true },
              })
            : null;
        const wssUrl =
          device?.kind === 'mobile' && node.publicWssUrl ? node.publicWssUrl : node.wssUrl;
        const a1Hash = digestA1(agent.extension, agent.tenant.sipDomain, authorizationPassword);
        await tx.agentSipCredential.upsert({
          where: { workSessionLeaseId: lease.id },
          create: {
            workSessionLeaseId: lease.id,
            tenantId: input.tenantId,
            userId: input.userId,
            extension: agent.extension,
            sipDomain: agent.tenant.sipDomain,
            telephonyNodeId: node.telephonyNodeId,
            a1Hash,
            issuedAt,
          },
          update: { a1Hash, issuedAt, revokedAt: null },
        });
        return {
          lease,
          extension: agent.extension,
          sipDomain: agent.tenant.sipDomain,
          node,
          wssUrl,
        };
      },
    );

    return {
      leaseId: issued.lease.id,
      extension: issued.extension,
      authorizationUsername: issued.extension,
      authorizationPassword,
      sipDomain: issued.sipDomain,
      wssUrl: issued.wssUrl,
      telephonyNodeId: issued.node.telephonyNodeId,
      iceServers: [
        ...this.iceServers.map((server) => ({ ...server, urls: [...server.urls] })),
        ...(this.turn ? [turnCredential(this.turn, issued.lease.id, issuedAt)] : []),
      ],
      expiresAt: issued.lease.expiresAt.toISOString(),
    };
  }

  authenticateDirectoryRequest(authorization: string | undefined): string {
    if (!authorization?.startsWith('Basic ')) throw new UnauthorizedException();
    let decoded: string;
    try {
      decoded = Buffer.from(authorization.slice('Basic '.length), 'base64').toString('utf8');
    } catch {
      throw new UnauthorizedException();
    }
    const separator = decoded.indexOf(':');
    if (separator < 1) throw new UnauthorizedException();
    const telephonyNodeId = decoded.slice(0, separator);
    const suppliedPassword = decoded.slice(separator + 1);
    const node = this.nodes.find((candidate) => candidate.telephonyNodeId === telephonyNodeId);
    if (!node || !sameSecret(suppliedPassword, node.directoryPassword)) {
      throw new UnauthorizedException();
    }
    return node.telephonyNodeId;
  }

  async directory(input: {
    telephonyNodeId: string;
    extension: string;
    sipDomain: string;
  }): Promise<{
    extension: string;
    sipDomain: string;
    a1Hash: string;
    displayName: string;
    workSessionLeaseId: string;
    dtmfInfo: boolean;
  } | null> {
    const tenant = await this.database.tenant.findUnique({
      where: { sipDomain: input.sipDomain },
      select: { id: true },
    });
    if (!tenant) return null;
    return withTenantDatabaseTransaction(this.database, tenant.id, async (tx) => {
      const credential = await tx.agentSipCredential.findFirst({
        where: {
          tenantId: tenant.id,
          extension: input.extension,
          sipDomain: input.sipDomain,
          telephonyNodeId: input.telephonyNodeId,
          revokedAt: null,
          user: { isActive: true, role: 'AGENT' },
          workSessionLease: { releasedAt: null },
        },
        select: {
          a1Hash: true,
          workSessionLeaseId: true,
          workSessionLease: { select: { expiresAt: true, userId: true, voiceDeviceId: true } },
          user: { select: { displayName: true } },
        },
      });
      if (!credential) return null;
      const busy =
        (await tx.interaction.count({
          where: {
            tenantId: tenant.id,
            agentId: credential.workSessionLease.userId,
            state: { in: ['ACTIVE', 'WRAPUP'] },
          },
        })) > 0 ||
        (await openConsultOf(tx, tenant.id, credential.workSessionLease.userId, {
          answered: true,
        })) !== null;
      if (credential.workSessionLease.expiresAt <= this.now() && !busy) return null;
      // #1113 a phone that can only send SIP INFO tones needs the call leg created with INFO DTMF
      const voiceDeviceId = credential.workSessionLease.voiceDeviceId;
      const device = voiceDeviceId
        ? await tx.agentVoiceDevice.findFirst({
            where: {
              tenantId: tenant.id,
              id: voiceDeviceId,
              userId: credential.workSessionLease.userId,
              revokedAt: null,
            },
            select: { capabilities: true },
          })
        : null;
      return {
        extension: input.extension,
        sipDomain: input.sipDomain,
        a1Hash: credential.a1Hash,
        displayName: credential.user.displayName,
        workSessionLeaseId: credential.workSessionLeaseId,
        dtmfInfo: device?.capabilities.includes('dtmf-info') === true,
      };
    });
  }
}

export function configuredAgentSipCredentialService(
  database: PrismaClient,
  environment: NodeJS.ProcessEnv = process.env,
): DatabaseAgentSipCredentialService {
  if (environment.NODE_ENV === 'production' && environment.SIP_BROWSER_FIXED_PASSWORD) {
    throw new Error('SIP_BROWSER_FIXED_PASSWORD is forbidden in production');
  }
  const directoryPassword =
    environment.FREESWITCH_DIRECTORY_PASSWORD ??
    (environment.NODE_ENV === 'production' ? undefined : 'dcontact-xml-curl-dev-only');
  const nodes = parseJson<
    Array<Omit<BrowserTelephonyNode, 'directoryPassword'> & { directoryPassword?: string }>
  >(environment.SIP_BROWSER_NODES_JSON, []).map((node) => ({
    ...node,
    directoryPassword: node.directoryPassword ?? directoryPassword ?? '',
  }));
  const iceServers = parseJson<AgentSipCredentialLease['iceServers']>(
    environment.SIP_ICE_SERVERS_JSON,
    [],
  );
  if (
    !nodes.every(
      (node) =>
        typeof node.telephonyNodeId === 'string' &&
        /^[A-Za-z0-9_.-]{1,128}$/.test(node.telephonyNodeId) &&
        typeof node.wssUrl === 'string' &&
        isBrowserSipWebSocketUrl(node.wssUrl) &&
        (node.publicWssUrl === undefined ||
          (typeof node.publicWssUrl === 'string' && isBrowserSipWebSocketUrl(node.publicWssUrl))) &&
        typeof node.directoryPassword === 'string' &&
        node.directoryPassword.length >= 16,
    )
  ) {
    throw new Error(
      'SIP_BROWSER_NODES_JSON requires telephonyNodeId, browser WebSocket URL and directoryPassword (at least 16 characters)',
    );
  }
  const fixedPassword = environment.SIP_BROWSER_FIXED_PASSWORD;
  const testCustomers = parseSipTestCustomers(environment.SIP_TEST_CUSTOMERS);
  if (environment.NODE_ENV === 'production' && testCustomers.size > 0) {
    throw new Error('SIP_TEST_CUSTOMERS is forbidden in production');
  }
  return new DatabaseAgentSipCredentialService(
    database,
    nodes,
    iceServers,
    () => new Date(),
    fixedPassword ? () => fixedPassword : undefined,
    testCustomers,
    parseTurnRelay(environment),
  );
}

@Controller('internal/v1/freeswitch')
export class FreeSwitchDirectoryController {
  constructor(
    @Inject(AGENT_SIP_CREDENTIALS) private readonly credentials: AgentSipCredentialService,
  ) {}

  @Post('directory')
  @GatewayPublic()
  async directory(
    @Req() request: IncomingMessage,
    @Body() body: Record<string, unknown>,
    @Res() response: ServerResponse,
  ): Promise<void> {
    const telephonyNodeId = this.credentials.authenticateDirectoryRequest(
      typeof request.headers.authorization === 'string' ? request.headers.authorization : undefined,
    );
    const extension = typeof body.user === 'string' ? body.user : undefined;
    const sipDomain = typeof body.domain === 'string' ? body.domain : undefined;
    // #1112: a Phone line device or the Phone line fork of a user, never the identity of customer work
    const phoneLine =
      body.section === 'directory' && extension && sipDomain
        ? await this.credentials.phoneLineDirectory?.({
            telephonyNodeId,
            user: extension,
            sipDomain,
            action: typeof body.action === 'string' ? body.action : undefined,
          })
        : null;
    if (phoneLine) {
      response.writeHead(200, {
        'content-type': 'text/xml; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end(phoneLine);
      return;
    }
    const found =
      body.section === 'directory' && extension && sipDomain
        ? await this.credentials.directory({ telephonyNodeId, extension, sipDomain })
        : null;
    // a signed-in Agent always wins over a test customer number; registration lookups never see test customers
    const testCustomer =
      !found &&
      body.section === 'directory' &&
      body.action === 'user_call' &&
      extension &&
      sipDomain
        ? await this.credentials.testCustomer?.({ extension, sipDomain })
        : null;
    response.writeHead(200, {
      'content-type': 'text/xml; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(
      found
        ? directoryXml(found)
        : testCustomer && extension && sipDomain
          ? testCustomerXml({ extension, sipDomain, behavior: testCustomer })
          : DIRECTORY_NOT_FOUND_XML,
    );
  }
}

const DIRECTORY_NOT_FOUND_XML = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<document type="freeswitch/xml"><section name="result"><result status="not found"/></section></document>`;

function directoryXml(input: {
  extension: string;
  sipDomain: string;
  a1Hash: string;
  displayName: string;
  workSessionLeaseId: string;
  dtmfInfo?: boolean;
}): string {
  // dtmf_type must be set when FreeSWITCH creates the leg: the profile's liberal-dtmf broke WebRTC answer (#1113)
  const dtmf = input.dtmfInfo ? ':dtmf_type=info' : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<document type="freeswitch/xml"><section name="directory"><domain name="${xml(input.sipDomain)}"><params><param name="dial-string" value="{^^:sip_invite_domain=\${dialed_domain}:presence_id=\${dialed_user}@\${dialed_domain}${dtmf}}\${sofia_contact(*/\${dialed_user}@\${dialed_domain})}"/></params><groups><group name="default"><users><user id="${xml(input.extension)}"><params><param name="a1-hash" value="${input.a1Hash}"/></params><variables><variable name="user_context" value="default"/><variable name="effective_caller_id_name" value="${xml(input.displayName)}"/><variable name="effective_caller_id_number" value="${xml(input.extension)}"/><variable name="dcontact_work_session_lease_id" value="${xml(input.workSessionLeaseId)}"/></variables></user></users></group></groups></domain></section></document>`;
}

/**
 * A test customer is a call target only: its a1-hash is from a random password nobody holds, and the entry is never
 * returned for a registration lookup anyway
 */
function testCustomerXml(input: {
  extension: string;
  sipDomain: string;
  behavior: TestCustomerBehavior;
}): string {
  const a1Hash = digestA1(input.extension, input.sipDomain, randomBytes(32).toString('base64url'));
  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<document type="freeswitch/xml"><section name="directory"><domain name="${xml(input.sipDomain)}"><groups><group name="default"><users><user id="${xml(input.extension)}"><params><param name="a1-hash" value="${a1Hash}"/><param name="dial-string" value="${xml(testCustomerDialString(input.extension, input.behavior))}"/></params></user></users></group></groups></domain></section></document>`;
}

function digestA1(username: string, realm: string, password: string): string {
  return createHash('md5').update(`${username}:${realm}:${password}`).digest('hex');
}

function sameSecret(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function xml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function isBrowserSipWebSocketUrl(value: string): boolean {
  try {
    const endpoint = new URL(value);
    if (endpoint.protocol === 'wss:') return true;
    return (
      endpoint.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)
    );
  } catch {
    return false;
  }
}

function parseJson<T>(value: string | undefined, fallback: T): T {
  if (!value) return fallback;
  return JSON.parse(value) as T;
}
