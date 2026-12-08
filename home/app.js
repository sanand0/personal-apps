const config = document.getElementById('shortcuts');
const groups = document.getElementById('groups');
const icons = new Set(['chats', 'swipe', 'terminal', 'folder']);
const ns = 'http://www.w3.org/2000/svg';

function shortcut(item) {
  if (typeof item?.name !== 'string' || typeof item.url !== 'string') return;
  let url;
  try { url = new URL(item.url, location.href); } catch { return; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
  const anchor = document.createElement('a');
  anchor.href = url.href;
  if (icons.has(item.icon)) {
    const icon = document.createElementNS(ns, 'svg');
    const use = document.createElementNS(ns, 'use');
    icon.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '/icons.svg#' + item.icon);
    icon.append(use);
    anchor.append(icon);
  }
  const name = document.createElement('strong');
  name.textContent = item.name;
  anchor.append(name);
  if (item.description) {
    const description = document.createElement('span');
    description.textContent = item.description;
    anchor.append(description);
  }
  return anchor;
}

try {
  for (const [name, items] of Object.entries(JSON.parse(config.textContent))) {
    if (!Array.isArray(items)) continue;
    const section = document.createElement('section');
    const heading = document.createElement('h2');
    heading.textContent = name;
    const links = document.createElement('div');
    links.className = items.some((item) => item?.description || item?.icon) ? 'cards' : 'shortcuts';
    links.append(...items.map(shortcut).filter(Boolean));
    section.append(heading, links);
    groups.append(section);
  }
} catch {
  groups.textContent = 'The shortcuts JSON in index.html needs a correction.';
}

const root = document.documentElement;
const theme = localStorage.getItem('home-theme');
if (theme) root.dataset.theme = theme;
document.getElementById('theme').onclick = () => {
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  localStorage.setItem('home-theme', root.dataset.theme);
};
