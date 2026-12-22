/**
 * #1331 4c the public route outside participants send late replies to. No bearer token: the endpoint's
 * HMAC over the raw body is the authority, checked by `FlowCallbacks` before anything is read.
 */
import { Controller, Inject, Param, Post, Req, Res } from '@nestjs/common';
import { GatewayPublic, type AuthenticatedGatewayRequest } from './gateway-auth.js';
import { UUID, type FlowCallbacks } from './flow-callbacks.js';
import { WebchatRateLimiter } from './webchat-rate-limit.js';
import { clientAddress } from './webchat-public-api.js';

export const FLOW_CALLBACKS = Symbol('FLOW_CALLBACKS');

interface RawBodyRequest extends AuthenticatedGatewayRequest {
  rawBody?: Buffer;
}

interface StatusResponse {
  status(code: number): StatusResponse;
  json(body: unknown): void;
}

@Controller('api/v1/flow-callbacks')
export class FlowCallbacksController {
  /** checked before anything else: a public route must not let anyone tie up the database */
  private readonly limiter = new WebchatRateLimiter();

  constructor(@Inject(FLOW_CALLBACKS) private readonly callbacks: FlowCallbacks) {}

  @Post(':tenantId/:connectionId')
  @GatewayPublic()
  async receive(
    @Req() request: RawBodyRequest,
    @Res() response: StatusResponse,
    @Param('tenantId') tenantId: string,
    @Param('connectionId') connectionId: string,
  ): Promise<void> {
    // a made-up id is refused before it becomes a key of the limiter, so it cannot fill its memory
    if (!UUID.test(tenantId) || !UUID.test(connectionId)) {
      response.status(401).json({ code: 'UNAUTHORIZED' });
      return;
    }
    const limited =
      this.limiter.consume(`ip:${clientAddress(request)}`, 600, 60_000) ??
      this.limiter.consume(`endpoint:${tenantId}:${connectionId}`, 1200, 60_000);
    if (limited !== null) {
      response.status(429).json({ code: 'RATE_LIMITED', retryAfterSeconds: limited });
      return;
    }
    const header = request.headers['x-dcontact-signature'];
    const result = await this.callbacks.receive({
      tenantId,
      connectionId,
      rawBody: request.rawBody,
      signature: Array.isArray(header) ? header[0] : header,
    });
    // only a machine code goes back: nothing of the body or of what was found
    response.status(result.status).json({ code: result.code });
  }
}
