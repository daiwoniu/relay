import { useEffect, useRef } from 'react';
import { startProgressiveTextPreview } from './progressive-code-preview';

interface ProgressiveCodePreviewProps {
  content: string;
}

export default function ProgressiveCodePreview({ content }: ProgressiveCodePreviewProps) {
  const codeRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const code = codeRef.current;
    if (!code) return undefined;

    code.replaceChildren();
    delete code.dataset.previewComplete;
    const source = content.replace(/\r\n?/g, '\n');
    let rendered = 0;
    return startProgressiveTextPreview(
      source,
      (chunk) => {
        code.append(document.createTextNode(chunk));
        rendered += chunk.length;
        if (rendered === source.length) code.dataset.previewComplete = '';
      },
      {
        request: (callback) => window.requestAnimationFrame(callback),
        cancel: (id) => window.cancelAnimationFrame(id),
      },
    );
  }, [content]);

  return <pre><code ref={codeRef} /></pre>;
}
