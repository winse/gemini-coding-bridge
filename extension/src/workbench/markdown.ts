/**
 * Pure native DOM Markdown renderer (`createElement` + `textContent` ONLY — zero `innerHTML`).
 * Safely renders headings, bullet/numbered lists, blockquotes, inline code, bold, and fenced code blocks
 * with a one-click Copy button.
 */
export function renderSafeMarkdown(container: HTMLElement, markdownText: string): void {
  container.replaceChildren();
  const lines = markdownText.split(/\r?\n/);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // 1. Fenced code block
    const fenceMatch = line.match(/^[ \t]*```([a-zA-Z0-9_+-]*)[ \t]*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || 'text';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^[ \t]*```[ \t]*$/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1; // skip closing fence

      const codeText = codeLines.join('\n');
      const wrap = document.createElement('div');
      wrap.className = 'md-code-wrap';

      const head = document.createElement('div');
      head.className = 'md-code-head';
      const langBadge = document.createElement('span');
      langBadge.className = 'md-code-lang';
      langBadge.textContent = lang;
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'md-copy-btn';
      copyBtn.textContent = '复制';
      copyBtn.addEventListener('click', () => {
        void navigator.clipboard?.writeText(codeText);
        copyBtn.textContent = '已复制';
        setTimeout(() => {
          copyBtn.textContent = '复制';
        }, 1200);
      });
      head.append(langBadge, copyBtn);

      const pre = document.createElement('pre');
      pre.className = 'md-code-pre';
      const codeEl = document.createElement('code');
      codeEl.textContent = codeText;
      pre.appendChild(codeEl);

      wrap.append(head, pre);
      container.appendChild(wrap);
      continue;
    }

    // 2. Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 3. Heading (h1-h3)
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const h = document.createElement(level === 1 ? 'h3' : level === 2 ? 'h4' : 'h5');
      h.className = `md-h md-h${level}`;
      appendInlineNodes(h, headingMatch[2]!);
      container.appendChild(h);
      i += 1;
      continue;
    }

    // 4. Unordered / ordered list
    if (/^[ \t]*[-*]\s+/.test(line) || /^[ \t]*\d+\.\s+/.test(line)) {
      const isOrdered = /^[ \t]*\d+\.\s+/.test(line);
      const listEl = document.createElement(isOrdered ? 'ol' : 'ul');
      listEl.className = 'md-list';
      while (
        i < lines.length &&
        (isOrdered ? /^[ \t]*\d+\.\s+/.test(lines[i]!) : /^[ \t]*[-*]\s+/.test(lines[i]!))
      ) {
        const li = document.createElement('li');
        const content = lines[i]!.replace(isOrdered ? /^[ \t]*\d+\.\s+/ : /^[ \t]*[-*]\s+/, '');
        appendInlineNodes(li, content);
        listEl.appendChild(li);
        i += 1;
      }
      container.appendChild(listEl);
      continue;
    }

    // 5. Blockquote
    if (/^>\s?/.test(line)) {
      const bq = document.createElement('blockquote');
      bq.className = 'md-quote';
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^>\s?/, ''));
        i += 1;
      }
      appendInlineNodes(bq, quoteLines.join('\n'));
      container.appendChild(bq);
      continue;
    }

    // 6. Paragraph (collect contiguous plain lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !/^[ \t]*```/.test(lines[i]!) &&
      !/^#{1,3}\s+/.test(lines[i]!) &&
      !/^[ \t]*[-*]\s+/.test(lines[i]!) &&
      !/^[ \t]*\d+\.\s+/.test(lines[i]!) &&
      !/^>\s?/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    const p = document.createElement('p');
    p.className = 'md-p';
    appendInlineNodes(p, paraLines.join('\n'));
    container.appendChild(p);
  }
}

function appendInlineNodes(parent: HTMLElement, text: string): void {
  // Tokenize inline `code`, **bold**, and @path/to/file mentions safely
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|@[a-zA-Z0-9_./\\-]+\.[a-zA-Z0-9_-]+)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
    }
    const tok = match[0]!;
    if (tok.startsWith('`') && tok.endsWith('`')) {
      const code = document.createElement('code');
      code.className = 'md-inline-code';
      code.textContent = tok.slice(1, -1);
      parent.appendChild(code);
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = tok.slice(2, -2);
      parent.appendChild(strong);
    } else if (tok.startsWith('@')) {
      const chip = document.createElement('span');
      chip.className = 'md-file-mention';
      chip.textContent = tok;
      parent.appendChild(chip);
    }
    lastIdx = match.index + tok.length;
  }

  if (lastIdx < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
}
