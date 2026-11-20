# Builds an empirical "solved k problems -> rank / rating change" table from recent Codeforces contests.
import json, time, urllib.request, statistics as st, re, sys, os
OUT = sys.argv[1]
def api(method, **p):
    q = "&".join(f"{k}={v}" for k, v in p.items())
    url = f"https://codeforces.com/api/{method}" + ("?" + q if q else "")
    for a in range(4):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "rating-table-script"}), timeout=120) as r:
                j = json.loads(r.read().decode("utf-8"))
            time.sleep(2.2)
            if j.get("status") == "OK": return j["result"]
            print("fail", method, j.get("comment"), flush=True)
        except Exception as e:
            print("err", method, e, flush=True); time.sleep(5)
    return None
cl = api("contest.list", gym="false")
fin = [c for c in cl if c["phase"] == "FINISHED" and c.get("startTimeSeconds", 0) > time.time() - 200 * 86400]
def kind(n):
    if "Div. 4" in n: return "div4"
    if "Div. 3" in n: return "div3"
    if "Educational" in n: return "edu"
    if re.search(r"\(Div\. 2\)", n) and "Div. 1" not in n: return "div2"
    return None
pick = {"div4": [], "div3": [], "edu": [], "div2": []}
for c in fin:  # newest first
    k = kind(c["name"])
    if k and len(pick[k]) < 3 and "Kotlin" not in c["name"]: pick[k].append(c)
bands = [(800, 1000), (1000, 1200), (1200, 1400), (1400, 1600)]
res = {}
for k, cs in pick.items():
    rows = {}  # (band, solved) -> list of (rank, delta, n)
    names = []
    for c in cs:
        rc = api("contest.ratingChanges", contestId=c["id"])
        sd = api("contest.standings", contestId=c["id"])
        if not rc or not sd: continue
        names.append(c["name"])
        solved = {}
        for r in sd["rows"]:
            if r["party"]["participantType"] != "CONTESTANT": continue
            cnt = sum(1 for pr in r["problemResults"] if pr.get("points", 0) > 0)
            for m in r["party"]["members"]: solved[m["handle"]] = cnt
        n = len(rc)
        for x in rc:
            s = solved.get(x["handle"])
            if s is None: continue
            for b in bands:
                if b[0] <= x["oldRating"] < b[1]:
                    rows.setdefault((b[0], s), []).append((x["rank"], x["newRating"] - x["oldRating"], n))
        print(k, c["id"], c["name"], n, flush=True)
    tab = {}
    for (b, s), v in sorted(rows.items()):
        if len(v) < 8: continue
        ranks = sorted(r for r, _, _ in v); ds = sorted(d for _, d, _ in v)
        q = lambda a, p: a[min(len(a) - 1, int(p * len(a)))]
        tab.setdefault(str(b), {})[str(s)] = [q(ranks, .5), q(ds, .25), q(ds, .5), q(ds, .75), len(v)]
    res[k] = {"contests": names, "n": [None], "table": tab}
json.dump(res, open(OUT, "w", encoding="utf-8"), ensure_ascii=False, indent=0)
print("DONE")
