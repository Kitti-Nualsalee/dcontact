import {
  Module,
  type DynamicModule,
  type MiddlewareConsumer,
  type NestModule,
  type Type,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import {
  PLATFORM_ACCESS_TOKEN_VERIFIER,
  PLATFORM_AUTH_DIAGNOSTICS,
  PLATFORM_CLOCK,
  PLATFORM_ROLLOUT,
  PlatformAuthGuard,
  PlatformErrorFilter,
  type PlatformAuthDiagnosticSink,
} from './platform-auth.js';
import { PlatformSessionController } from './platform-session.controller.js';
import { PlatformTracingMiddleware } from './platform-tracing.middleware.js';
import {
  CatalogController,
  PLATFORM_SERVICES,
  ProvisioningRequestsController,
  TenantsController,
  type PlatformServices,
} from './provisioning.controller.js';
import type { PlatformAccessTokenVerifier } from './platform-verifier.js';
import type { PlatformRollout, VoiceEdgeAdminService } from '@d-contact/platform-control';
import { VOICE_EDGE_SERVICE, VoiceEdgeController } from './voice-edge.controller.js';

export interface PlatformApiModuleOptions {
  verifier: PlatformAccessTokenVerifier;
  diagnostics: PlatformAuthDiagnosticSink;
  /** A1.8: `platformProvisioning.enabled` + canary allowlist — required, no default that leaves it on */
  rollout: PlatformRollout;
  clock?: () => Date;
  /** extra controllers — always under the same guard */
  controllers?: Type[];
  /** A1.6: control plane service (Prisma role `dcontact_platform`) — not passed = no provisioning routes */
  services?: PlatformServices;
  /** #1194: trunks/numbers on the voice edge database — not passed = no voice edge routes */
  voiceEdge?: VoiceEdgeAdminService;
}

@Module({})
export class PlatformApiModule implements NestModule {
  /** A1.8b: server span wrapping the whole guard/handler — no-op when tracing is off */
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(PlatformTracingMiddleware).forRoutes('*');
  }

  static register(options: PlatformApiModuleOptions): DynamicModule {
    return {
      module: PlatformApiModule,
      controllers: [
        PlatformSessionController,
        ...(options.services
          ? [ProvisioningRequestsController, TenantsController, CatalogController]
          : []),
        ...(options.voiceEdge ? [VoiceEdgeController] : []),
        ...(options.controllers ?? []),
      ],
      providers: [
        { provide: PLATFORM_ACCESS_TOKEN_VERIFIER, useValue: options.verifier },
        { provide: PLATFORM_AUTH_DIAGNOSTICS, useValue: options.diagnostics },
        { provide: PLATFORM_CLOCK, useValue: options.clock ?? (() => new Date()) },
        { provide: PLATFORM_ROLLOUT, useValue: options.rollout },
        ...(options.services ? [{ provide: PLATFORM_SERVICES, useValue: options.services }] : []),
        ...(options.voiceEdge
          ? [{ provide: VOICE_EDGE_SERVICE, useValue: options.voiceEdge }]
          : []),
        { provide: APP_GUARD, useClass: PlatformAuthGuard },
        { provide: APP_FILTER, useClass: PlatformErrorFilter },
      ],
    };
  }
}
