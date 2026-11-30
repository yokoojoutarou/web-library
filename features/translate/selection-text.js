// Convert rendered math to one readable expression without selecting text outside the user's range.
(() => {
    const renderers = '.katex, mjx-container, .MathJax, .MathJax_SVG, .MathJax_CHTML';
    const mathSelector = `math, ${renderers}`;

    function selectedText(node, range) {
        const start = range?.startContainer === node ? range.startOffset : 0;
        const end = range?.endContainer === node ? range.endOffset : node.length;
        return node.data.slice(start, end);
    }

    function covers(range, node) {
        return range.comparePoint(node, 0) === 0 && range.comparePoint(node, node.childNodes.length) === 0;
    }

    function script(base, index, operator) {
        if (!base || !index) return base || index;
        return base + operator + (Array.from(index).length === 1 ? index : `{${index}}`);
    }

    function mathText(node, range) {
        if (range && !range.intersectsNode(node)) return '';
        if (node.nodeType === Node.TEXT_NODE) {
            const text = selectedText(node, range).replace(/\s+/g, ' ');
            return node.parentElement?.localName === 'mtext' ? text : text.trim();
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return '';
        const tag = node.getAttribute('data-mml-node') || node.localName.replace(/^mjx-/, '');
        if (tag === 'semantics') {
            const presentation = node.firstElementChild;
            return presentation ? mathText(presentation, range) : '';
        }
        if (tag === 'annotation' || tag === 'annotation-xml' || node.matches('defs, title, desc, style, script')) return '';
        // MathJax CHTML/SVG renderers can draw a glyph without a DOM text node.
        const glyph = node.localName === 'mjx-c' ? /(?:^|\s)mjx-c([0-9a-f]+)(?:\s|$)/i.exec(node.className)?.[1]
            : node.localName === 'use' || node.localName === 'path' ? node.getAttribute('data-c') : null;
        if (glyph && /^[0-9a-f]{1,6}$/i.test(glyph)) {
            const code = parseInt(glyph, 16);
            if (code <= 0x10ffff) return String.fromCodePoint(code);
        }
        const parts = Array.from(node.childNodes)
            .filter(child => child.nodeType === Node.ELEMENT_NODE || (child.nodeType === Node.TEXT_NODE && child.data.trim()))
            .map(child => mathText(child, range));
        const [base = '', lower = '', upper = ''] = parts;
        switch (tag) {
            case 'msub': return script(base, lower, '_');
            case 'msup': return script(base, lower, '^');
            case 'msubsup': return script(script(base, lower, '_'), upper, '^');
            case 'mfrac': return base && lower ? `(${base})/(${lower})` : base || lower;
            case 'msqrt':
                if (!range || covers(range, node)) return `√(${parts.join('')})`;
                break;
            case 'mspace': return ' ';
        }
        return parts.join('');
    }

    // A drag across a renderer can start/end inside its first/last visible glyph.
    function coversVisualText(range, visual) {
        const walker = document.createTreeWalker(visual, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
                return /[^\s\u200b]/.test(node.data) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
            },
        });
        const first = walker.nextNode();
        if (!first) return false;
        let last = first;
        while (walker.nextNode()) last = walker.currentNode;
        return range.comparePoint(first, 0) === 0 && range.comparePoint(last, last.length) === 0;
    }

    function latexForCompleteEquation(math, range) {
        const semantics = math.querySelector(':scope > semantics');
        const presentation = semantics?.firstElementChild || math;
        // arXiv publishes the TeX alongside its visual MathML. Linearizing the glyphs
        // can discard information, including bold vectors, limits, and matrix layout.
        const source = math.getAttribute('alttext')?.trim()
            || semantics?.querySelector(':scope > annotation[encoding="application/x-tex" i]')?.textContent.trim();
        if (!source) return '';
        if (!covers(range, math) && !covers(range, presentation) && !coversVisualText(range, presentation)) return '';
        return source.replace(/\s+/g, ' ');
    }

    function readFormula(element, range) {
        if (element.matches('math.ltx_Math, math.ltx_math_unparsed')) {
            const latex = latexForCompleteEquation(element, range);
            if (latex) return latex;
        }
        const math = element.matches('math') ? element : element.querySelector('math');
        const visual = element.querySelector('.katex-html, mjx-math, svg');
        const whole = covers(range, element)
            || (visual && (covers(range, visual) || (visual.matches('.katex-html') && coversVisualText(range, visual))));
        if (whole) {
            if (math) {
                const notation = mathText(math);
                if (notation) return notation;
            }
            const source = element.querySelector('annotation[encoding="application/x-tex"]')?.textContent
                || element.getAttribute('data-tex') || element.getAttribute('data-latex')
                || element.getAttribute('alttext') || element.getAttribute('aria-label')
                || visual?.querySelector(':scope > title')?.textContent;
            if (source) return source.replace(/\s+/g, ' ').trim();
        }
        if (visual && range.intersectsNode(visual)) {
            // A selection ending halfway through the visible copy may encompass the entire hidden MathML copy.
            return mathText(visual, range).replace(/\u200b/g, '');
        }
        return mathText(math || element, range);
    }

    globalThis.webLibrarySelectionText = function (range) {
        if (!range || range.collapsed) return '';
        const root = range.commonAncestorContainer;
        const parent = root.nodeType === Node.ELEMENT_NODE ? root : root.parentElement;
        const formula = parent?.closest(renderers) || parent?.closest('math');
        if (formula) return readFormula(formula, range).trim();

        // Keep Chromium's rendered selection verbatim for ordinary prose, including its paragraph boundaries.
        const containsMath = parent && Array.from(parent.querySelectorAll(mathSelector)).some(node => range.intersectsNode(node));
        if (!containsMath) {
            const selection = window.getSelection();
            const current = selection?.rangeCount ? selection.getRangeAt(0) : null;
            const isCurrent = current && range.compareBoundaryPoints(Range.START_TO_START, current) === 0
                && range.compareBoundaryPoints(Range.END_TO_END, current) === 0;
            return (isCurrent ? selection.toString() : range.toString()).trim();
        }

        let output = '';
        function lineBreak() {
            if (output && !output.endsWith('\n')) output = output.trimEnd() + '\n';
        }
        function visit(node) {
            if (!range.intersectsNode(node)) return;
            if (node.nodeType === Node.TEXT_NODE) {
                const value = selectedText(node, range);
                const { whiteSpace } = getComputedStyle(node.parentElement);
                if (/^(pre|pre-wrap|break-spaces)$/.test(whiteSpace)) {
                    output += value;
                } else {
                    const text = whiteSpace === 'pre-line' ? value.replace(/[^\S\n]+/g, ' ') : value.replace(/[\t\r\n\f ]+/g, ' ');
                    output += !output || /\s$/.test(output) ? text.replace(/^ /, '') : text;
                }
                return;
            }
            if (node.nodeType !== Node.ELEMENT_NODE || node.matches('script, style, noscript, template, input, textarea')) return;
            const style = getComputedStyle(node);
            if (style.display === 'none' || style.visibility === 'hidden' || style.userSelect === 'none') return;
            if (node.localName === 'br') {
                output += '\n';
                return;
            }
            const block = /^(block|list-item|table-row|flex|grid|flow-root)$/.test(style.display);
            if (block) lineBreak();
            if (node.matches(mathSelector)) {
                output += readFormula(node, range);
            } else {
                node.childNodes.forEach(visit);
            }
            if (block) lineBreak();
        }
        visit(root);
        return output.trim();
    };
})();
