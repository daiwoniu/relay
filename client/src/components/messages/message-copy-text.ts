export const embeddedCodeSourceSelector = '[data-message-embedded-code-source]';

export function getRenderedMessageCopyText(contentElement: HTMLElement | null): string | null {
  if (!contentElement) return null;

  const excludedElements = Array.from(
    contentElement.querySelectorAll<HTMLElement>('[data-message-copy-exclude]'),
  );
  const previousHiddenStates = excludedElements.map((element) => element.hidden);
  const closedSources = Array.from(contentElement.querySelectorAll<HTMLDetailsElement>(embeddedCodeSourceSelector))
    .filter((element) => !element.open);

  try {
    excludedElements.forEach((element) => {
      element.hidden = true;
    });
    closedSources.forEach((element) => { element.open = true; });
    return contentElement.innerText;
  } finally {
    closedSources.forEach((element) => { element.open = false; });
    excludedElements.forEach((element, index) => {
      element.hidden = previousHiddenStates[index];
    });
  }
}
