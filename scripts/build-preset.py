# Builds public/js/presets.js from speaker counts (/tmp/speakers.json) + character metadata below.
import json, collections, itertools
d = json.load(open('/tmp/speakers.json'))
ALIAS = {'Aldebaran':'Al','Abel':'Vincent','Felis':'Ferris','Felix':'Ferris','Reinhardt':'Reinhard','Chesha':'Chisha',
         '‘Subaru’':'Subaru','‘Louis’':'Louis','Divine Dragon':'Volcanica'}
# name: (gender m/f, age a=adult c=child o=old, accent us/gb/au, note)
M = {
 # Chirp 3: HD (fixed)
 'Subaru':('m','a','us','Chirp: Puck (Upbeat)'), 'Emilia':('f','a','us','Chirp: Achernar (Soft)'),
 'Rem':('f','a','us','Chirp: Sulafat (Warm)'), 'Beatrice':('f','c','us','Chirp: Leda (Youthful)'),
 # British: nobles and royalty
 'Roswaal':('m','a','gb','Margrave'), 'Julius':('m','a','gb','noble knight'), 'Joshua':('m','a','gb','Juukulius house'),
 'Vincent':('m','a','gb','Emperor (also "Abel")'), 'Wilhelm':('m','o','gb','Astrea house'), 'Reinhard':('m','a','gb','Astrea house'),
 'Heinkel':('m','a','gb','Astrea house'), 'Berstetz':('m','o','gb','Vollachian prime minister'), 'Miklotov':('m','o','gb','council elder'),
 'Marcos':('m','a','gb','knight captain'), 'Priscilla':('f','a','gb','noble'), 'Crusch':('f','a','gb','Duchess'),
 'Ferris':('f','a','gb','noble; feminine voice as in the anime (also Felis/Felix)'), 'Serena':('f','a','gb','Dracroy house'),
 'Filóre':('f','a','gb','royal'), 'Lamia':('f','a','gb','Vollachian royalty'), 'Anne':('f','c','gb','Miload house'),
 # Australian: Kararagi dialect
 'Anastasia':('f','a','au','Kararagi'), 'Ricardo':('m','a','au','Kararagi'), 'Halibel':('m','a','au','Kararagi'), 'Mimi':('f','c','au','Kararagi'),
 # American
 'Garfiel':('m','a','us',''), 'Otto':('m','a','us',''), 'Ram':('f','a','us',''), 'Al':('m','d','us','gravelly (also "Aldebaran")'),
 'Petra':('f','c','us',''), 'Echidna':('f','a','us',''), 'Todd':('m','a','us',''), 'Cecilus':('m','a','us','energetic'),
 'Flop':('m','a','us',''), 'Meili':('f','c','us',''), 'Heinkel_':None, 'Medium':('f','a','us',''), 'Felt':('f','a','us',''),
 'Louis':('f','c','us',''), 'Olbart':('m','o','us',''), 'Yorna':('f','a','us',''), 'Frederica':('f','a','us',''),
 'Lewes':('f','c','us','child-like appearance'), 'Shaula':('f','a','us',''), 'Tanza':('f','c','us',''), 'Taritta':('f','a','us',''),
 'Regulus':('m','a','us',''), 'Yae':('f','a','us',''), 'Liliana':('f','a','us',''), 'Ley':('m','a','us',''), 'Roy':('m','a','us',''),
 'Reid':('m','a','us',''), 'Madelyn':('f','c','us','young-looking'), 'Zikr':('m','a','us',''), 'Sphinx':('f','a','us',''),
 'Jamal':('m','a','us',''), 'Katya':('f','a','us',''), 'Sirius':('f','a','us',''), 'Clind':('m','a','us',''), 'Fortuna':('f','a','us',''),
 'Mizelda':('f','a','us',''), 'Ubilk':('m','a','us',''), 'Groovy':('m','a','us',''), 'Gustav':('m','a','us',''), 'Schult':('m','c','us','boy'),
 'Capella':('f','a','us',''), 'Rom':('m','d','us','giant'), 'Arakiya':('f','a','us',''), 'Kafma':('m','a','us',''), 'Kenichi':('m','a','us',''),
 'Elsa':('f','a','us',''), 'Hiain':('m','a','us',''), 'Ezzo':('m','a','us',''), 'Rachins':('m','a','us',''), 'Rowan':('m','a','us',''),
 'Chisha':('m','a','us',''), 'Goz':('m','d','us',''), 'Eugard':('m','a','us',''), 'Balleroy':('m','a','us',''), 'Russell':('m','a','us',''),
 'Volcanica':('m','d','us','dragon (also "Divine Dragon")'), 'Idra':('m','a','us',''), 'Weitz':('m','a','us',''), 'Daphne':('f','c','us',''),
 'Pandora':('f','c','us',''), 'Tiga':('m','a','us',''), 'Juice':('m','a','us',''), 'Minerva':('f','a','us',''), 'Kuna':('f','a','us',''),
 'Spica':('f','c','us',''), 'Naoko':('f','a','us',''), 'Arch':('m','a','us',''), 'Izmail':('m','a','us',''), 'Kiritaka':('m','a','us',''),
 'Reala':('f','a','us',''), 'Holly':('f','a','us',''), 'Sekhmet':('f','a','us',''), 'Utakata':('f','c','us',''), 'Sakura':('f','a','us',''),
 'Ryuzu':('f','c','us',''), 'Puck':('m','c','us','spirit; high voice as in the anime'), 'Sylphy':('f','a','us',''), 'Theta':('f','c','us',''),
 'Sigma':('f','c','us',''), 'Gaston':('m','a','us',''), 'Moguro':('m','d','us','giant'), 'Palladio':('m','a','us',''), 'Dynas':('m','a','us',''),
 'Kurgan':('m','d','us',''), 'Garek':('m','a','us',''), 'Iris':('f','a','us',''), 'Satella':('f','a','us',''), 'Camilla':('f','c','us',''),
 'Mei':('f','c','us',''), 'Patrasche':('f','d','us','land dragon'),
 # generic labels
 'Man':('m','a','us','generic'), 'Woman':('f','a','us','generic'), 'Girl':('f','c','us','generic'), 'Boy':('m','c','us','generic'),
 'Soldier':('m','a','us','generic'), 'Guard':('m','a','us','generic'), 'Young Man':('m','a','us','generic'), 'Shopkeeper':('m','a','us','generic'),
 'Sister':('f','a','us','generic'),
}
M = {k:v for k,v in M.items() if v}
CHIRP = {'Subaru':'en-US-Chirp3-HD-Puck','Emilia':'en-US-Chirp3-HD-Achernar','Rem':'en-US-Chirp3-HD-Sulafat','Beatrice':'en-US-Chirp3-HD-Leda'}
NARRATOR = 'en-US-Wavenet-A'
POOL = {('us','m'):'DIJ',   # US WaveNet-B has no Neural2 twin, so it's left out (no overflow possible)
         ('us','f'):'CEFGH', ('gb','m'):'BDO', ('gb','f'):'ACFN', ('au','m'):'BD', ('au','f'):'AC'}
ROLES = {'narrator':{'voice':NARRATOR,'pitch':0,'rate':1}, 'dialogue':{'voice':'en-US-Wavenet-F','pitch':0,'rate':1}, 'unknown':{'voice':'en-US-Wavenet-D','pitch':-6,'rate':0.95}}

# per-chapter lines per canonical name
per = []
for v in d.values():
    c = collections.Counter()
    for n,k in (v['speakers'] or {}).items(): c[ALIAS.get(n,n)] += k
    per.append(c)
tot = collections.Counter()
for c in per: tot.update(c)
W = collections.defaultdict(float)
for c in per:
    ns = [n for n in c if n in M]
    for a,b in itertools.combinations(ns,2):
        w = min(c[a],c[b]); W[a,b]+=w; W[b,a]+=w
# roles co-occur with everyone (heavily)
assigned = {}
def f(dp): return 1 if dp<2 else 0.35 if dp<4 else 0.08 if dp<6 else 0.02
def targets(age, g):
    if age=='c': return ([3,4,5,2,6] if g=='f' else [1,2,0,3]), 'f'   # children use female voices
    if age=='o': return [-2,-3,-1,-4], g
    if age=='d': return [-4,-3,-5,-2], g
    return [0,2,-2,3,-3,1,-1,4,-4], g
TOP = set(sorted([n for n in M if n not in CHIRP], key=lambda n: -tot[n])[:40])
order = sorted([n for n in M if n not in CHIRP], key=lambda n: -tot[n])
for n in order:
    g, age, acc, _ = M[n]
    offs, pool_g = targets(age, g)
    best = None
    for L in POOL[(acc,pool_g)]:
        voice = f'en-{acc.upper()}-Wavenet-{L}'
        for rank,p in enumerate(offs):
            pen = 4*rank
            for m,(vv,pp) in assigned.items():
                if vv==voice:
                    pen += 3*W[n,m]*f(abs(p-pp)) + 0.5*f(abs(p-pp))
                    if n in TOP and m in TOP: pen += 60*f(abs(p-pp))   # main cast stays distinct everywhere
            for r in ROLES.values():
                if r['voice']==voice: pen += 200*f(abs(p-r['pitch']))
            if best is None or pen < best[0]: best = (pen, voice, p)
    assigned[n] = (best[1], best[2])
cast = {n:{'voice':v,'pitch':p,'rate':1} for n,(v,p) in assigned.items()}
for n,v in CHIRP.items(): cast[n] = {'voice':v,'pitch':0,'rate':1}
for a,canon in ALIAS.items():   # other names the text uses share the canonical profile's voice
    if canon in cast: cast[canon].setdefault('aliases', []).append(a)
preset = {'version':1, 'roles':ROLES, 'cast':cast}
open('/home/user/workspace/rezero-reader/public/js/presets.js','w').write(
 "// Preset cloud cast (generated by scripts/build-preset.py from speaker counts across Arcs 4–10).\n"
 "// WaveNet names are used throughout: same-letter Neural2 voices sound identical but cost 4× more,\n"
 "// and the server falls back to the Neural2 twin automatically once WaveNet's free tier is used up.\n"
 "export const PRESET_CAST = " + json.dumps(preset, ensure_ascii=False, indent=1) + ";\n")
# report
rows=[]
for n in sorted(cast, key=lambda n:-tot.get(n,0)):
    if n in ALIAS: continue
    g,age,acc,note = M[n]; v=cast[n]['voice']; p=cast[n]['pitch']
    rows.append((n,tot[n],v.replace('en-','').replace('Chirp3-HD-','Chirp ').replace('Wavenet-','WaveNet '),p,note))
json.dump(rows,open('/tmp/preset_rows.json','w'),ensure_ascii=False)
for r in rows: print(f"{r[0]:12s} {r[1]:6d}  {r[2]:18s} {r[3]:+d}  {r[4]}")
# conflicts check: pairs sharing chapters with same voice & |dp|<2
bad=[(a,b,W[a,b]) for a in assigned for b in assigned if a<b and assigned[a][0]==assigned[b][0] and abs(assigned[a][1]-assigned[b][1])<2 and W[a,b]>0]
print('close-voice pairs that share chapters:', sorted(bad,key=lambda x:-x[2])[:10])
