/**
 * #1331 4c the public route outside participants send late replies to. No bearer token: the endpoint's
 * HMAC over the raw body is the authority, checked by `FlowCallbacks` before anything is read.
 */
import { Controller, Inject, Param, Post, Req, Res } from '@nestjs/common';
import { GatewayPublic, type AuthenticatedGatewayRequest } from './gateway-auth.js';
import type { FlowCallbacks } from './flow-callbacks.js';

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
  constructor(@Inject(FLOW_CALLBACKS) private readonly callbacks: FlowCallbacks) {}

  @Post(':tenantId/:connectionId')
  @GatewayPublic()
  async receive(
    @Req() request: RawBodyRequest,
    @Res() response: StatusResponse,
    @Param('tenantId') tenantId: string,
    @Param('connectionId') connectionId: string,
  ): Promise<void> {
    const header = request.headers['x-dcontact-signature'];
    const result = await this.callbacks.receive({
      tenantId,
      connectionId,
      rawBody: request.rawBody ?? Buffer.alloc(0),
      signature: Array.isArray(header) ? header[0] : header,
    });
    // only a machine code goes back: nothing of the body or of what was found
    response.status(result.status).json({ code: result.code });
  }
}
