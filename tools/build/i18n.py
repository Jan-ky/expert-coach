# i18n build helpers: wrap Cyrillic JS string literals in tr(...), collect UI strings, inject the dictionary.
import re, json
from html.parser import HTMLParser

CYR = re.compile(r"[Ѐ-ӿ]")
LIT = re.compile(r'"(?:[^"\\\n]|\\.)*"' + "|" + r"'(?:[^'\\\n]|\\.)*'")
OFF, ON = "/*i18n-off*/", "/*i18n-on*/"
BS = chr(92)


def js_decode(lit):
    body = lit[1:-1]
    if lit[0] == "'":
        body = body.replace(BS + "'", "'").replace('"', BS + '"')
    return json.loads('"' + body + '"')


def wrap_js(js, collect):
    out, on = [], True
    for part in re.split(r"(/\*i18n-(?:off|on)\*/)", js):
        if part == OFF:
            on = False; out.append(part); continue
        if part == ON:
            on = True; out.append(part); continue
        if not on:
            out.append(part); continue
        res, last = [], 0
        for m in LIT.finditer(part):
            lit = m.group(0)
            if not CYR.search(lit):
                continue
            before = part[:m.start()].rstrip()
            after = part[m.end():].lstrip()
            if after.startswith(":") and before[-1:] in ("{", ","):
                continue  # object key
            line_start = part.rfind("\n", 0, m.start()) + 1
            if part[line_start:m.start()].lstrip().startswith("//"):
                continue  # comment
            try:
                s = js_decode(lit)
            except Exception:
                continue
            collect.add(s)
            res.append(part[last:m.start()]); res.append("tr(" + lit + ")"); last = m.end()
        res.append(part[last:]); out.append("".join(res))
    return "".join(out)


class StaticCollector(HTMLParser):
    def __init__(self, collect):
        super().__init__(); self.c = collect; self.skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "title"):
            self.skip += 1
        for k, v in attrs:
            if k in ("placeholder", "title", "aria-label") and v and CYR.search(v):
                self.c.add(v.strip())

    def handle_endtag(self, tag):
        if tag in ("script", "style", "title"):
            self.skip -= 1

    def handle_data(self, d):
        if self.skip <= 0 and d.strip() and CYR.search(d):
            self.c.add(" ".join(d.split()))


def process(page, dict_path):
    # the app code is the last inline script (the head may hold small ones, e.g. the theme boot script)
    a = page.rindex("<script>") + len("<script>"); b = page.rindex("</script>")
    html, js = page[:a], page[a:b]
    strings = set()
    StaticCollector(strings).feed(html)
    js2 = wrap_js(js, strings)
    try:
        D = json.load(open(dict_path, encoding="utf-8"))
    except FileNotFoundError:
        D = {}
    D = {k: v for k, v in D.items() if k in strings}
    missing = sorted(s for s in strings if s not in D)
    lib = ('const LANG = (() => { try { const l = localStorage.getItem("expert-lang"); return l === "ru" || l === "en" ? l : "kk"; } catch (e) { return "kk"; } })();\n'
           "  const I18N = " + json.dumps(D, ensure_ascii=False, separators=(",", ":")) + ";\n"
           '  const tr = s => { if (LANG === "kk" || typeof s !== "string") return s; const v = I18N[s]; return v ? (LANG === "ru" ? v[0] : v[1]) || s : s; };\n')
    js2 = js2.replace("/*@@I18N@@*/", lib, 1)
    return page[:a] + js2 + page[b:], strings, missing
