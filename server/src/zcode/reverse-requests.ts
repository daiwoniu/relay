import type { ZcodeProtocolMessage } from './transport.js';

export const ZCODE_USER_INPUT_METHOD = 'interaction/requestUserInput';
const UUID_FORMAT = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function isZcodeInteractionMethod(method: string): boolean {
  return method === 'interaction/requestPermission' || method === ZCODE_USER_INPUT_METHOD
    || method === 'session/request_user_input';
}

export function zcodeHostResponse(
  id: string | number,
  method: string,
  params: Record<string, unknown>,
): ZcodeProtocolMessage {
  switch (method) {
    case 'session/requestRuntimePreferences':
      return { id, result: {
        nativeSearchEnhancementsEnabled: false,
        memoryEnabled: false,
        askUserQuestionAutoResolutionEnabled: false,
      } };
    case 'session/readReplyLanguage':
      return { id, result: { language: null } };
    case 'interaction/requestOfficialMcpAuthHeaders':
      return { id, result: { ok: false, reason: 'official_auth_unavailable' } };
    case 'interaction/requestCredentialCipher':
      if (typeof params.requestId === 'string' && UUID_FORMAT.test(params.requestId)) {
        return { id, result: { requestId: params.requestId, result: {
          ok: false,
          error: { code: 'CREDENTIAL_SECURE_STORAGE_UNAVAILABLE', message: 'Credential cipher host is unavailable' },
        } } };
      }
      return { id, error: { code: -32602, message: 'Invalid credential request ID' } };
    case 'interaction/requestProviderRuntimeHeaders':
      return { id, result: { headersApplied: false, errorMessage: 'Relay does not provide ZCode desktop runtime headers' } };
    default:
      return { id, error: { code: -32601, message: 'ZCode host method is unavailable' } };
  }
}
