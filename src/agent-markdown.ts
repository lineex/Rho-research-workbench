// The Agent writes Markdown; the panel reads it as prose, lists and code. This
// parser produces a small token tree with no raw HTML. Links are limited to an
// explicit http(s)/mailto target. File references carry no navigable URL. A
// project view must resolve them against its own inventory. Unicode is preserved.
export type Formula = { type: 'math'; text: string; tex: string; display: boolean };
export type Inline =
  | Formula
  | { type: 'text'; text: string }
  | { type: 'break' }
  | { type: 'strong'; children: Inline[] }
  | { type: 'em'; children: Inline[] }
  | { type: 'code'; text: string }
  | { type: 'file'; path: string; image: boolean; children: Inline[] }
  | { type: 'link'; href: string; children: Inline[] };
export type Block =
  | { type: 'paragraph'; children: Inline[] }
  | { type: 'heading'; level: number; children: Inline[] }
  | { type: 'code'; text: string; language: string | null }
  | { type: 'list'; ordered: boolean; start?: number; items: Inline[][] }
  | { type: 'quote'; children: Inline[] }
  | { type: 'table'; align: Array<'left' | 'center' | 'right' | null>; head: Inline[][]; rows: Inline[][][] }
  | { type: 'rule' };

export function safeHref(value: string) {
  const url = value.trim();
  return /^(https?:\/\/|mailto:)/i.test(url) ? url : null;
}
const displayEnvironment = /^\\begin\{((?:equation|align|alignat|gather)\*?)\}/;
// Read TeX before Markdown consumes its *, _, backslashes or table separators.
// A dollar amount followed by another price (or a skill) isn't a formula.
function mathAt(source: string, start: number): Formula | undefined {
  if (source[start] !== '$' && source[start] !== '\\') return;
  if (source.startsWith('\\begin{', start)) {
    const env = displayEnvironment.exec(source.slice(start))?.[1];
    if (!env) return;
    const close = `\\end{${env}}`, end = source.indexOf(close, start);
    if (end < 0) return;
    const tex = source.slice(start, end + close.length);
    if (!tex.includes('`')) return { type: 'math', text: tex, tex, display: true };
    return;
  }
  const pair = source.slice(start, start + 2);
  const close = pair === '\\(' ? '\\)' : pair === '\\[' ? '\\]' : pair === '$$' ? '$$' : source[start] === '$' ? '$' : '';
  if (!close) return;
  const from = start + close.length;
  if (close === '$' && /\s/.test(source[from] ?? '')) return;
  const display = close === '$$' || close === '\\]';
  for (let i = from; i < source.length; i++) {
    if (source[i] === '`' || (!display && source[i] === '\n')) return;
    if (source.startsWith(close, i)) {
      if (close === '$' && (/\s/.test(source[i - 1]) || /\d/.test(source[i + 1] ?? ''))) return;
      const tex = source.slice(from, i).trim();
      if (!tex) return;
      return { type: 'math', text: source.slice(start, i + close.length), tex, display };
    }
    if (source[i] === '\\') {
      if (pair[0] === '\\' && source.startsWith(pair, i)) return;
      i++;
    }
  }
}

// Prompts retain their original whitespace, skill labels and literal Markdown.
// Only paired math outside code is typeset; never rewrite the underlying message.
export function promptMath(source: string): (string | Formula)[] {
  const parts: (string | Formula)[] = [];
  let last = 0;
  for (let i = 0; i < source.length;) {
    if (source[i] === '`' || source.startsWith('~~~', i)) {
      const fence = /^(?:`+|~+)/.exec(source.slice(i))![0];
      const end = source.indexOf(fence, i + fence.length);
      if (end < 0) break;
      i = end + fence.length; continue;
    }
    const formula = mathAt(source, i);
    if (!formula) { i += source[i] === '\\' || source.startsWith('$$', i) ? 2 : 1; continue; }
    if (i > last) parts.push(source.slice(last, i));
    parts.push(formula);
    i += formula.text.length;
    last = i;
  }
  if (last < source.length) parts.push(source.slice(last));
  return parts;
}

function findClosing(source: string, from: number, marker: string) {
  for (let i = from; i < source.length; i++) {
    const formula = mathAt(source, i);
    if (formula) { i += formula.text.length - 1; continue; }
    if (source[i] === '\\') { i++; continue; }
    if (!source.startsWith(marker, i)) continue;
    if (i === from) return -1;
    // A closing underscore followed by an identifier character still belongs to it.
    if (marker === '_' && /[A-Za-z0-9]/.test(source[i + marker.length] ?? '')) continue;
    return i;
  }
  return -1;
}
export function inlineMarkdown(source: string): Inline[] {
  const out: Inline[] = [];
  let text = '';
  const flush = () => { if (text) { out.push({ type: 'text', text }); text = ''; } };
  for (let i = 0; i < source.length;) {
    const char = source[i];
    const formula = mathAt(source, i);
    if (formula) {
      flush();
      if (formula.display && out.at(-1)?.type === 'break') out.pop();
      out.push(formula);
      i += formula.text.length;
      if (formula.display && source[i] === '\n') i++;
      continue;
    }
    if (source.startsWith('$$', i)) { text += '$$'; i += 2; continue; }
    if (char === '\\' && i + 1 < source.length && /[\\$`*_{}[\]()#+\-.!>]/.test(source[i + 1])) { text += source[i + 1]; i += 2; continue; }
    if (char === '\n') { flush(); out.push({ type: 'break' }); i++; continue; }
    if (char === '`') {
      const ticks = /^`+/.exec(source.slice(i))![0], end = source.indexOf(ticks, i + ticks.length);
      if (end >= 0) { flush(); out.push({ type: 'code', text: source.slice(i + ticks.length, end) }); i = end + ticks.length; continue; }
    }
    if (char === '*' || char === '_') {
      // An underscore inside an identifier is not an emphasis opener.
      if (char === '_' && /[A-Za-z0-9]/.test(source[i - 1] ?? '')) { text += char; i++; continue; }
      const double = source[i + 1] === char, marker = double ? char + char : char;
      const end = findClosing(source, i + marker.length, marker);
      if (end >= 0) {
        flush();
        const children = inlineMarkdown(source.slice(i + marker.length, end));
        out.push(double ? { type: 'strong', children } : { type: 'em', children });
        i = end + marker.length; continue;
      }
    }
    if (char === ':' && /^:{1,2}codex-file-citation\{/.test(source.slice(i))) {
      const citation = /^:{1,2}codex-file-citation\{([^{}\n]*)\}/.exec(source.slice(i));
      const path = citation && /(?:^|\s)path="([^"\n]+)"/.exec(citation[1])?.[1];
      if (citation && path) {
        flush();
        out.push({ type: 'file', path, image: false, children: [{ type: 'text', text: path.split(/[/\\]/).at(-1)! }] });
        i += citation[0].length; continue;
      }
    }
    const image = char === '!' && source[i + 1] === '[';
    if (char === '[' || image) {
      const start = i + (image ? 2 : 1);
      const close = source.indexOf(']', start);
      if (close > i && source[close + 1] === '(') {
        // Balance parentheses so a URL target may itself contain them.
        let end = close + 2, depth = 1;
        for (; end < source.length; end++) {
          if (source[end] === '(') depth++;
          else if (source[end] === ')' && --depth === 0) break;
        }
        if (depth === 0) {
          const target = source.slice(close + 2, end).trim(), href = safeHref(target);
          const children = inlineMarkdown(source.slice(start, close));
          flush();
          if (href) out.push({ type: 'link', href, children });
          else if (target && !/^(?:[a-z][\w+.-]*:|[/\\]{2}|#)/i.test(target.replace(/^[a-z]:[/\\]/i, '/')))
            out.push({ type: 'file', path: target, image, children });
          else out.push(...children);
          i = end + 1; continue;
        }
      }
    }
    text += char; i++;
  }
  flush();
  return out;
}
// A table row's cells: split on pipes outside code and math, without the outer pipes.
function cells(line: string) {
  const out: string[] = [];
  let cell = '', ticks = 0;
  const text = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const formula = !ticks && mathAt(text, i);
    if (formula) { cell += formula.text; i += formula.text.length - 1; continue; }
    if (char === '\\' && text[i + 1] === '|') { cell += '|'; i++; continue; }
    if (char === '`') ticks = ticks ? 0 : 1;
    if (char === '|' && !ticks) { out.push(cell.trim()); cell = ''; continue; }
    cell += char;
  }
  out.push(cell.trim());
  return out;
}
const delimiter = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
// A header row with pipes, then a row of dashes with as many cells.
const startsTable = (line: string, next: string | undefined) => line.includes('|') && next !== undefined && delimiter.test(next) && next.includes('-') && cells(line).length === cells(next).length;
const startsBlock = (line: string) => /^(#{1,6})\s+/.test(line) || /^(```+|~~~+)/.test(line) || /^ {0,3}>/.test(line) || /^ {0,3}([-*+]|\d+[.)])\s+/.test(line) || /^ {0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(line);
// A display may contain blank lines and operators such as "- " or ">" at
// the start of a line. Do not turn those lines into Markdown lists or quotes.
function displayFence(line: string) {
  const token = line.trim();
  if (token === '$$') return '$$';
  if (token === '\\[') return '\\]';
  const env = displayEnvironment.exec(token);
  return env && env[0] === token ? `\\end{${env[1]}}` : '';
}
// A fence that has not been closed yet is still code: streaming shows the block
// as it arrives rather than flashing raw backticks until the last chunk.
export function markdownBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n'), blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const fence = /^(```+|~~~+)\s*([^\s`]*)\s*$/.exec(line);
    if (fence) {
      // The closing fence must use at least as many of the same characters.
      const close = new RegExp('^' + (fence[1][0] === '`' ? '`' : '~') + '{' + fence[1].length + ',}\\s*$'), body: string[] = [];
      i++;
      while (i < lines.length && !close.test(lines[i])) { body.push(lines[i]); i++; }
      if (i < lines.length) {
        i++;
        if (fence[2] === 'math' && body.join('').trim()) {
          blocks.push({ type: 'paragraph', children: [{ type: 'math', text: [line, ...body, lines[i - 1]].join('\n'), tex: body.join('\n'), display: true }] });
          continue;
        }
      }
      blocks.push({ type: 'code', text: body.join('\n'), language: fence[2] || null });
      continue;
    }
    const close = displayFence(line);
    if (close) {
      let end = i + 1;
      while (end < lines.length && lines[end].trim() !== close && !/^(```|~~~)/.test(lines[end]) && !displayFence(lines[end])) end++;
      if (end < lines.length && lines[end].trim() === close) {
        const text = lines.slice(i, end + 1).join('\n').trim();
        blocks.push({ type: 'paragraph', children: inlineMarkdown(text) });
        i = end + 1; continue;
      }
    }
    if (startsTable(line, lines[i + 1])) {
      const head = cells(line), width = head.length;
      const align = cells(lines[i + 1]).map(c => c.startsWith(':') && c.endsWith(':') ? 'center' as const : c.endsWith(':') ? 'right' as const : c.startsWith(':') ? 'left' as const : null);
      const rows: Inline[][][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        const row = cells(lines[i]);
        rows.push(Array.from({ length: width }, (_, c) => inlineMarkdown(row[c] ?? '')));
        i++;
      }
      blocks.push({ type: 'table', align, head: head.map(c => inlineMarkdown(c)), rows });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) { blocks.push({ type: 'heading', level: heading[1].length, children: inlineMarkdown(heading[2].trim()) }); i++; continue; }
    if (/^ {0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { blocks.push({ type: 'rule' }); i++; continue; }
    if (/^ {0,3}>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^ {0,3}>/.test(lines[i])) { body.push(lines[i].replace(/^ {0,3}>\s?/, '')); i++; }
      blocks.push({ type: 'quote', children: inlineMarkdown(body.join('\n')) });
      continue;
    }
    const item = /^ {0,3}([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      const ordered = /^\d/.test(item[1]), items: Inline[][] = [];
      const marker = (text: string | undefined) => text === undefined ? null : /^ {0,3}([-*+]|\d+[.)])\s+(.*)$/.exec(text);
      const indented = (text: string | undefined) => text !== undefined && /^\s{2,}\S/.test(text) && !/^\s*([-*+]|\d+[.)])\s+/.test(text);
      while (i < lines.length) {
        const next = marker(lines[i]);
        if (!next || /^\d/.test(next[1]) !== ordered) break;
        const parts = [next[2]];
        i++;
        for (;;) {
          if (indented(lines[i])) { parts.push(lines[i].trim()); i++; continue; }
          // Blank lines inside a list: the item goes on when an indented line follows, and the
          // list goes on when another item of its kind follows, as Markdown reads a loose list.
          let blank = i; while (blank < lines.length && !lines[blank].trim()) blank++;
          if (blank > i && indented(lines[blank])) { parts.push(''); i = blank; continue; }
          const after = marker(lines[blank]);
          if (blank > i && after && /^\d/.test(after[1]) === ordered) i = blank;
          break;
        }
        items.push(inlineMarkdown(parts.join('\n')));
      }
      blocks.push({ type: 'list', ordered, ...(ordered && parseInt(item[1], 10) !== 1 ? { start: parseInt(item[1], 10) } : {}), items });
      continue;
    }
    const body = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !displayFence(lines[i]) && !startsBlock(lines[i]) && !startsTable(lines[i], lines[i + 1])) { body.push(lines[i].trim()); i++; }
    blocks.push({ type: 'paragraph', children: inlineMarkdown(body.join('\n')) });
  }
  return blocks;
}
