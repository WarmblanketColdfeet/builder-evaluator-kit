"""check_html.py <md> <html> [<reference_html>]

Verify a generated html against its md source and the template (read-only).
Prints one line per finding and a RESULT line; exit code 1 if any problem was found.
The reference html is optional and only used for a tag-count comparison.

Run with:  py -X utf8 -I check_html.py <md> <html>
"""
import os, re, sys, html, difflib
from collections import Counter
from html.parser import HTMLParser

TEMPLATE = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'assets', 'html_template.html')
ALLOWED = set('html head meta title style body main h1 h2 h3 h4 h5 h6 div table thead tbody tr td th article footer '
              'p ul ol li pre code a strong em blockquote hr br img del input span'.split())
COUNT = ['h2', 'h3', 'h4', 'ul', 'ol', 'li', 'table', 'tr', 'pre', 'blockquote', 'a', 'strong', 'code', 'hr']


class P(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.c = Counter(); self.text = []; self.bad = Counter(); self.li_p = 0; self.stack = []

    def handle_starttag(self, tag, attrs):
        self.c[tag] += 1
        if tag not in ALLOWED: self.bad[tag] += 1
        if tag == 'p' and 'li' in self.stack: self.li_p += 1
        if tag not in ('br', 'hr', 'img', 'input', 'meta'): self.stack.append(tag)

    def handle_endtag(self, tag):
        if tag in self.stack:
            while self.stack and self.stack.pop() != tag: pass

    def handle_data(self, d): self.text.append(d)


def parse(frag):
    p = P(); p.feed(frag); return p


def read_md(path):
    raw = open(path, encoding='utf-8-sig').read().replace('\r\n', '\n')
    m = re.match(r'^---\n(.*?)\n---\n?(.*)$', raw, re.S)
    fm = {}
    for line in m.group(1).split('\n'):
        mm = re.match(r'^([A-Za-z_가-힣]+):\s*(.*)$', line)
        if mm: fm[mm.group(1)] = mm.group(2).strip()
    return fm, m.group(2)


def clean(l):
    """Inline markdown syntax -> plain text (approximation)."""
    l = re.sub(r'!?\[([^\]]*)\]\([^)]*\)', r'\1', l)
    l = l.replace('|', ' ').replace('*', '').replace('`', '')
    return re.sub(r'\\([!-/:-@\[-`{-~])', r'\1', l)  # backslash only escapes ASCII punctuation


def md_plain(body, title):
    out = []; in_code = False; skipped = False
    for l in body.split('\n'):
        if l.strip().startswith('```'):
            in_code = not in_code; continue
        if in_code:
            out.append(l); continue
        if not skipped and l.strip():
            skipped = True
            if re.match(r'^#\s+', l) and ''.join(re.sub(r'^#\s+', '', l).split()) == ''.join(title.split()):
                continue
        if re.match(r'^\s*\|?[\s:\-|]+\|?\s*$', l) and '-' in l and '|' in l: continue
        if re.match(r'^\s*(---+|\*\*\*+)\s*$', l): continue
        h = re.match(r'^\s*#{1,6}\s+(.*)$', l)
        if h:  # heading text keeps its own numbering such as "1."
            out.append(clean(h.group(1))); continue
        l = re.sub(r'^\s*>\s?', '', l)
        l = re.sub(r'^\s*([-*+]|\d+\.)\s+(\[[ xX]\]\s+)?', '', l)
        out.append(clean(l))
    return ''.join(''.join(out).split())


def bold_pairs(body):
    """Number of **bold** pairs outside fenced and inline code."""
    kept = []; in_code = False
    for l in body.split('\n'):
        if l.strip().startswith('```'):
            in_code = not in_code; continue
        if not in_code: kept.append(l)
    text = re.sub(r'`[^`\n]*`', '', '\n'.join(kept))
    return text.count('**') // 2


def main():
    md, out = sys.argv[1], sys.argv[2]
    ref = sys.argv[3] if len(sys.argv) > 3 else None
    fm, body = read_md(md)
    t = open(out, encoding='utf-8').read()
    ok, bad = [], []
    art = re.search(r'<article>(.*?)</article>', t, re.S)
    if not art:
        print('  FAIL no <article>\nRESULT: 1 issue(s)'); sys.exit(1)
    p = parse(art.group(1))

    # 1. text preserved
    got = ''.join(''.join(p.text).split())
    exp = md_plain(body, fm.get('title', ''))
    if got == exp:
        ok.append('TEXT ok (글자 일치)')
    else:
        sm = difflib.SequenceMatcher(None, exp, got, autojunk=False)
        ops = [o for o in sm.get_opcodes() if o[0] != 'equal']
        ex = ' | '.join(f'{o[0]}:{exp[o[1]:o[2]][:20]!r}->{got[o[3]:o[4]][:20]!r}' for o in ops[:4])
        bad.append(f'TEXT DIFF {len(ops)}곳 (md->html): {ex}')

    # 2. bold preserved (text check cannot see a lost <strong>)
    pairs = bold_pairs(body)
    if pairs == p.c['strong']: ok.append(f'BOLD ok ({pairs}쌍)')
    else: bad.append(f'BOLD md {pairs}쌍 vs <strong> {p.c["strong"]}개')

    # 3. tags
    if p.bad: bad.append('UNKNOWN TAGS ' + str(dict(p.bad)))
    if p.li_p: bad.append(f'<p> inside <li>: {p.li_p}')

    # 4. metadata table
    rows = re.findall(r'<tr><td>(.*?)</td><td>(.*?)</td></tr>', re.search(r'<div class="meta">(.*?)</div>', t, re.S).group(1), re.S)
    rd = {html.unescape(k): html.unescape(v) for k, v in rows}
    missing = [k for k in fm if k not in rd]
    if missing: bad.append('META rows missing: ' + ','.join(missing))
    if 'number' in fm and rd.get('number') != fm['number']: bad.append(f"META number {fm['number']!r}->{rd.get('number')!r}")
    strip_v = lambda s: re.sub(r'[\[\]"]', '', s).replace(' ', '')
    for k, v in fm.items():
        if k in rd and strip_v(v) != strip_v(rd[k]): bad.append(f'META {k} value differs')

    # 5. head/css and footer
    tpl = open(TEMPLATE, encoding='utf-8').read()
    strip = lambda s: ' '.join(re.sub(r'<title>.*?</title>', '', s.split('<main>')[0], flags=re.S).split())
    if strip(t) != strip(tpl): bad.append('HEAD/CSS differs from template')
    if 'source: ' + md.replace('\\', '/').split('/')[-1] not in t: bad.append('FOOTER source name differs')

    # 6. optional tag-count comparison
    if ref:
        r = parse(re.search(r'<article>(.*?)</article>', open(ref, encoding='utf-8').read(), re.S).group(1))
        d = {k: (p.c[k], r.c[k]) for k in COUNT if p.c[k] != r.c[k]}
        if d: bad.append('STRUCT vs reference (new/ref): ' + ', '.join(f'{k}:{a}/{b}' for k, (a, b) in d.items()))
        else: ok.append('STRUCT matches reference')

    for x in ok: print('  ok   ' + x)
    for x in bad: print('  FAIL ' + x)
    print('RESULT: ' + ('OK' if not bad else f'{len(bad)} issue(s)'))
    sys.exit(1 if bad else 0)


main()
