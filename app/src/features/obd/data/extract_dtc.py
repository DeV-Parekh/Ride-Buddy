"""Builds dtcP0.json (the bundled generic SAE J2012 P0xxx explanations) from obdex.

Source: https://github.com/foerbsnavi/OBDex  data/generic/P0xxx_enriched.yaml, commit
1cfa1e1d1d17ad395791b5b3288bf9d3bc0bbdf4 (2026-11-04). Data licence CC0-1.0 (public domain dedication).
Keeps per code: title, the first sentence(s) of the English description (<= ~260 chars), up to 3 common causes
(most likely first), the limp-mode flag and the review date. Usage:
  python3 -I extract_dtc.py P0xxx_enriched.yaml dtcP0.json <commit>
"""
import sys, json, yaml, re
src, out = sys.argv[1], sys.argv[2]
data = yaml.safe_load(open(src, encoding='utf-8'))
def summary(text, limit=260):
    text = re.sub(r'\s+', ' ', (text or '').strip())
    sents = re.split(r'(?<=[.!?])\s+', text)
    s = ''
    for x in sents:
        if len(s) + len(x) + 1 > limit and s: break
        s = (s + ' ' + x).strip()
    if len(s) > limit + 80: s = s[:limit].rsplit(' ', 1)[0] + '…'
    return s
rows = []
for e in data:
    code = e['code']
    if not re.fullmatch(r'P0[0-9A-F]{3}', code): continue
    causes = [c['label']['en'] for c in sorted(e.get('common_causes') or [], key=lambda c: {'high':0,'medium':1,'low':2}.get(c.get('likelihood'),3))][:3]
    fl = e.get('flags') or {}
    rows.append([code, e['title']['en'].strip(), summary(e.get('description',{}).get('en')), causes, 1 if fl.get('limp_mode_possible') else 0, e.get('reviewed') or None])
json.dump({'source':'obdex (github.com/foerbsnavi/OBDex) data/generic/P0xxx_enriched.yaml','commit':sys.argv[3],'license':'CC0-1.0','fields':['code','title','summary','causes','limpModePossible','reviewed'],'codes':rows}, open(out,'w',encoding='utf-8'), ensure_ascii=False, separators=(',',':'))
print(len(rows))
