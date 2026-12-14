import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

export function NewsMasthead({ title, meta, children }: {
  title: string;
  meta?: ReactNode;
  children: ReactNode;
}) {
  return <header className="news-header">
    <div className="news-header-inner">
      <div className="news-masthead-nav">
        <Link className="news-brand" to="/news"><span className="news-brand-mark" aria-hidden="true"><i /><i /><i /></span>AI 情报</Link>
        <nav aria-label="情报导航">{children}</nav>
      </div>
      <div className="news-masthead-title">
        <h1>{title}</h1>
        {meta && <div className="news-masthead-meta">{meta}</div>}
      </div>
    </div>
  </header>;
}
