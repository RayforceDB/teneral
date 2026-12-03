/// <reference lib="dom" />

// A browser-only Markdown subset for untrusted chat text. Every element and attribute is
// chosen here. In particular, images and HTML stay text, and links never embed a resource.
const MAX_TEXT = 64 * 1024;
const MAX_NODES = 1_500;
const MAX_DEPTH = 12;
const MAX_COLUMNS = 32;
const MAX_INLINE_TOKEN = 1_024;
const MAX_INLINE_WORK = 4 * 1024 * 1024;

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/;
const QUOTE = /^ {0,3}>[ \t]?(.*)$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const LIST_ITEM = /^( {0,3})(?:([-+*])|(\d{1,9})[.)])([ \t]+|$)(.*)$/;
const LINK = /^(!?)\[((?:\\[^\n]|[^\]\\\n])*)\]\([ \t]*(?:<([^<>\s\\]*)>|((?:[^()<>\s\\]|\([^()<>\s\\]*\))*))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*\)/;
const AUTOLINK = /^<(https?:\/\/[^\s<>]+)>/i;
const HTML = /^(?:<!--[\s\S]*?-->|<\/?[A-Za-z][\w:-]*(?=[\s/>])(?:"[^"]*"|'[^']*'|[^'">])*>)|^<![A-Z]+[^>]*>/;
const RAW_BLOCK = /^ {0,3}<(script|style|pre|textarea|iframe|object|svg|math)(?=[\s/>]|$)/i;
const COMMENT = /^ {0,3}<!--/;
const INDENTED_CODE = /^(?: {4}|\t)/;
const ESCAPABLE = /^[!-/:-@\[-`{-~]$/;
const ENTITY = /^&(?:#(x[0-9a-f]{1,6}|[0-9]{1,7})|(amp|lt|gt|quot|apos));/i;
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const DIFF_START = /^diff --git /;

type Budget = { nodes: number; inlineWork: number };
const EXHAUSTED = Symbol('rich text budget');

function appendText(parent: HTMLElement, text: string, budget: Budget): void {
  if (text === '') return;
  if (--budget.nodes < 0) throw EXHAUSTED;
  parent.append(text);
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, budget: Budget, text?: string): HTMLElementTagNameMap[K] {
  if (--budget.nodes < 0) throw EXHAUSTED;
  const node = document.createElement(tag);
  if (text !== undefined) appendText(node, text, budget);
  return node;
}

function safeLink(destination: string): string | null {
  // Reject ambiguous spellings before URL can normalize them. Do not resolve relative
  // paths against Keeper's authenticated origin.
  const authority = /^https?:\/\/([^/?#]+)/i.exec(destination)?.[1];
  if (!authority || authority.includes('@') || /[\s\x00-\x1f\x7f\\]/.test(destination)) return null;
  try {
    const url = new URL(destination);
    return url.hostname && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function entity(ref: RegExpExecArray): string {
  if (ref[2] !== undefined) return ENTITIES[ref[2].toLowerCase()]!;
  const value = ref[1]!.toLowerCase();
  const point = value.startsWith('x') ? parseInt(value.slice(1), 16) : Number(value);
  return point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) ? '\ufffd' : String.fromCodePoint(point);
}

function inline(parent: HTMLElement, text: string, budget: Budget, depth = 0, allowLinks = true): void {
  if (depth >= MAX_DEPTH) { appendText(parent, text, budget); return; }
  let plain = '';
  const flush = () => {
    appendText(parent, plain, budget);
    plain = '';
  };
  const emit = (node: HTMLElement) => { flush(); parent.append(node); };
  for (let at = 0; at < text.length;) {
    const char = text[at]!;
    if (char === '\\' && ESCAPABLE.test(text[at + 1] ?? '')) {
      plain += text[at + 1];
      at += 2;
      continue;
    }
    if ((char === '\\' && text[at + 1] === '\n') || (char === '\n' && plain.endsWith('  '))) {
      if (char === '\n') plain = plain.trimEnd();
      emit(element('br', budget));
      at += char === '\n' ? 1 : 2;
      continue;
    }
    if ('[`*_<!&'.includes(char)) {
      const token = text.slice(at, at + MAX_INLINE_TOKEN);
      budget.inlineWork -= token.length;
      if (budget.inlineWork < 0) throw EXHAUSTED;
      if (char === '[' || (char === '!' && token.startsWith('!['))) {
        const match = LINK.exec(token);
        if (match) {
          const [syntax, image, label, angled, bare] = match;
          // Keep the entire image syntax as text, including its destination.
          if (image === '!') plain += syntax;
          else {
            const href = allowLinks ? safeLink(angled ?? bare ?? '') : null;
            if (href !== null) {
              const anchor = element('a', budget);
              anchor.href = href;
              anchor.rel = 'noreferrer noopener';
              inline(anchor, label.trim() === '' ? href : label, budget, depth + 1, false);
              emit(anchor);
            } else {
              flush();
              inline(parent, label || syntax, budget, depth + 1, false);
            }
          }
          at += syntax.length;
          continue;
        }
      }
      if (char === '<') {
        const autolink = AUTOLINK.exec(token);
        if (autolink) {
          const href = allowLinks ? safeLink(autolink[1]!) : null;
          if (href === null) plain += autolink[0];
          else {
            const anchor = element('a', budget, autolink[1]);
            anchor.href = href;
            anchor.rel = 'noreferrer noopener';
            emit(anchor);
          }
          at += autolink[0].length;
          continue;
        }
        const html = HTML.exec(token);
        if (html) {
          plain += html[0];
          at += html[0].length;
          continue;
        }
      }
      if (char === '&') {
        const ref = ENTITY.exec(token);
        if (ref) {
          plain += entity(ref);
          at += ref[0].length;
          continue;
        }
      }
      if (char === '`') {
        const fence = /^`+/.exec(token)![0];
        let close = token.indexOf(fence, fence.length);
        while (close !== -1 && (token[close - 1] === '`' || token[close + fence.length] === '`')) {
          close = token.indexOf(fence, close + 1);
        }
        if (close !== -1) {
          const code = token.slice(fence.length, close).replaceAll('\n', ' ');
          emit(element('code', budget, /^ .* $/.test(code) && code.trim() !== '' ? code.slice(1, -1) : code));
          at += close + fence.length;
          continue;
        }
        plain += fence;
        at += fence.length;
        continue;
      }
      if (char === '*' || char === '_') {
        const run = /^(?:\*+|_+)/.exec(token)![0];
        const intraword = char === '_' && /[\p{L}\p{N}]/u.test(text[at - 1] ?? '');
        if (!intraword && run.length <= 3 && /[^\s]/.test(token[run.length] ?? '')) {
          let close = token.indexOf(run, run.length + 1);
          while (close !== -1 && (/\s|\\/.test(token[close - 1]!) ||
            (char === '_' && /[\p{L}\p{N}]/u.test(token[close + run.length] ?? '')))) {
            close = token.indexOf(run, close + run.length);
          }
          if (close !== -1) {
            const node = element(run.length > 1 ? 'strong' : 'em', budget);
            const content = run.length === 3 ? element('em', budget) : node;
            inline(content, token.slice(run.length, close), budget, depth + 1, allowLinks);
            if (content !== node) node.append(content);
            emit(node);
            at += close + run.length;
            continue;
          }
        }
        plain += run;
        at += run.length;
        continue;
      }
    }
    plain += char;
    at++;
  }
  flush();
}

function tableCells(line: string): string[] {
  const clean = line.trim();
  const cells: string[] = [];
  let start = clean.startsWith('|') ? 1 : 0;
  let code = 0;
  for (let i = start; i < clean.length; i++) {
    if (clean[i] === '\\') { i++; continue; }
    if (clean[i] === '`') {
      let end = i + 1;
      while (clean[end] === '`') end++;
      code = code === 0 ? end - i : code === end - i ? 0 : code;
      i = end - 1;
      continue;
    }
    if (clean[i] !== '|' || code !== 0) continue;
    cells.push(clean.slice(start, i).trim());
    if (cells.length > MAX_COLUMNS) return [];
    start = i + 1;
  }
  if (start < clean.length || cells.length === 0) cells.push(clean.slice(start).trim());
  return cells;
}

function tableHeader(line: string, next: string | undefined): string[] | null {
  if (next === undefined || !line.includes('|') || !/^[\s|:-]+$/.test(next)) return null;
  const headers = tableCells(line);
  const alignment = tableCells(next);
  return headers.length > 0 && headers.length <= MAX_COLUMNS && headers.length === alignment.length &&
    alignment.every((cell) => /^:?-+:?$/.test(cell)) ? headers : null;
}

function addRow(group: HTMLElement, cells: string[], width: number, header: boolean, budget: Budget): void {
  const row = element('tr', budget);
  for (let i = 0; i < width; i++) {
    const cell = element(header ? 'th' : 'td', budget);
    if (header) cell.setAttribute('scope', 'col');
    inline(cell, cells[i] ?? '', budget);
    row.append(cell);
  }
  group.append(row);
}

function codeBlock(lines: string[], language: string, budget: Budget): HTMLElement {
  const pre = element('pre', budget);
  const code = element('code', budget);
  if (/^[a-z0-9][a-z0-9_+#.-]{0,31}$/i.test(language)) code.dataset.language = language.toLowerCase();
  if (language.toLowerCase() !== 'diff' && language.toLowerCase() !== 'patch') {
    appendText(code, lines.join('\n'), budget);
  } else {
    pre.className = 'rich-text-diff';
    let inHunk = false;
    for (const [at, line] of lines.entries()) {
      if (at > 0) appendText(code, '\n', budget);
      if (DIFF_START.test(line)) inHunk = false;
      const hunk = line.startsWith('@@');
      if (hunk) inHunk = true;
      const file = DIFF_START.test(line) || (!inHunk && /^(?:index |--- |\+\+\+ )/.test(line));
      const kind = hunk ? 'hunk' : file ? 'file' : line.startsWith('+') ? 'addition' : line.startsWith('-') ? 'deletion' : null;
      if (kind === null) appendText(code, line, budget);
      else {
        const span = element('span', budget, line);
        span.className = 'diff-' + kind;
        code.append(span);
      }
    }
  }
  pre.append(code);
  return pre;
}

function startsDiff(lines: string[], at: number): boolean {
  return DIFF_START.test(lines[at]!) ||
    (lines[at]!.startsWith('--- ') && lines[at + 1]?.startsWith('+++ ') === true && lines[at + 2]?.startsWith('@@') === true);
}

function startsBlock(lines: string[], at: number): boolean {
  const line = lines[at]!;
  return line.trim() === '' || FENCE.test(line) || HEADING.test(line) || RULE.test(line) ||
    QUOTE.test(line) || LIST_ITEM.test(line) || RAW_BLOCK.test(line) || COMMENT.test(line) ||
    startsDiff(lines, at) || tableHeader(line, lines[at + 1]) !== null;
}

function list(parent: HTMLElement, lines: string[], at: number, first: RegExpExecArray, budget: Budget, depth: number): number {
  const ordered = first[3] !== undefined;
  const output = element(ordered ? 'ol' : 'ul', budget);
  if (ordered && first[3] !== '1') output.setAttribute('start', String(Number(first[3])));
  const indent = first[1]!.length;
  while (at < lines.length) {
    const item = LIST_ITEM.exec(lines[at]!);
    if (!item || RULE.test(lines[at]!) || item[1]!.length !== indent || (item[3] !== undefined) !== ordered) break;
    const body = [item[5]!];
    // An empty marker still accepts an indented continuation.
    const padding = ' '.repeat(Math.max(indent + 2, item[0].length - item[5]!.length));
    at++;
    while (at < lines.length) {
      const next = lines[at]!;
      if (next.trim() === '') body.push('');
      else if (next.startsWith(padding)) body.push(next.slice(padding.length));
      else break;
      at++;
    }
    const li = element('li', budget);
    blocks(li, body, budget, depth + 1);
    output.append(li);
  }
  parent.append(output);
  return at;
}

function blocks(parent: HTMLElement, lines: string[], budget: Budget, depth = 0): void {
  if (depth > MAX_DEPTH) throw EXHAUSTED;
  for (let at = 0; at < lines.length;) {
    const line = lines[at]!;
    if (line.trim() === '') { at++; continue; }
    const fence = FENCE.exec(line);
    if (fence && !(fence[1]![0] === '`' && fence[2]!.includes('`'))) {
      const mark = fence[1]!;
      const indent = line.indexOf(mark);
      const code: string[] = [];
      at++;
      for (; at < lines.length; at++) {
        const closing = FENCE.exec(lines[at]!);
        if (closing?.[1]?.[0] === mark[0] && closing[1]!.length >= mark.length && closing[2]!.trim() === '') break;
        code.push(lines[at]!.slice(Math.min(indent, /^ */.exec(lines[at]!)![0].length)));
      }
      if (at < lines.length) at++;
      parent.append(codeBlock(code, fence[2]!.trim().split(/\s/, 1)[0]!, budget));
      continue;
    }
    if (INDENTED_CODE.test(line)) {
      const code: string[] = [];
      while (at < lines.length) {
        const next = lines[at]!;
        if (INDENTED_CODE.test(next)) code.push(next.replace(INDENTED_CODE, ''));
        else if (next.trim() === '') code.push('');
        else break;
        at++;
      }
      while (code.at(-1) === '') code.pop();
      parent.append(codeBlock(code, '', budget));
      continue;
    }
    if (startsDiff(lines, at)) {
      const start = at++;
      while (at < lines.length && lines[at] !== '') at++;
      parent.append(codeBlock(lines.slice(start, at), 'diff', budget));
      continue;
    }
    const raw = RAW_BLOCK.exec(line);
    const rawEnd = raw ? new RegExp(`</${raw[1]}[ \\t]*>`, 'i') : COMMENT.test(line) ? /-->/ : null;
    if (rawEnd !== null) {
      const start = at++;
      if (!rawEnd.test(line) && !(raw && /^(?:svg|math)$/i.test(raw[1]!) && /\/>\s*$/.test(line))) {
        while (at < lines.length && !rawEnd.test(lines[at++]!)) { /* collect the literal block */ }
      }
      parent.append(element('pre', budget, lines.slice(start, at).join('\n')));
      continue;
    }
    const heading = HEADING.exec(line);
    const underline = !heading && !startsBlock(lines, at) ? SETEXT.exec(lines[at + 1] ?? '') : null;
    if (heading || underline) {
      const level = heading ? heading[1]!.length : underline![1]![0] === '=' ? 1 : 2;
      const node = element(('h' + level) as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6', budget);
      inline(node, heading ? (heading[2] ?? '').replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim() : line.trim(), budget);
      parent.append(node);
      at += heading ? 1 : 2;
      continue;
    }
    if (RULE.test(line)) {
      parent.append(element('hr', budget));
      at++;
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      for (let match: RegExpExecArray | null; at < lines.length && (match = QUOTE.exec(lines[at]!)); at++) quoted.push(match[1]!);
      const quote = element('blockquote', budget);
      blocks(quote, quoted, budget, depth + 1);
      parent.append(quote);
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) { at = list(parent, lines, at, item, budget, depth); continue; }
    const headers = tableHeader(line, lines[at + 1]);
    if (headers !== null) {
      const table = element('table', budget);
      const head = element('thead', budget);
      addRow(head, headers, headers.length, true, budget);
      table.append(head);
      const body = element('tbody', budget);
      at += 2;
      while (at < lines.length && lines[at]!.includes('|') && !startsBlock(lines, at)) {
        const cells = tableCells(lines[at]!);
        if (cells.length === 0) break;
        addRow(body, cells, headers.length, false, budget);
        at++;
      }
      table.append(body);
      parent.append(table);
      continue;
    }
    const start = at++;
    while (at < lines.length && !startsBlock(lines, at) && !SETEXT.test(lines[at + 1] ?? '')) at++;
    const p = element('p', budget);
    inline(p, lines.slice(start, at).join('\n'), budget);
    parent.append(p);
  }
}

/** Render a single message from its raw Markdown, under fixed text, work, node and nesting limits. */
export function renderRichText(text: string): HTMLElement {
  const container = document.createElement('div');
  container.className = 'rich-text';
  const oversized = text.length > MAX_TEXT;
  const bounded = oversized ? text.slice(0, MAX_TEXT).replace(/[\ud800-\udbff]$/, '') : text;
  if (!oversized) {
    try {
      blocks(container, bounded.replace(/\r\n?/g, '\n').split('\n'), { nodes: MAX_NODES, inlineWork: MAX_INLINE_WORK });
      return container;
    } catch (error) {
      if (error !== EXHAUSTED) throw error;
    }
  }
  const plain = document.createElement('pre');
  plain.textContent = bounded;
  const note = document.createElement('p');
  note.className = 'rich-text-limit';
  note.textContent = oversized ? 'Message preview truncated.' : 'Formatting omitted because this message is too complex.';
  container.replaceChildren(plain, note);
  return container;
}
