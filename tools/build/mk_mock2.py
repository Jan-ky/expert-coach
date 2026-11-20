import json, sys
SP = sys.argv[1]
page = open(r"../../expert_jolu.html", encoding="utf-8").read()
mock = json.load(open(SP + "/mock.json", encoding="utf-8"))
h = open(SP + "/h_src.js", encoding="utf-8").read()
head = '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}</style><script>window.__M=' + json.dumps(mock, ensure_ascii=False) + ';</script><script>' + h + '</script>\n'
open(SP + "/mock2.html", "w", encoding="utf-8").write(head + page)
print("ok")
