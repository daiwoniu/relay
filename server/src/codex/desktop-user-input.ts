import { parseDesktopActionGuidance } from '../browser/handoff-guidance.js';

export const CODEX_USER_INPUT_METHOD = 'item/tool/requestUserInput';
export const DESKTOP_ACTION_QUESTION_ID = 'relay_desktop_action';
export const DESKTOP_ACTION_CONFIRM = '继续';
export const DESKTOP_ACTION_CANCEL = '取消';

/** Undefined denotes an ordinary question; null denotes an invalid desktop request. */
export function readDesktopUserInput(params: Record<string, unknown>) {
  const questions = params.questions;
  if (!Array.isArray(questions)) return undefined;
  const question = questions.find((value: unknown): value is Record<string, unknown> =>
    Boolean(value && typeof value === 'object' && 'id' in value && value.id === DESKTOP_ACTION_QUESTION_ID));
  if (!question) return undefined;
  if (questions.length !== 1 || params.isBlocking !== true || question.isSecret === true || question.isOther === true
    || !Array.isArray(question.options) || question.options.length !== 2) return null;
  const labels = new Set(question.options.map((option: unknown) =>
    option && typeof option === 'object' && 'label' in option ? option.label : undefined));
  if (!labels.has(DESKTOP_ACTION_CONFIRM) || !labels.has(DESKTOP_ACTION_CANCEL)) return null;
  return parseDesktopActionGuidance({ title: question.header, instructions: question.question });
}
