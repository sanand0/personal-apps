import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderBlocks, renderMarkdown, tagMarkdown, keepWrappers } from '../app/parse.js';

const md = `Intro

<writing-block data-markdown>

Hi **Vikram**,

- one

</writing-block>

<grid data-markdown>

- **39** open

</grid>

> Compare:
> <EMAIL>
> Dear Anand,
> </EMAIL>

<skill name="ideation-protocol" description="a > b">
- IDEATE
</skill>

\`\`\`
<CLAUDE>
\`\`\`

<div>
raw
</div>`;

test('writing blocks, ChatGPT components and pasted <TAG> sections render as labelled sections', () => {
  const { blocks } = renderBlocks(md, keepWrappers);
  assert.equal(blocks.length, 7);
  assert.match(blocks[1], /^<section class="tag t-write" data-tag="writing-block">.*>Writing<.*data-k="0".*<strong>Vikram<\/strong>/s);
  assert.match(blocks[2], /^<section class="tag t-ui"><ul>/);
  assert.doesNotMatch(blocks[2], /tag-copy/);
  assert.match(blocks[3], /^<blockquote>.*<section class="tag t-paste" data-tag="EMAIL">.*data-k="1".*Dear Anand/s);
  assert.match(blocks[4], /skill · ideation-protocol.*<li>IDEATE<\/li>/s);
  assert.match(blocks[5], /<pre.*&lt;CLAUDE&gt;/);
  assert.match(blocks[6], /<p class="raw">&lt;div&gt;/);
});

test('tagMarkdown returns the Markdown of the k-th copyable section', () => {
  assert.equal(tagMarkdown(md, 0, keepWrappers), 'Hi **Vikram**,\n\n- one');
  assert.equal(tagMarkdown(md, 1, keepWrappers), 'Dear Anand,');
  assert.equal(tagMarkdown(md, 2, keepWrappers), '- IDEATE');
  assert.equal(tagMarkdown(md, 3, keepWrappers), undefined);
});

test('details bodies get sections without copy buttons; unclosed tags stay raw', () => {
  assert.match(renderMarkdown('<NOTE>\nx\n</NOTE>'), /t-paste.*NOTE/s);
  assert.doesNotMatch(renderMarkdown('<NOTE>\nx\n</NOTE>'), /tag-copy/);
  assert.match(renderMarkdown('<NOTE>\nx'), /class="raw">&lt;NOTE&gt;/);
});
