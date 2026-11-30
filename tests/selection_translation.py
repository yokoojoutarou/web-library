"""Run with Python Playwright and its Chromium build or a system chromium executable."""

import json
import re
import shutil
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
MANIFEST = json.loads((ROOT / "manifest.json").read_text())
MATHML = (
    "<math><mrow><mo>[</mo><msub><mi>l</mi><mi>k</mi></msub><mo>,</mo>"
    "<msub><mi>u</mi><mi>k</mi></msub><mo>]</mo></mrow></math>"
)
MATHJAX = (
    "<mjx-container jax='CHTML'><mjx-math aria-hidden='true'>"
    "<mjx-mi>l</mjx-mi><mjx-mi>k</mjx-mi><mjx-mi>u</mjx-mi><mjx-mi>k</mjx-mi>"
    f"</mjx-math><mjx-assistive-mml>{MATHML}</mjx-assistive-mml></mjx-container>"
)

# CHTML glyphs may contain only a hexadecimal class; the displayed letter comes from the font.
CHTML = (
    "<mjx-container jax='CHTML'><mjx-math><mjx-mi><mjx-c class='mjx-c78'></mjx-c>"
    "</mjx-mi><mjx-mo><mjx-c class='mjx-c2B'></mjx-c></mjx-mo><mjx-mi>"
    "<mjx-c class='mjx-c79'></mjx-c></mjx-mi></mjx-math></mjx-container>"
)

# Only the extension messaging/storage boundary and the remote translation are simulated.
MOCK_API = """
window.requests = [];
window.chrome = {
    storage: {
        local: {
            get: async () => ({selectionPopupEnabled: true, autoTranslate: true}),
            set: async () => {},
        },
        session: {get: async () => ({})},
        onChanged: {addListener() {}},
    },
    runtime: {
        id: 'selection-test',
        onMessage: {addListener(handler) { window.receive = handler; }},
        sendMessage: async message => {
            requests.push(message);
            if (message.type === 'TRANSLATE') {
                return new Promise(resolve => { window.completeTranslation = text =>
                    resolve({success: true, data: {translatedText: text}}); });
            }
            return {success: true, data: []};
        },
    },
};
"""


def check_selection(article, panel, fixture, expected, endpoint=None):
    article.evaluate("html => document.querySelector('article').innerHTML = html", fixture)
    article.evaluate("""endpoint => {
        const range = document.createRange();
        range.selectNodeContents(document.querySelector('article'));
        if (endpoint) {
            const [edge, glyph, offset] = endpoint;
            const visual = document.querySelector('.katex-html');
            const walker = document.createTreeWalker(visual, NodeFilter.SHOW_TEXT);
            let node;
            while ((node = walker.nextNode()) && node.data !== glyph) { /* find visible glyph */ }
            if (!node) throw Error('Missing KaTeX glyph ' + glyph);
            if (edge === 'end') range.setEnd(node, offset);
            else range.setStart(node, offset);
        }
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        requests.length = 0;
    }""", endpoint)
    # Chromium dispatches a trusted mouseup with the specified range still selected.
    article.mouse.up()
    article.wait_for_function("requests.some(m => m.type === 'TRANSLATE')")
    messages = article.evaluate("requests")
    original = next(m["text"] for m in messages if m["type"] == "TEXT_SELECTED")
    translation = next(m["text"] for m in messages if m["type"] == "TRANSLATE")
    assert re.fullmatch(expected, original), repr(original)
    assert translation == original, (translation, original)

    # Deliver the worker's selection notification to the real side panel.
    panel.evaluate("text => { requests.length = 0; receive({type:'UPDATE_SOURCE_TEXT', text}); }", original)
    expect(panel.locator("#sourceText")).to_have_value(original)
    panel.wait_for_function("requests.some(m => m.type === 'TRANSLATE')")
    assert panel.evaluate("requests.find(m => m.type === 'TRANSLATE').text") == original

    translated = "訳文 " + original
    popup = article.locator("#deepl-selection-translation [role=status]")
    expect(popup).to_have_text("翻訳中…")
    for page in (article, panel):
        page.evaluate("text => completeTranslation(text)", translated)
    expect(panel.locator("#resultText")).to_have_text(translated)
    expect(popup).to_be_visible()
    expect(popup).to_have_text(translated)


def main():
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=shutil.which("chromium"))
        article = browser.new_page()
        article.set_default_timeout(4000)
        article.set_content("""<!doctype html><style>mjx-mi { display: block }
            mjx-assistive-mml { position: absolute; clip-path: inset(50%) }</style><article></article>""")
        article.evaluate(MOCK_API)
        article.add_script_tag(path=ROOT / "vendor/katex.min.js")
        katex = article.evaluate("katex.renderToString('x^2')")
        for script in MANIFEST["content_scripts"][0]["js"]:
            article.add_script_tag(path=ROOT / script)

        panel = browser.new_page()
        panel.set_default_timeout(4000)
        panel_path = ROOT / MANIFEST["side_panel"]["default_path"]
        panel.set_content(re.sub(r"<script\b[^>]*>.*?</script>", "", panel_path.read_text(), flags=re.S))
        panel.evaluate(MOCK_API)
        panel.add_script_tag(path=panel_path.with_name("sidepanel.js"))
        for source, expected in [
            (f"<p>The interval {MATHML} is closed.</p>", r"The interval \[l_k,\s?u_k\] is closed\."),
            (f"<p>The interval {MATHJAX} is closed.</p>", r"The interval \[l_k,\s?u_k\] is closed\."),
            (f"<p>Compute {katex} now.</p>", r"Compute x\^2 now\."),
            ("<p>First <em>paragraph</em>.</p><p>Second paragraph.</p>", r"First paragraph\.\n+Second paragraph\."),
        ]:
            check_selection(article, panel, source, expected)
        # Reduced arXiv LaTeXML cases: bold x in 2402.16746v1 (S1.E1.x1.m1)
        # and limits in an ltx_math_unparsed equation (A1.Ex15.m1).
        vector = r'\nabla_{\textbf{x}}'
        gradient = ('<msub><mo>∇</mo><mtext class="ltx_mathvariant_bold">x</mtext></msub>')
        limits = r'\sum_{i=1}^{N}'
        for class_name, tex, presentation in [
            ("ltx_Math", vector, gradient),
            ("ltx_math_unparsed", limits, "<munderover><mo>∑</mo><mtext>i=1</mtext><mi>N</mi></munderover>"),
        ]:
            math = (f'<math class="{class_name}" alttext="{tex}"><semantics>{presentation}'
                    f'<annotation encoding="application/x-tex">{tex}</annotation></semantics></math>')
            check_selection(article, panel, f"<p>Use {math} here.</p>", re.escape(f"Use {tex} here."))
        check_selection(article, panel, f"<p>Compute {CHTML} now.</p>", r"Compute x\+y now\.")
        mixed = "<p>Before " + article.evaluate("katex.renderToString('x+y')") + " after.</p>"
        check_selection(article, panel, mixed, r"Before x", ("end", "x", 1))
        check_selection(article, panel, mixed, r"y after\.", ("start", "y", 0))
        browser.close()
    print("Passed mixed selections with MathML, MathJax, KaTeX and ordinary paragraphs.")


if __name__ == "__main__":
    main()
