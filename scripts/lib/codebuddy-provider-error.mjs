export const CODEBUDDY_QUOTA_MESSAGE = 'CodeBuddy 账号积分已用尽，请在积分恢复后重试。';

/** Readiness decisions require structured evidence. Live prompts may also supply a plain error message. */
export function isCodeBuddyQuotaError(error, { allowText = false } = {}) {
  if (typeof error === 'string') {
    if (error.length > 16_384) return false;
    try { error = JSON.parse(error); }
    catch {
      return allowText && /\b429\b/.test(error)
        && /积分(?:不足|已用尽|已用完|已耗尽)|额度(?:不足|已用尽|已用完|已耗尽)|\b(?:credits?|quota)\s+(?:exhausted|exceeded|depleted)\b|\bcode\s*[:=]\s*1401[89]\b/i.test(error);
    }
  }
  if (!error || typeof error !== 'object') return false;
  const data = error.data && typeof error.data === 'object' ? error.data : error;
  const status = data.statusCode ?? data.status ?? error.statusCode ?? error.status ?? error.code;
  const code = data.code ?? error.code;
  return String(status) === '429'
    && (data.category === 'quota' || error.category === 'quota' || ['14018', '14019'].includes(String(code)));
}
