export interface InteractionChoice {
  value: string;
  label: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function getMcpChoices(field: Record<string, unknown>): { choices: InteractionChoice[]; multiple: boolean } | null {
  const multiple = field.type === 'array';
  const source = multiple && isRecord(field.items) ? field.items : field;
  if (Array.isArray(source.enum)) {
    const labels = Array.isArray(source.enumNames) ? source.enumNames : [];
    return { choices: source.enum.map((value, index) => ({ value: String(value), label: String(labels[index] ?? value) })), multiple };
  }
  if (!Array.isArray(source.oneOf)) return null;
  const choices = source.oneOf.flatMap(option => {
    if (!isRecord(option) || !('const' in option)) return [];
    const value = String(option.const);
    return [{ value, label: String(option.title ?? value) }];
  });
  return choices.length ? { choices, multiple } : null;
}

export function getUserInputChoiceValue(method: unknown, option: { label: string; value?: unknown }): string {
  return method === 'interaction/requestUserInput' && typeof option.value === 'string' ? option.value : option.label;
}

function selectedLabels(choices: InteractionChoice[], value: unknown): string[] {
  const selected = Array.isArray(value) ? value : [value];
  return choices.filter(choice => selected.includes(choice.value)).map(choice => choice.label.slice(0, 200)).slice(0, 10);
}

/** Keep only labels from the request snapshot. User-entered text and protocol values stay out of history. */
export function summarizeSubmittedChoices(
  details: Record<string, unknown>,
  response: { answers?: Record<string, string[]>; formData?: Record<string, unknown> },
): Array<{ question: string; labels: string[] }> {
  if (details.interactionKind === 'mcp_elicitation' && details.mode === 'form' && response.formData
    && isRecord(details.requestedSchema) && isRecord(details.requestedSchema.properties)) {
    const { formData } = response;
    return Object.entries(details.requestedSchema.properties).flatMap(([name, field]) => {
      if (!isRecord(field) || field.writeOnly === true || field.format === 'password'
        || !Object.prototype.hasOwnProperty.call(formData, name)) return [];
      const choice = getMcpChoices(field);
      const answer = formData[name];
      if (!choice || choice.multiple !== Array.isArray(answer)) return [];
      const labels = selectedLabels(choice.choices, answer);
      return labels.length ? [{ question: (typeof field.title === 'string' ? field.title : name).slice(0, 200), labels }] : [];
    }).slice(0, 20);
  }
  if (details.interactionKind === 'user_input' && response.answers && Array.isArray(details.questions)) {
    const { answers } = response;
    return details.questions.flatMap((question: unknown) => {
      if (!isRecord(question) || question.isSecret === true || typeof question.id !== 'string'
        || !Object.prototype.hasOwnProperty.call(answers, question.id) || !Array.isArray(question.options)) return [];
      const choices = question.options.flatMap((option: unknown) => {
        if (!isRecord(option) || typeof option.label !== 'string') return [];
        return [{ label: option.label, value: getUserInputChoiceValue(details.method, { label: option.label, value: option.value }) }];
      });
      const labels = selectedLabels(choices, answers[question.id]);
      const title = [question.header, question.question, question.id].find(value => typeof value === 'string' && value.trim());
      return labels.length ? [{ question: String(title).slice(0, 200), labels }] : [];
    }).slice(0, 20);
  }
  return [];
}
