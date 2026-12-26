export type MarkdownSelectionResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'markdown'; readonly markdown: string }
  | { readonly kind: 'unreliable'; readonly reason: string };

function serializeInlineChildren(node: Node): string {
  let out = '';
  for (const child of Array.from(node.childNodes)) {
    out += serializeInlineNode(child);
  }
  return out;
}

function serializeInlineNode(node: Node): string {
  if (node.nodeType === 3 /* TEXT_NODE */) {
    return node.textContent || '';
  }
  if (node.nodeType !== 1 /* ELEMENT_NODE */) {
    return '';
  }
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();

  // Skip copy-code button chrome inside SafeMarkdown CodeBlock
  if (tag === 'button') return '';

  switch (tag) {
    case 'strong':
    case 'b': {
      const inner = serializeInlineChildren(el).trim();
      return inner ? `**${inner}**` : '';
    }
    case 'em':
    case 'i': {
      const inner = serializeInlineChildren(el).trim();
      return inner ? `*${inner}*` : '';
    }
    case 'del':
    case 's': {
      const inner = serializeInlineChildren(el).trim();
      return inner ? `~~${inner}~~` : '';
    }
    case 'code': {
      const text = el.textContent || '';
      return text ? `\`${text.replace(/`/g, '\\`')}\`` : '';
    }
    case 'a': {
      const href = (el.getAttribute('href') || '').trim();
      const label = serializeInlineChildren(el).trim() || href;
      if (href && /^https?:\/\/|^mailto:/i.test(href)) {
        return `[${label}](${href})`;
      }
      return label;
    }
    case 'br':
      return '\n';
    default:
      return serializeInlineChildren(el);
  }
}

function serializeList(listEl: HTMLElement, ordered: boolean, depth: number): string {
  const lines: string[] = [];
  const indent = '  '.repeat(depth);
  const startAttr = ordered ? parseInt(listEl.getAttribute('start') || '1', 10) : 1;
  let idx = Number.isFinite(startAttr) && startAttr >= 1 ? startAttr : 1;

  for (const child of Array.from(listEl.children)) {
    if (child.tagName.toLowerCase() !== 'li') continue;
    const prefix = ordered ? `${idx++}. ` : '- ';
    const inlineParts: string[] = [];
    const nestedBlocks: string[] = [];

    for (const liChild of Array.from(child.childNodes)) {
      if (liChild.nodeType === 1) {
        const liTag = (liChild as HTMLElement).tagName.toLowerCase();
        if (liTag === 'ul') {
          nestedBlocks.push(serializeList(liChild as HTMLElement, false, depth + 1));
          continue;
        }
        if (liTag === 'ol') {
          nestedBlocks.push(serializeList(liChild as HTMLElement, true, depth + 1));
          continue;
        }
        if (liTag === 'p') {
          inlineParts.push(serializeInlineChildren(liChild).trim());
          continue;
        }
      }
      inlineParts.push(serializeInlineNode(liChild));
    }

    const head = inlineParts.join('').replace(/\s+/g, ' ').trim();
    if (head) lines.push(`${indent}${prefix}${head}`);
    for (const nb of nestedBlocks) {
      if (nb.trim()) lines.push(nb);
    }
  }

  return lines.join('\n');
}

function serializeTable(tableEl: HTMLElement): string {
  const rows: string[][] = [];
  for (const tr of Array.from(tableEl.querySelectorAll('tr'))) {
    const cells = Array.from(tr.children)
      .filter((c) => {
        const t = c.tagName.toLowerCase();
        return t === 'th' || t === 'td';
      })
      .map((c) => serializeInlineChildren(c).replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim());
    if (cells.length > 0) rows.push(cells);
  }
  if (rows.length === 0) return '';
  const colCount = Math.max(...rows.map((r) => r.length));
  const norm = rows.map((r) => {
    const copy = [...r];
    while (copy.length < colCount) copy.push('');
    return `| ${copy.join(' | ')} |`;
  });
  const sep = `| ${Array(colCount).fill('---').join(' | ')} |`;
  if (norm.length === 1) return `${norm[0]}\n${sep}`;
  return [norm[0], sep, ...norm.slice(1)].join('\n');
}

function serializeBlocks(container: Node): string {
  const blocks: string[] = [];
  let inlineBuffer = '';

  const flushInline = () => {
    const trimmed = inlineBuffer.trim();
    if (trimmed) blocks.push(trimmed);
    inlineBuffer = '';
  };

  for (const child of Array.from(container.childNodes)) {
    if (child.nodeType === 3) {
      inlineBuffer += child.textContent || '';
      continue;
    }
    if (child.nodeType !== 1) continue;
    const el = child as HTMLElement;
    const tag = el.tagName.toLowerCase();

    if (tag === 'button') continue;

    if (/^h[1-6]$/.test(tag)) {
      flushInline();
      const level = Number(tag.slice(1));
      const text = serializeInlineChildren(el).trim();
      if (text) blocks.push(`${'#'.repeat(level)} ${text}`);
      continue;
    }

    if (tag === 'p') {
      flushInline();
      const text = serializeInlineChildren(el).trim();
      if (text) blocks.push(text);
      continue;
    }

    if (tag === 'ul') {
      flushInline();
      const md = serializeList(el, false, 0);
      if (md) blocks.push(md);
      continue;
    }

    if (tag === 'ol') {
      flushInline();
      const md = serializeList(el, true, 0);
      if (md) blocks.push(md);
      continue;
    }

    if (tag === 'blockquote') {
      flushInline();
      const inner = serializeBlocks(el);
      if (inner) {
        blocks.push(
          inner
            .split('\n')
            .map((l) => `> ${l}`)
            .join('\n')
        );
      }
      continue;
    }

    if (tag === 'pre') {
      flushInline();
      const codeEl = el.querySelector('code');
      const codeText = (codeEl ? codeEl.textContent : el.textContent) || '';
      if (codeText.trim()) {
        blocks.push(`\`\`\`\n${codeText.replace(/\n$/, '')}\n\`\`\``);
      }
      continue;
    }

    if (tag === 'table') {
      flushInline();
      const md = serializeTable(el);
      if (md) blocks.push(md);
      continue;
    }

    if (tag === 'hr') {
      flushInline();
      blocks.push('---');
      continue;
    }

    if (tag === 'div' || tag === 'section' || tag === 'article') {
      flushInline();
      const nested = serializeBlocks(el);
      if (nested) blocks.push(nested);
      continue;
    }

    inlineBuffer += serializeInlineNode(el);
  }

  flushInline();
  return blocks.join('\n\n').trim();
}

function closestTag(node: Node | null, container: HTMLElement, tags: readonly string[]): HTMLElement | null {
  let cur: Node | null = node;
  while (cur && cur !== container) {
    if (cur.nodeType === 1) {
      const t = (cur as HTMLElement).tagName.toLowerCase();
      if (tags.includes(t)) return cur as HTMLElement;
    }
    cur = cur.parentNode;
  }
  return null;
}

/**
 * Extracts selected content from a rendered `SafeMarkdown` container while preserving
 * Markdown structure (headings, lists, bold/italic, links, tables, code blocks).
 *
 * Returns `{ kind: 'unreliable' }` instead of silently falling back to stripped plain text
 * if the selection cuts across an unserializable fragment (e.g., partial table cells without
 * a complete table context).
 */
export function extractSelectedMarkdownFromContainer(
  container: HTMLElement,
  selection: Selection | null
): MarkdownSelectionResult {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return { kind: 'none' };
  }

  const range = selection.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) {
    return { kind: 'none' };
  }

  const plainText = selection.toString().trim();
  if (!plainText) {
    return { kind: 'none' };
  }

  // Detect partial table selection where start/end are inside table cells without selecting the table
  const startCell = closestTag(range.startContainer, container, ['td', 'th']);
  const endCell = closestTag(range.endContainer, container, ['td', 'th']);
  const startTable = closestTag(range.startContainer, container, ['table']);
  const endTable = closestTag(range.endContainer, container, ['table']);
  if ((startCell || endCell) && (startTable !== endTable || !range.cloneContents().querySelector('table'))) {
    // Allow plain single-cell text selection if both start and end are inside the same cell
    if (!(startCell && startCell === endCell)) {
      return {
        kind: 'unreliable',
        reason: 'PARTIAL_TABLE_SELECTION',
      };
    }
  }

  const fragment = range.cloneContents();

  // If the selection is entirely inside a single heading, list item, or inline formatting element,
  // wrap the cloned fragment so its semantic tag is preserved!
  const ancestorHeading = closestTag(range.commonAncestorContainer, container, ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
  const ancestorStrong = closestTag(range.commonAncestorContainer, container, ['strong', 'b']);
  const ancestorEm = closestTag(range.commonAncestorContainer, container, ['em', 'i']);
  const ancestorLink = closestTag(range.commonAncestorContainer, container, ['a']);
  const ancestorLi = closestTag(range.commonAncestorContainer, container, ['li']);
  const ancestorList = closestTag(range.commonAncestorContainer, container, ['ul', 'ol']);

  const computeOrderedStartIndex = (listEl: HTMLElement, startNode: Node): number => {
    const startLi = closestTag(startNode, listEl, ['li']);
    if (!startLi) return 1;
    let index = 1;
    for (const child of Array.from(listEl.children)) {
      if (child.tagName.toLowerCase() !== 'li') continue;
      if (child === startLi) return index;
      index += 1;
    }
    return 1;
  };

  const wrapper = document.createElement('div');
  if (ancestorHeading && !fragment.querySelector('h1,h2,h3,h4,h5,h6')) {
    const h = document.createElement(ancestorHeading.tagName.toLowerCase());
    h.appendChild(fragment);
    wrapper.appendChild(h);
  } else if (ancestorLink && !fragment.querySelector('a')) {
    const a = document.createElement('a');
    const href = ancestorLink.getAttribute('href');
    if (href) a.setAttribute('href', href);
    a.appendChild(fragment);
    wrapper.appendChild(a);
  } else if (ancestorStrong && !fragment.querySelector('strong,b')) {
    const s = document.createElement('strong');
    s.appendChild(fragment);
    wrapper.appendChild(s);
  } else if (ancestorEm && !fragment.querySelector('em,i')) {
    const e = document.createElement('em');
    e.appendChild(fragment);
    wrapper.appendChild(e);
  } else if (ancestorLi && !fragment.querySelector('ul,ol,li')) {
    const parentList = closestTag(ancestorLi.parentNode, container, ['ul', 'ol']);
    const listTag = parentList ? parentList.tagName.toLowerCase() : 'ul';
    const list = document.createElement(listTag);
    if (listTag === 'ol' && parentList) {
      const startNum = computeOrderedStartIndex(parentList, range.startContainer);
      if (startNum > 1) list.setAttribute('start', String(startNum));
    }
    const li = document.createElement('li');
    li.appendChild(fragment);
    list.appendChild(li);
    wrapper.appendChild(list);
  } else if (
    ancestorList &&
    Array.from(fragment.children).some((c) => c.tagName.toLowerCase() === 'li')
  ) {
    // R3: Selection starts and ends inside one <ul> or <ol>, so cloned fragment holds top-level <li>
    // elements without their parent list container. Re-wrap in the matching list element and preserve <ol start>.
    const listTag = ancestorList.tagName.toLowerCase();
    const list = document.createElement(listTag);
    if (listTag === 'ol') {
      const startNum = computeOrderedStartIndex(ancestorList, range.startContainer);
      if (startNum > 1) list.setAttribute('start', String(startNum));
    }
    list.appendChild(fragment);
    wrapper.appendChild(list);
  } else {
    wrapper.appendChild(fragment);
  }

  // Guard against orphaned td/th/tr/tbody without a table wrapper
  if (wrapper.querySelector('td,th,tr') && !wrapper.querySelector('table')) {
    return {
      kind: 'unreliable',
      reason: 'ORPHANED_TABLE_NODES',
    };
  }

  const markdown = serializeBlocks(wrapper);
  if (!markdown) {
    return {
      kind: 'unreliable',
      reason: 'EMPTY_SERIALIZATION',
    };
  }

  return { kind: 'markdown', markdown };
}
