export function readAcpText(value: unknown): string {
  if (Array.isArray(value)) return value.map(readAcpText).join('');
  if (!value || typeof value !== 'object') return '';
  const block = value as { type?: unknown; text?: unknown; content?: unknown };
  if (block.type === 'text' && typeof block.text === 'string') return block.text;
  return readAcpText(block.content);
}
