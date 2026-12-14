import type { EngineInteractionAdapter } from '../facets.js';
import { DESKTOP_BROWSER_HANDOFF } from '../../browser/handoff-guidance.js';
import {
  defineNormalizedInteraction,
  type InteractionAction,
  type NormalizedInteractionKind,
} from '../interactions.js';

type RecordValue = Record<string, any>;
export const ACP_FORM_ELICITATION_METHOD = 'elicitation/create';

const ACP_PERMISSION_CHOICES = new Map<string, { action: InteractionAction; decision: string }>([
  ['allow_once', { action: 'accept_once', decision: 'accept' }],
  ['allow_always', { action: 'accept_for_session', decision: 'acceptForSession' }],
  ['reject_once', { action: 'decline', decision: 'decline' }],
]);

const DEFAULT_COMMAND_TOOLS = /^(?:bash|shell|terminal|execute|command)$/i;
const DEFAULT_FILE_TOOLS = /^(?:write|edit|multiedit|applypatch|notebookedit|createfile|deletefile|movefile)$/i;
const DEFAULT_NETWORK_TOOLS = /^(?:webfetch|websearch|fetch|http|browser|network)$/i;

export interface AcpInteractionOptions {
  toolNameFromMeta?: (meta: RecordValue) => string | undefined;
  commandTools?: RegExp;
  fileTools?: RegExp;
  networkTools?: RegExp;
  toolKindMapping?: (kind: unknown) => Extract<NormalizedInteractionKind, 'command' | 'file' | 'permissions'> | undefined;
  turnStoppingPermissionOptionId?: string;
}

function interactionKind(params: RecordValue, options: AcpInteractionOptions): {
  kind: Extract<NormalizedInteractionKind, 'command' | 'file' | 'permissions'>;
  toolName?: string;
  rawInput: RecordValue;
} {
  const toolCall = params.toolCall && typeof params.toolCall === 'object' ? params.toolCall as RecordValue : {};
  const rawInput = toolCall.rawInput && typeof toolCall.rawInput === 'object' ? toolCall.rawInput as RecordValue : {};
  const metadata = toolCall._meta && typeof toolCall._meta === 'object' ? toolCall._meta as RecordValue : {};
  const toolName = options.toolNameFromMeta?.(metadata) ?? (typeof toolCall.title === 'string' ? toolCall.title : undefined);
  const commandTools = options.commandTools ?? DEFAULT_COMMAND_TOOLS;
  const fileTools = options.fileTools ?? DEFAULT_FILE_TOOLS;
  const kind = (toolName && commandTools.test(toolName)) || typeof rawInput.command === 'string'
    ? 'command'
    : (toolName && fileTools.test(toolName)) || typeof rawInput.path === 'string' || typeof rawInput.filePath === 'string'
      ? 'file'
      : options.toolKindMapping?.(toolCall.kind) ?? 'permissions';
  return { kind, toolName, rawInput };
}

export function createAcpInteractionAdapter(options: AcpInteractionOptions = {}): EngineInteractionAdapter {
  function permissionOptions(value: unknown): Array<{ action: InteractionAction; decision: string; optionId: string }> {
    if (!Array.isArray(value)) return [];
    return value.flatMap((option) => {
      if (!option || typeof option !== 'object') return [];
      const { kind, optionId } = option as RecordValue;
      if (typeof kind !== 'string' || typeof optionId !== 'string' || optionId === options.turnStoppingPermissionOptionId) return [];
      const choice = ACP_PERMISSION_CHOICES.get(kind);
      return choice ? [{ ...choice, optionId }] : [];
    });
  }

  return {
    normalize(request) {
      if (request.method === DESKTOP_BROWSER_HANDOFF) return defineNormalizedInteraction({
        requestId: request.requestId, kind: 'user_input', desktopAction: true,
        snapshot: { title: '确认本次操作', message: request.params.message }, availableActions: ['submit','cancel'],
      });
      if (request.method === ACP_FORM_ELICITATION_METHOD && request.params.mode === 'form') {
        return defineNormalizedInteraction({
          requestId: request.requestId,
          kind: 'mcp_elicitation',
          snapshot: {
            title: '引擎需要你确认',
            mode: 'form',
            message: request.params.message,
            requestedSchema: request.params.requestedSchema,
          },
          availableActions: ['submit', 'decline', 'cancel'],
        });
      }
      if (request.method === 'session/request_permission') {
        const params = request.params as RecordValue;
        const { kind, toolName, rawInput } = interactionKind(params, options);
        const title = kind === 'command'
          ? '需要授权执行命令'
          : kind === 'file'
            ? '需要授权修改文件'
            : toolName && (options.networkTools ?? DEFAULT_NETWORK_TOOLS).test(toolName)
              ? '需要授权访问网络'
              : '需要授权使用工具';
        const availableOptions = permissionOptions(params.options);
        const availableActions = [...new Set<InteractionAction>([
          ...availableOptions.map(({ action }) => action), 'cancel',
        ])];
        return defineNormalizedInteraction({
          requestId: request.requestId,
          kind,
          snapshot: {
            title,
            command: typeof rawInput.command === 'string' ? rawInput.command : undefined,
            reason: typeof rawInput.description === 'string' ? rawInput.description : undefined,
            toolName,
            rawInput: Object.fromEntries(Object.entries(rawInput).filter(([key, value]) => ['command', 'description', 'path', 'filePath'].includes(key) && ['string', 'number', 'boolean'].includes(typeof value))),
            networkApprovalContext: kind === 'permissions' && toolName && (options.networkTools ?? DEFAULT_NETWORK_TOOLS).test(toolName) ? { toolName } : undefined,
            availableDecisions: [...availableOptions.map(({ decision }) => decision), 'cancel'],
          },
          availableActions,
        });
      }
      if (request.method === 'session/request_user_input') {
        return defineNormalizedInteraction({ requestId: request.requestId, kind: 'user_input', snapshot: { ...request.params, title: '引擎需要你的回答' }, availableActions: ['submit', 'cancel'] });
      }
      return defineNormalizedInteraction({ requestId: request.requestId, kind: 'unknown', snapshot: { title: '需要处理客户端请求' }, availableActions: [] });
    },
    buildResponse(request, command) {
      if (request.method === DESKTOP_BROWSER_HANDOFF) return { decision: command.action === 'submit' ? 'continue' : 'cancel' };
      if (request.method === ACP_FORM_ELICITATION_METHOD && request.params.mode === 'form') {
        if (command.action === 'submit') return { action: 'accept', content: command.formData ?? {} };
        if (command.action === 'decline' || command.action === 'cancel') return { action: command.action };
        throw new Error('该表单操作当前不可用');
      }
      if (request.method === 'session/request_permission') {
        if (command.action === 'cancel') return { outcome: { outcome: 'cancelled' } };
        const selected = permissionOptions(request.params.options).find(({ action }) => action === command.action);
        if (!selected) throw new Error('该授权决定当前不可用');
        return { outcome: { outcome: 'selected', optionId: selected.optionId } };
      }
      if (request.method === 'session/request_user_input') {
        if (command.action === 'cancel') return { outcome: { outcome: 'cancelled' } };
        if (command.action !== 'submit') throw new Error('该输入决定当前不可用');
        return { answers: command.answers || {} };
      }
      throw new Error(`暂不支持处理引擎请求：${request.method}`);
    },
  };
}
