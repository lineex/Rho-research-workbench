import { memo, useLayoutEffect, useRef } from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import './markdown-math.css';
import type { Formula } from '../src/agent-markdown.js';

// KaTeX owns only the contents of this span. Never interpret message text as
// HTML or share macros across expressions. Keep unreadable TeX as source.
export default memo(function Typeset({ tex, display, text }: Formula) {
  const host = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = host.current!;
    if (tex.length <= 16_384) {
      try {
        katex.render(tex, el, {
          displayMode: display, output: 'htmlAndMathml', trust: false,
          throwOnError: true, strict: 'ignore', maxSize: 20, maxExpand: 500,
          macros: { '\\*': '\\ast' },
        });
        return;
      } catch { /* A malformed expression must not hide the surrounding answer. */ }
    }
    el.textContent = text;
  }, [tex, display, text]);
  return <span ref={host} className={display ? 'md-math md-math-display' : 'md-math'} dir="ltr" />;
});
