import { randomBytes } from 'node:crypto';
import type { EngineConnection } from '../engine/adapter.js';
import { JsonRpcRemoteError, type JsonRpcCore } from '../engine/json-rpc/core.js';
import { AcpSteerResultSchema } from './acp-schema.js';

// CodeBuddy can wait up to ten seconds for a team lead to accept a steer.
const MAX_STEER_REPLY_TIMEOUT_MS = 15_000;

/** CodeBuddy's ACP extension accepts only lowercase, unhyphenated UUIDv7 request IDs. */
export function createCodeBuddyRequestId(): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(Date.now(), 0, 6);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return bytes.toString('hex');
}

export async function steerCodeBuddyTurn(
  rpc: Pick<JsonRpcCore, 'request'>,
  sessionId: string,
  requestId: string,
  input: Parameters<NonNullable<EngineConnection['steer']>>[0],
  requestTimeoutMs: number,
): ReturnType<NonNullable<EngineConnection['steer']>> {
  try {
    const reply = AcpSteerResultSchema.parse(await rpc.request('session/steer', {
      sessionId,
      contentBlocks: [{ type: 'text', text: input.content }],
      clientUserMessageId: input.messageId,
      expectedRequestId: requestId,
    }, { timeoutMs: Math.min(requestTimeoutMs, MAX_STEER_REPLY_TIMEOUT_MS) }));
    if (!reply.steered) {
      if (reply.reason === 'idle' || reply.reason === 'stale') return 'turn_changed';
      if (reply.reason === undefined) return 'unsupported';
      throw new Error('CODEBUDDY_STEER_RESULT_UNCONFIRMED');
    }
    // A malformed or mismatched positive reply may already have delivered the message.
    if (reply.ownerRequestId !== requestId) throw new Error('CODEBUDDY_STEER_OWNER_UNCONFIRMED');
    return 'accepted';
  } catch (error) {
    if (error instanceof JsonRpcRemoteError) {
      if (error.rpcCode === -32601) return 'unsupported';
      if (error.rpcCode === -32602 && error.message === `No active session found for steer: ${sessionId}`) return 'turn_changed';
    }
    throw error;
  }
}
