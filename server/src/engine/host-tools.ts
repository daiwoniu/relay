import type { EngineId } from './types.js';

/** Relay 接入方式，不代表引擎自身的全部能力，也不授予执行权限。 */
export const hostTools = {
  codex: { desktop: 'dynamic', fileReport: 'dynamic' },
  codebuddy: { desktop: 'mcp', fileReport: null },
  opencode: { desktop: 'mcp', fileReport: null },
  zcode: { desktop: null, fileReport: null },
  doubao: { desktop: null, fileReport: 'text' },
  gemini: { desktop: null, fileReport: null },
} as const satisfies Record<EngineId, {
  desktop: 'dynamic' | 'mcp' | null;
  fileReport: 'dynamic' | 'text' | null;
}>;

// 恢复的 thread 可能早于动态工具注册。新建时操作说明由工具描述提供。
export function desktopHandoffHint(engine: EngineId, resumed: boolean, authorized: boolean,
  platform: NodeJS.Platform = process.platform): string {
  if (!authorized || !resumed || platform !== 'win32' || hostTools[engine].desktop !== 'dynamic') return '';
  return '已打开的窗口必须由用户操作时优先用 relay_desktop_action。若缺少此工具且支持阻塞的 request_user_input，只问一题，id 为 relay_desktop_action，header 写窗口或动作，question 写步骤和完成标志，仅提供「继续」「取消」，禁用自由输入。继续后核实结果，取消后回收自己打开的窗口。';
}
