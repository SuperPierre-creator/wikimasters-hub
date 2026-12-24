import json, sys, time
from cdp import new_tab, close_tab
port = int(sys.argv[1]); sample = json.load(open(sys.argv[2]))
pg, p = new_tab(port, "https://www.wiki-masters.com/robots.txt")
try:
    time.sleep(4)
    for x in sample:
        q = json.dumps(x["title"][:80])
        r = p.ev(f"fetch('/api/my-collection?sort=rarity&page=0&stats=0&q='+encodeURIComponent({q}),{{credentials:'include'}}).then(r=>r.json()).then(j=>(j.collection||[]).filter(c=>c.card_id==={json.dumps(x['cardId'])}||(c.card&&c.card.id==={json.dumps(x['cardId'])})).map(c=>({{r:(c.card||{{}}).rarity,tags:(c.tags||[]).map(t=>t.name||t.tag&&t.tag.name||t),count:c.count}})))")
        print(f"{x['tag']:10} {x['rarity']:3} {x['title'][:45]:45} local={x['local']} site={r}")
        time.sleep(1.5)
finally:
    close_tab(port, pg)
