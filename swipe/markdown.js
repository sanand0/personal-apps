import { lexer } from '/shared/vendor/marked.esm.js';

export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function reference(label, href) {
  const node = element('span', label);
  try {
    const url = new URL(href, location.href);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return node;
    const link = element('a', label);
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  } catch {
    return node;
  }
}

export function markdown(text) {
  const output = document.createDocumentFragment();
  const render = (tokens, parent) => {
    for (const token of tokens) {
      const tags = { paragraph: 'p', heading: 'h3', strong: 'strong', em: 'em', del: 'del',
        blockquote: 'blockquote', codespan: 'code', code: 'pre', br: 'br', hr: 'hr' };
      if (token.type === 'space') continue;
      if (token.type === 'link') {
        parent.append(reference(token.text, token.href));
      } else if (token.type === 'list') {
        const list = element(token.ordered ? 'ol' : 'ul');
        for (const item of token.items) {
          const line = element('li');
          render(item.tokens, line);
          list.append(line);
        }
        parent.append(list);
      } else if (tags[token.type]) {
        const node = element(tags[token.type]);
        if (token.tokens) render(token.tokens, node);
        else if (token.text) node.textContent = token.text;
        parent.append(node);
      } else if (token.tokens) {
        render(token.tokens, parent);
      } else {
        parent.append(document.createTextNode(token.text ?? token.raw ?? ''));
      }
    }
  };
  render(lexer(text), output);
  return output;
}
