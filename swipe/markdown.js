import { lexer } from '/shared/vendor/marked.esm.js';

export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

// Deck links are written from Plutonium's point of view: relative paths start at the launcher's root,
// where Tailscale Serve mounts the home directory at /~/ (not at /swipe/, on the apps' :8443 origin).
export const home = location.protocol === 'https:' ? `https://${location.hostname}/` : `${location.origin}/`;
const CHATS = /^\/~\/Documents\/(chatgpt|claude)\/([^/]+\.md)$/;
const TEXT = /\.(md|markdown|jsonl?|ndjson|ya?ml|toml|txt|csv|tsv|log|ini|py|m?js|ts|sh|ps1|css|sql|xml)$/i;

// A home-directory file opens where it reads best: a chat transcript in Chats, other text in the
// launcher's viewer (same origin as /~/, so it can fetch the file), anything else as is.
// `missing` holds home paths the server found absent on Plutonium (often files only on Graphene): no link, no 404.
export function resolve(href, missing) {
  try {
    const url = new URL(href, home);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return;
    if (url.hostname !== location.hostname || !url.pathname.startsWith('/~/')) return url;
    if (missing?.includes(decodeURIComponent(url.pathname))) return null;
    const chat = CHATS.exec(url.pathname);
    if (chat) return new URL(`/chats/#/f/${chat[1]}/${chat[2]}`, location.origin);
    if (TEXT.test(url.pathname)) return new URL(`view?f=${encodeURIComponent(url.pathname)}${url.hash}`, home);
    return url;
  } catch {
    return undefined;
  }
}

export function reference(label, href, missing) {
  const url = resolve(href, missing);
  if (url === null) {
    const note = element('span', label, 'missing');
    note.title = `Not on Plutonium: ${href}`;
    return note;
  }
  if (!url) return element('span', label);
  const link = element('a', label);
  link.href = url.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

export function markdown(text, missing) {
  const output = document.createDocumentFragment();
  const render = (tokens, parent) => {
    for (const token of tokens) {
      const tags = { paragraph: 'p', heading: 'h3', strong: 'strong', em: 'em', del: 'del',
        blockquote: 'blockquote', codespan: 'code', code: 'pre', br: 'br', hr: 'hr' };
      if (token.type === 'space') continue;
      if (token.type === 'link') {
        parent.append(reference(token.text, token.href, missing));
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
