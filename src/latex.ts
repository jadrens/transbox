import katex from 'katex';

export interface Formula {
  start: number;
  end: number;
  tex: string;
  display: boolean;
}

export function* findFormulas(text: string, markdown = false): Generator<Formula> {
  const opener = /\$\$|\\\[|\\\(|\$|\\[^\n]/g;
  const fence = /^[^\S\n]*```[^\n]*(?:\n(?![^\S\n]*```)[^\n]*)*(?:\n[^\S\n]*```[^\n]*)?/;
  const codeOrDestination = /`[^`\n]+`|(?<=\]\()[^)\s]+(?=\))/;
  const tokens = markdown
    ? new RegExp([fence, codeOrDestination, opener].map((re) => re.source).join('|'), 'gm')
    : opener;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(text))) {
    const left = match[0];
    if (left !== '$$' && left !== '\\[' && left !== '\\(' && left !== '$') continue;
    const right = left === '\\[' ? '\\]' : left === '\\(' ? '\\)' : left;
    const start = tokens.lastIndex;
    if (left === '$' && (!text[start] || /\s/.test(text[start]))) continue;
    let braces = 0;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (left === '$' && ch === '\n') break;
      if (braces <= 0 && text.startsWith(right, i)) {
        const end = i + right.length;
        const tex = text.slice(start, i);
        if (
          tex.trim() &&
          (left !== '$' || (text[end] !== '$' && !/\s$/.test(tex) && !/\d/.test(text[end] ?? '')))
        ) {
          yield { start: match.index, end, tex, display: left === '$$' || left === '\\[' };
          tokens.lastIndex = end;
        }
        break;
      }
      if (ch === '\\') i++;
      else if (ch === '{') braces++;
      else if (ch === '}') braces--;
    }
  }
}

export function appendFormula(parent: HTMLElement | DocumentFragment, formula: Formula, raw: string): void {
  const doc = parent.ownerDocument;
  const math = doc.createElement('span');
  try {
    katex.render(formula.tex, math, {
      output: 'mathml',
      displayMode: formula.display,
      trust: false,
      strict: 'ignore',
      maxSize: 20,
    });
    if (formula.display) math.style.cssText = 'display:block;overflow-x:auto';
    parent.appendChild(math);
  } catch (err) {
    if (!(err instanceof katex.ParseError)) throw err;
    parent.appendChild(doc.createTextNode(raw));
  }
}

export function renderLatex(container: HTMLElement, text: string): void {
  const doc = container.ownerDocument;
  const frag = doc.createDocumentFragment();
  let end = 0;
  for (const formula of findFormulas(text)) {
    if (end < formula.start) frag.appendChild(doc.createTextNode(text.slice(end, formula.start)));
    appendFormula(frag, formula, text.slice(formula.start, formula.end));
    end = formula.end;
  }
  if (end === 0) {
    container.textContent = text;
    return;
  }
  if (end < text.length) frag.appendChild(doc.createTextNode(text.slice(end)));
  container.replaceChildren(frag);
}
