import { createContext } from 'react';
import type { ProcessView } from './process-flow-model';
import { parseProcessView } from './process-flow-input.ts';

export const ProcessViewAccount = createContext<string | null>(null);

export function readProcessView(account: string | null): ProcessView {
  if (!account) return 'list';
  try { return parseProcessView(localStorage.getItem('relay:process-view:' + account)); }
  catch { return 'list'; }
}

export function rememberProcessView(account: string | null, view: ProcessView) {
  if (!account) return;
  try { localStorage.setItem('relay:process-view:' + account, view); }
  catch { /* 当前消息仍可切换。 */ }
}
