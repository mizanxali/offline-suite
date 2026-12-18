import type { ReactNode } from 'react';
import { parse, type Block, type Inline } from '../shared/markup';

// Renders page text as React elements. No HTML string is ever injected:
// text is passed as children, so React escapes it, and only `https:`,
// `http:` and `mailto:` URLs (checked in markup.ts) reach an href.

export type ContentProps = {
  body: string;
  /** Navigate to another page of the same site. */
  onPage: (id: string) => void;
  /** Whether a linked page exists in what is being shown. */
  hasPage: (id: string) => boolean;
  /** Draws one image block. */
  image: (hash: string, alt: string) => ReactNode;
};

function Inlines({
  inlines,
  onPage,
  hasPage,
}: { inlines: Inline[] } & Pick<ContentProps, 'onPage' | 'hasPage'>) {
  return (
    <>
      {inlines.map((x, i) => {
        if (x.t === 'text') return <span key={i}>{x.text}</span>;
        if (x.t === 'strong') return <strong key={i}>{x.text}</strong>;
        const to = x.to;
        if (to.kind === 'page')
          return hasPage(to.id) ? (
            <button key={i} type="button" className="sites-link" onClick={() => onPage(to.id)}>
              {x.text}
            </button>
          ) : (
            <span key={i} className="sites-broken" title="This page is not published">
              {x.text}
            </span>
          );
        if (to.kind === 'url')
          return (
            <a key={i} href={to.href} target="_blank" rel="noopener noreferrer nofollow">
              {x.text}
            </a>
          );
        return (
          <span key={i} className="sites-broken" title="Link not allowed">
            {x.text}
          </span>
        );
      })}
    </>
  );
}

export function Blocks({ blocks, ...props }: Omit<ContentProps, 'body'> & { blocks: Block[] }) {
  return (
    <>
      {blocks.map((b, i) => {
        switch (b.t) {
          case 'heading': {
            const inner = <Inlines inlines={b.inlines} {...props} />;
            return b.level === 1 ? (
              <h1 key={i}>{inner}</h1>
            ) : b.level === 2 ? (
              <h2 key={i}>{inner}</h2>
            ) : (
              <h3 key={i}>{inner}</h3>
            );
          }
          case 'paragraph':
            return (
              <p key={i}>
                <Inlines inlines={b.inlines} {...props} />
              </p>
            );
          case 'list':
            return (
              <ul key={i}>
                {b.items.map((item, j) => (
                  <li key={j}>
                    <Inlines inlines={item} {...props} />
                  </li>
                ))}
              </ul>
            );
          case 'image':
            return (
              <figure key={i} className="sites-figure">
                {props.image(b.hash, b.alt)}
                {b.alt && <figcaption>{b.alt}</figcaption>}
              </figure>
            );
          case 'divider':
            return <hr key={i} />;
        }
      })}
    </>
  );
}

export function PageContent({ body, ...props }: ContentProps) {
  return (
    <article className="sites-page">
      <Blocks blocks={parse(body)} {...props} />
    </article>
  );
}
