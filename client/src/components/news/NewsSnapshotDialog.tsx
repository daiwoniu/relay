import { useEffect, useId, useState, type ReactNode } from 'react';
import { getNewsSnapshot } from '../../api/news';
import { tracker } from '../../analytics/tracker';
import type { NewsPublicItemDto, NewsSnapshotDto } from '../../generated/relay-contracts';
import { formatDateTime } from '../../utils/date-display';
import Modal from '../ui/Modal';
import { snapshotParagraphs } from './news-page-state';
import { ENTITIES, EVENT_TYPES } from './news-topics';

export function NewsOriginalLink({ item, className, children }: {
  item: Pick<NewsPublicItemDto, 'id' | 'url'>; className?: string; children: ReactNode;
}) {
  return <a className={className} href={item.url} target="_blank" rel="noopener noreferrer"
    onClick={() => tracker.track('news_click', { newsId: item.id })}>{children}</a>;
}

function ArchivedMedia({ itemId, index, kind }: { itemId: string } & NewsSnapshotDto['media'][number]) {
  const [failed, setFailed] = useState(false);
  if (failed) return <p role="status">{kind === 'video' ? '这段视频' : '这张图片'}暂时无法读取，可从原帖查看。</p>;
  const src = `/api/news/snapshots/${encodeURIComponent(itemId)}/media/${index}`;
  const onError = () => setFailed(true);
  return kind === 'video' ? <video src={src} preload="metadata" controls playsInline onError={onError} />
    : <img src={src} loading="lazy" alt={`原帖图片 ${index + 1}`} onError={onError} />;
}

export default function NewsSnapshotDialog({ item, authenticated, onClose }: {
  item: NewsPublicItemDto; authenticated: boolean; onClose: () => void;
}) {
  const heading = useId();
  const [state, setState] = useState<{ snapshot?: NewsSnapshotDto; error?: string }>({});
  const { snapshot, error } = authenticated ? state : {};
  useEffect(() => {
    if (!authenticated) return;
    const controller = new AbortController();
    void getNewsSnapshot(item.id, item.publishedAt, controller.signal).then(
      (snapshot) => { if (!controller.signal.aborted) setState({ snapshot }); },
      (error) => { if (!controller.signal.aborted) setState({ error: error instanceof Error ? error.message : '快照读取失败' }); },
    );
    return () => controller.abort();
  }, [authenticated, item.id, item.publishedAt]);
  const title = snapshot?.title ?? item.title;
  const paragraphs = snapshotParagraphs(snapshot?.body ?? item.description ?? '', title);
  const media = snapshot?.media ?? [];
  const blocks = snapshot?.blocks;
  const inlineMedia = new Set(blocks?.flatMap((block) => block.kind === 'media' ? [block.index] : []));
  const trailingMedia = media.filter((entry) => !inlineMedia.size || (entry.kind === 'video' && !inlineMedia.has(entry.index)));
  const entityNames = (ids: string[]) => ids.map((id) => ENTITIES.find(([key]) => key === id)?.[1] ?? id).join('、');
  const eventType = EVENT_TYPES.find(([key]) => key === item.eventTypeId)?.[1];
  return <Modal open onClose={onClose} labelledBy={heading} contentClassName="news-snapshot-dialog">
    <article className="news-snapshot-article">
      <header>
        <div className="news-snapshot-toolbar">
          <span>{item.sourceName}{item.originalPublisher ? ` · ${item.originalPublisher}` : ''}</span>
          <div>
            <NewsOriginalLink item={snapshot ?? item}>打开原帖 ↗</NewsOriginalLink>
            <button type="button" onClick={onClose}>关闭</button>
          </div>
        </div>
        <h2 id={heading} title={title}>{title}</h2>
        {(item.entityIds.length > 0 || eventType) && <p className="news-snapshot-meta">
          {[item.entityIds.length ? `主要主体 ${entityNames(item.entityIds)}` : null, eventType].filter(Boolean).join(' · ')}
        </p>}
        {item.relatedEntityIds?.length ? <p className="news-snapshot-meta">相关主体 {entityNames(item.relatedEntityIds)}</p> : null}
        {snapshot && <p className="news-snapshot-meta">采集于 {formatDateTime(snapshot.capturedAt, { seconds: true })}{snapshot.partial && ' · 部分快照'}</p>}
      </header>
      <div className="news-snapshot-content" tabIndex={0} role="region" aria-label="快照正文">
        {blocks?.length ? blocks.map((block, index) => {
          if (block.kind === 'media') {
            const entry = media[block.index];
            return entry && <ArchivedMedia key={index} itemId={item.id} {...entry} />;
          }
          if (block.kind === 'heading') return <h3 key={index}>{block.text}</h3>;
          if (block.kind === 'quote') return <blockquote key={index}>{block.text}</blockquote>;
          return <p key={index}>{block.text}</p>;
        }) : paragraphs.map((paragraph, index) => <p key={index}>{paragraph}</p>)}
        {trailingMedia.map((entry) => <ArchivedMedia key={`media-${entry.index}`} itemId={item.id} {...entry} />)}
        {snapshot?.videoUnavailable && <p className="news-snapshot-status" role="status">未保存原帖视频，可尝试打开原帖查看。</p>}
        {!authenticated ? <p className="news-snapshot-status">登录后可查看保存的正文和媒体。</p>
          : error ? <p className="news-snapshot-status" role="alert">{error}</p>
          : !snapshot ? <p className="news-snapshot-status" role="status">正在读取快照…</p>
          : !snapshot.videoUnavailable && !paragraphs.length && !media.length && <p className="news-snapshot-status">只保存到了原帖标题和链接。</p>}
      </div>
    </article>
  </Modal>;
}
