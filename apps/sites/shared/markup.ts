// Page text for Offline Sites, parsed into structured blocks. Screens render
// these blocks as ordinary React or React Native elements, never as HTML, so
// anything a user types (including `<script>` or `<img onerror>`) shows as
// literal text.
//
//   # Heading            ## Smaller            ### Smallest
//   A paragraph with **bold**, a [page link](page:<pageId>) and an
//   [external link](https://example.org).
//   - A list item
//   ![Alt text](asset:<sha256>)          an image on a line of its own
//   ---                                   a divider
//
// Blank lines separate paragraphs. Links accept only `page:`, `https:`,
// `http:` and `mailto:` targets. Anything else stays as visible text and is
// reported as an invalid link.

export type LinkTarget =
  { kind: 'page'; id: string } | { kind: 'url'; href: string } | { kind: 'invalid'; raw: string };
export type Inline =
  | { t: 'text'; text: string }
  | { t: 'strong'; text: string }
  | { t: 'link'; text: string; to: LinkTarget };
export type Block =
  | { t: 'heading'; level: 1 | 2 | 3; inlines: Inline[] }
  | { t: 'paragraph'; inlines: Inline[] }
  | { t: 'list'; items: Inline[][] }
  | { t: 'image'; hash: string; alt: string }
  | { t: 'divider' };

export const PAGE_ID = /^[a-zA-Z0-9_-]{1,40}$/;
const HASH = /^[0-9a-f]{64}$/;
const URL_MAX = 2000;
/** Upper bound on parsed text, so a hostile record cannot stall a screen. */
export const PARSE_MAX = 64 * 1024;

/**
 * The link target for `raw`, or `invalid`. Only web and mail links leave the
 * site. Control characters, whitespace, `javascript:`, `data:` and relative
 * paths are refused.
 */
export function linkTarget(raw: string): LinkTarget {
  const v = raw.trim();
  if (v.startsWith('page:')) {
    const id = v.slice(5);
    return PAGE_ID.test(id) ? { kind: 'page', id } : { kind: 'invalid', raw };
  }
  if (v.length > URL_MAX || /[\u0000-\u0020\u007f-\u009f\\<>"'`]/.test(v))
    return { kind: 'invalid', raw };
  if (/^https?:\/\/[^/?#]+/i.test(v) || /^mailto:[^@\s]+@[^@\s]+$/i.test(v))
    return { kind: 'url', href: v };
  return { kind: 'invalid', raw };
}
/** An external URL that is safe to open, or null. */
export function safeHref(raw: string) {
  const t = linkTarget(raw);
  return t.kind === 'url' ? t.href : null;
}

const LINK = /\[([^\[\]\n]{1,300})\]\(([^()\s]{1,2000})\)/y;
const STRONG = /\*\*([^*\n]{1,2000})\*\*/y;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let plain = '';
  const push = (inline: Inline) => {
    if (plain) out.push({ t: 'text', text: plain });
    plain = '';
    out.push(inline);
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '[') {
      LINK.lastIndex = i;
      const m = LINK.exec(text);
      if (m) {
        push({ t: 'link', text: m[1], to: linkTarget(m[2]) });
        i = LINK.lastIndex;
        continue;
      }
    } else if (c === '*' && text[i + 1] === '*') {
      STRONG.lastIndex = i;
      const m = STRONG.exec(text);
      if (m) {
        push({ t: 'strong', text: m[1] });
        i = STRONG.lastIndex;
        continue;
      }
    }
    plain += c;
    i++;
  }
  if (plain) out.push({ t: 'text', text: plain });
  return out;
}

const IMAGE = /^!\[([^\[\]\n]{0,300})\]\(asset:([0-9a-f]{64})\)$/;

export function parse(body: string): Block[] {
  const lines = body.slice(0, PARSE_MAX).replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let para: string[] = [];
  let list: Inline[][] | null = null;
  const end = () => {
    if (para.length) blocks.push({ t: 'paragraph', inlines: parseInline(para.join(' ')) });
    para = [];
    if (list) blocks.push({ t: 'list', items: list });
    list = null;
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      end();
      continue;
    }
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    if (heading) {
      end();
      blocks.push({
        t: 'heading',
        level: heading[1].length as 1 | 2 | 3,
        inlines: parseInline(heading[2]),
      });
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(line)) {
      end();
      blocks.push({ t: 'divider' });
      continue;
    }
    const image = IMAGE.exec(line);
    if (image) {
      end();
      blocks.push({ t: 'image', alt: image[1], hash: image[2] });
      continue;
    }
    const item = /^[-*]\s+(.+)$/.exec(line);
    if (item) {
      if (para.length) {
        blocks.push({ t: 'paragraph', inlines: parseInline(para.join(' ')) });
        para = [];
      }
      (list ??= []).push(parseInline(item[1]));
      continue;
    }
    if (list) end();
    para.push(line);
  }
  end();
  return blocks;
}

/** Page IDs linked from `blocks`, in first-seen order. */
export function pageLinks(blocks: Block[]) {
  const ids = new Set<string>();
  const scan = (inlines: Inline[]) => {
    for (const x of inlines) if (x.t === 'link' && x.to.kind === 'page') ids.add(x.to.id);
  };
  for (const b of blocks) {
    if (b.t === 'heading' || b.t === 'paragraph') scan(b.inlines);
    else if (b.t === 'list') b.items.forEach(scan);
  }
  return [...ids];
}
/** Asset hashes shown by `blocks`, in first-seen order. */
export function assetRefs(blocks: Block[]) {
  return [...new Set(blocks.flatMap((b) => (b.t === 'image' ? [b.hash] : [])))];
}
/** Invalid link targets in `blocks`, for the editor's warnings. */
export function invalidLinks(blocks: Block[]) {
  const bad: string[] = [];
  const scan = (inlines: Inline[]) => {
    for (const x of inlines) if (x.t === 'link' && x.to.kind === 'invalid') bad.push(x.to.raw);
  };
  for (const b of blocks) {
    if (b.t === 'heading' || b.t === 'paragraph') scan(b.inlines);
    else if (b.t === 'list') b.items.forEach(scan);
  }
  return bad;
}

const label = (s: string, fallback: string) =>
  s
    .replace(/[\[\]\n\r]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300) || fallback;
/** Markup for a link to another page of the site. */
export const pageLinkMarkup = (title: string, pageId: string) =>
  `[${label(title, 'Page')}](page:${pageId})`;
/** Markup for an image, on its own line. */
export function imageMarkup(alt: string, hash: string) {
  if (!HASH.test(hash)) throw Error('Invalid asset hash');
  return `![${label(alt, '')}](asset:${hash})`;
}
/** Plain text of some inlines, for titles and accessibility labels. */
export const inlineText = (inlines: Inline[]) => inlines.map((x) => x.text).join('');
