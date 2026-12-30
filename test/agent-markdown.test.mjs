import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inlineMarkdown, markdownBlocks, promptMath, safeHref } from '../dist/agent-markdown.js';

test('inline Markdown keeps meaning without raw HTML: strong, emphasis, code and breaks', () => {
  const nodes = inlineMarkdown('**bold** and `x <- 1` and _slow_\nnext');
  assert.deepEqual(nodes.map(n => n.type), ['strong', 'text', 'code', 'text', 'em', 'break', 'text']);
  assert.equal(nodes[0].children[0].text, 'bold');
  assert.equal(nodes[2].text, 'x <- 1');
  assert.equal(nodes[4].children[0].text, 'slow');
  // An identifier is not emphasis.
  assert.deepEqual(inlineMarkdown('gene_name and p_value').map(n => n.type), ['text']);
  // HTML is text, never a node type we would render as markup.
  const html = inlineMarkdown('<script>alert(1)</script>');
  assert.equal(html.length, 1); assert.equal(html[0].type, 'text');
});

test('links are limited to explicit http(s)/mailto targets', () => {
  assert.equal(safeHref('https://example.org/a'), 'https://example.org/a');
  assert.equal(safeHref('mailto:person@example.org'), 'mailto:person@example.org');
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.deepEqual(inlineMarkdown('[site](javascript:alert(1))'), [{ type: 'text', text: 'site' }]);
  const link = inlineMarkdown('[the **result**](https://example.org/r)');
  assert.equal(link[0].type, 'link'); assert.equal(link[0].href, 'https://example.org/r');
  assert.equal(link[0].children[1].type, 'strong');
});

test('blocks keep paragraphs, headings, lists, quotes and fenced code', () => {
  const blocks = markdownBlocks('# Findings\n\nFirst line\nsecond line\n\n- alpha\n- beta\n\n1. inspect\n2. check\n\n> quoted 你好\n\n```r\nx <- 1\n```\n\n---');
  assert.deepEqual(blocks.map(b => b.type), ['heading', 'paragraph', 'list', 'list', 'quote', 'code', 'rule']);
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[1].children.filter(n => n.type === 'break').length, 1);
  assert.deepEqual(blocks[2].items.map(item => item[0].text), ['alpha', 'beta']);
  assert.equal(blocks[3].ordered, true);
  assert.equal(blocks[5].language, 'r'); assert.equal(blocks[5].text, 'x <- 1');
});

test('numbered items with blank lines between them stay one list, and a list keeps its first number', () => {
  const blocks = markdownBlocks('Answers:\n\n1. **q1** six\n\n2. **q3** 0.43\n   from the means\n\n   per strain\n\n3. **q4** four\n\nThe figure shows it.\n\n4. later');
  assert.deepEqual(blocks.map(b => b.type), ['paragraph', 'list', 'paragraph', 'list']);
  assert.equal(blocks[1].items.length, 3);
  assert.equal(blocks[1].start, undefined);
  assert.deepEqual(blocks[1].items[1].filter(n => n.type === 'text').map(n => n.text.trim()), ['0.43', 'from the means', 'per strain']);
  assert.equal(blocks[3].start, 4);
});

test('an unclosed fence renders as code while it streams, never as raw backticks', () => {
  const blocks = markdownBlocks('Reading the data.\n\n```python\nprint("你好")');
  assert.equal(blocks.length, 2); assert.equal(blocks[1].type, 'code');
  assert.equal(blocks[1].text, 'print("你好")');
});

test('inline code is literal and Unicode is preserved', () => {
  const nodes = inlineMarkdown('Use `a ** b` then say 你好');
  const code = nodes.find(node => node.type === 'code');
  assert.equal(code.text, 'a ** b');
  assert.match(nodes.map(n => n.text ?? '').join(''), /你好/);
});

test('TeX consumes its stars and subscripts before Markdown emphasis in Chinese prose', () => {
  const [list] = markdownBlocks(String.raw`- **临界点 $t^*$**：$\tau^*\le\sigma^*$，$\alpha>\theta_{\text{play}}$。
- *路径 $S_0\to S_1\to S_2$*，\(r\in(r_c,1)\)`);
  const [first, second] = list.items;
  assert.equal(first[0].type, 'strong');
  assert.equal(first[0].children[1].tex, 't^*');
  assert.deepEqual(first.filter(n => n.type === 'math').map(n => n.tex), ['\\tau^*\\le\\sigma^*', '\\alpha>\\theta_{\\text{play}}']);
  assert.equal(second[0].children[1].tex, 'S_0\\to S_1\\to S_2');
  assert.equal(second.at(-1).tex, 'r\\in(r_c,1)');
});

test('display equations are isolated from block operators and table pipes stay inside math', () => {
  const blocks = markdownBlocks('解：\n$$\na\n- b\n> c\n$$\n\\[\n\\frac{a}{b}\n\\]\n```math\nx^2\n```\n| A | B |\n|---|---|\n| $|x|$ | $P(a|b)$ |');
  const formulas = blocks.slice(1, 4).map(b => b.children[0]);
  assert.ok(formulas.every(n => n.type === 'math' && n.display));
  assert.deepEqual(formulas.map(n => n.tex), ['a\n- b\n> c', '\\frac{a}{b}', 'x^2']);
  assert.deepEqual(blocks[4].rows[0].map(cell => cell[0].tex), ['|x|', 'P(a|b)']);
  assert.deepEqual(inlineMarkdown('A\n$$x=1$$\nB').map(n => n.type), ['text', 'math', 'text']);
  const align = '\\begin{align*}\na &= 2 \\\\\n- b &= 3\n\\end{align*}';
  assert.deepEqual(markdownBlocks(align)[0].children, [{ type: 'math', text: align, tex: align, display: true }]);
});

test('literal dollars, prices, skills, code and partial streaming output do not become math', () => {
  const source = 'cost $5 to $12, $skill and $other; `$x$` and \\$y\\$';
  assert.deepEqual(inlineMarkdown(source).map(n => n.type), ['text', 'code', 'text']);
  assert.deepEqual(promptMath(source), [source]);
  assert.equal(markdownBlocks('```js\nconst x = "$a$";\n```')[0].type, 'code');
  assert.equal(markdownBlocks('```math\nx^2')[0].type, 'code');
  const opening = '输入 $\\theta_{a}';
  assert.deepEqual(inlineMarkdown(opening), [{ type: 'text', text: opening }]);
  assert.equal(inlineMarkdown(opening + '$')[1].tex, '\\theta_{a}');
  assert.deepEqual(inlineMarkdown('$$x^2$'), [{ type: 'text', text: '$$x^2$' }]);
  const prompt = '/ask $skill\n`$z$` 和 $x_i^*$\n~~~js\n$z$\n~~~';
  const parts = promptMath(prompt);
  assert.deepEqual(parts.filter(p => typeof p !== 'string').map(p => p.tex), ['x_i^*']);
  assert.equal(parts.map(p => typeof p === 'string' ? p : p.text).join(''), prompt);
});

test('a table after a line of prose is a table, with its alignment, code spans holding pipes and short rows filled', () => {
  const blocks = markdownBlocks('Means by month:\n| Month | Mean | `a|b` |\n|---|--:|:-:|\n| May | 23.6 |\n| Jun | 29.4 | x |\nAfter.');
  assert.deepEqual(blocks.map(b => b.type), ['paragraph', 'table', 'paragraph']);
  const table = blocks[1];
  assert.deepEqual(table.align, [null, 'right', 'center']);
  assert.deepEqual(table.head.map(c => c.map(n => n.text).join('')), ['Month', 'Mean', 'a|b']);
  assert.deepEqual(table.rows.map(r => r.map(c => c.map(n => n.text ?? '').join(''))), [['May', '23.6', ''], ['Jun', '29.4', 'x']]);
  assert.deepEqual(markdownBlocks('a | b\nnot a delimiter').map(b => b.type), ['paragraph'], 'pipes alone are prose');
});
