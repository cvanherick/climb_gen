"""Learn next-hand displacement from public, listed Tension problems.

Orders and styles are geometry proxies. The model gets no setter names,
hold IDs, test routes, or actual climber motion labels. Only weights ship.
"""
import argparse
from collections import Counter
from copy import deepcopy
import json
from math import hypot, log1p
from pathlib import Path
import re
import sqlite3

import numpy as np
import torch
from torch import nn
from torch.nn import functional as F

from build_tb2_setting_data import ROOT, RESEARCH, hash32

DB = RESEARCH / "sources/tb2-public-5.0.7.sqlite"
STYLES = ["any", "static", "dynamic", "footwork", "cross"]
# One angle per climb, preferring the target overhang, then community support.
SQL = """
SELECT c.layout_id,c.uuid,c.frames,s.angle,g.boulder_name,s.quality_average,s.ascensionist_count
FROM climbs c JOIN climb_stats s ON c.uuid=s.climb_uuid
JOIN difficulty_grades g ON g.difficulty=round(s.display_difficulty)
WHERE c.layout_id IN (9,10,11) AND c.is_listed AND NOT c.is_draft
AND c.frames_count=1 AND s.angle BETWEEN 20 AND 55 AND s.ascensionist_count>0
ORDER BY c.uuid, abs(s.angle-40), s.ascensionist_count DESC, s.angle
"""


def signature(hands):
    # Relative x collapses reflected and horizontally translated copies,
    # including other layouts and versions with different feet.
    def encode(sign):
        left = min(sign*x for x,y,r in hands)
        return tuple(sorted((sign*x-left,y,r) for x,y,r in hands))
    return min(encode(1),encode(-1))


def read_rows(db):
    groups = {}
    with sqlite3.connect(db.resolve().as_uri()+"?mode=ro",uri=True) as conn:
        coords = {i:(layout,x,y) for i,layout,x,y in conn.execute(
            "SELECT p.id,p.layout_id,h.x,h.y FROM placements p JOIN holes h ON p.hole_id=h.id")}
        last = None
        for layout,uuid,frames,angle,label,q,ascents in conn.execute(SQL):
            if uuid == last:
                continue
            last = uuid
            grade = label.split("/")[-1]
            if not re.fullmatch("V(?:[0-9]|1[01])",grade):
                continue
            tokens = re.findall(r"p(\d+)r([1-8])",frames)
            if not 4<=len(tokens)<=24 or len(set(i for i,r in tokens))!=len(tokens):
                continue
            points = [(*coords[int(i)][1:],int(r)-(4 if layout!=9 else 0))
                      for i,r in tokens if int(i) in coords and coords[int(i)][0]==layout]
            if len(points)!=len(tokens) or any(r not in (1,2,3,4) for x,y,r in points):
                continue
            starts,hands,finish,feet = [[(x,y) for x,y,r in points if r==role] for role in range(1,5)]
            if not (1<=len(starts)<=2 and 1<=len(hands)<=11 and len(finish)==1):
                continue
            origin = tuple(sum(v)/len(starts) for v in zip(*starts))
            if finish[0][1]-origin[1]<30:
                continue
            key = signature([p for p in points if p[2]!=4])
            weight = (1+.6*max(0,(q or 2)-2.3))*min(2.3,.6+log1p(ascents)**.5)
            priority = (layout==10 and angle==40,layout==10,weight)
            if key not in groups or groups[key][0]<priority:
                groups[key]=(priority,layout,angle,int(grade[1:]),weight,starts,hands,finish[0],feet,origin)
    return groups


def features(row):
    _,layout,angle,grade,weight,starts,hands,finish,feet,origin=row
    path=[origin]
    # Approximate an upward sequence with a bounded lateral detour. These
    # are unordered community sets, so an unusual sequence has less influence.
    rest=sorted(hands,key=lambda p:(p[1],p[0]))
    while rest:
        x,y=path[-1]
        p=min(rest,key=lambda p:hypot(p[0]-x,p[1]-y)+1.4*(p[1]-rest[0][1]))
        path.append(p)
        rest.remove(p)
    path.append(finish)
    moves=[(b[0]-a[0],b[1]-a[1]) for a,b in zip(path,path[1:])]
    lengths=[hypot(*d) for d in moves]
    if max(lengths)>66 or min(dy for dx,dy in moves)<-18:
        return []
    # Weak tags can overlap. No claim a long displacement proves flight.
    tags=[0]*4
    tags[0]=int(max(lengths)<=26 and len(moves)>=4)
    tags[1]=int(len(moves)<=4 and max(lengths)>=30 and max(lengths)-sorted(lengths)[-2]>=7)
    tags[2]=int(len(feet)>=3 and max(y for x,y in feet)>=origin[1]+10)
    tags[3]=int(any(a*b>=100 and abs(a+b)>=24 for (a,_),(b,_) in zip(moves,moves[1:])))
    span=abs(starts[0][0]-starts[-1][0])
    out=[]
    for i,(dx,dy) in enumerate(moves):
        prev=moves[i-1] if i else (0,0)
        prev2=moves[i-2] if i>1 else (0,0)
        # Target is a cell on a relative 8-inch grid, never a foreign hold ID.
        col=min(5,(abs(dx)+4)//8)*(-1 if dx<0 else 1)
        cell=int(col+5+11*(max(-1,min(6,(dy+4)//8))+1))
        vec=[prev[0]/32,prev[1]/32,prev2[0]/32,prev2[1]/32,(path[i][0]-origin[0])/64,
             (path[i][1]-origin[1])/96,origin[1]/64,span/32,i/8,len(moves)/8,
             int(i==0),int(i==len(moves)-1),(grade-5)/5,(angle-40)/20,
             int(layout==10),int(layout==11),*tags]
        out.append((vec,cell,weight/len(moves)**.5))
    return out


def dataset(db):
    groups=read_rows(db)
    splits={name:[] for name in ("mirror","other","valid","test")}
    counts=Counter()
    styles=Counter()
    for key,row in groups.items():
        bucket=hash32("move-v1|"+str(key))%20
        target=row[1:3]==(10,40)
        dest=("test" if bucket<2 else "valid" if bucket<4 else "mirror") if target else "other"
        rows=features(row)
        if not rows:
            continue
        counts[f"{dest}-layout{row[1]}"]+=1
        if dest in ("other","mirror"):
            styles.update(k for k,v in zip(STYLES[1:],rows[0][0][-4:]) if v)
        splits[dest].extend(rows)
    print("Unique groups",counts,"training style proxies",styles,flush=True)
    tensors={}
    for k,rows in splits.items():
        x,y,w=zip(*rows)
        X=torch.tensor(x,dtype=torch.float32)
        if k in ("test","valid"):
            # A user requests one style. Resolve overlapping weak tags
            # consistently, with sparse launches and technical feet first.
            priority=X[:,-4:]*torch.tensor([2,4,3,1])
            X[:,-4:]*=priority==priority.amax(1,keepdim=True)
        tensors[k]=(X,torch.tensor(y),torch.tensor(w,dtype=torch.float32))
    return tensors,dict(counts),dict(styles)


@torch.no_grad()
def metrics(model,ds):
    x,y,_=ds
    logits=model(x)
    return {"nll":round(F.cross_entropy(logits,y).item(),5),
            "top5":round(float((logits.topk(5).indices==y[:,None]).any(1).float().mean()),5)}


def fit(data,transfer,epochs,seed):
    torch.manual_seed(seed)
    model=nn.Sequential(nn.Linear(20,64),nn.SiLU(),nn.Linear(64,48),nn.SiLU(),nn.Linear(48,88))
    opt=torch.optim.AdamW(model.parameters(),lr=.004,weight_decay=.008)
    train=data["mirror"]
    if transfer:
        train=tuple(torch.cat([a,b]) for a,b in zip(train,data["other"]))
    x,y,w=train
    best_loss=float("inf")
    for epoch in range(epochs):
        for idx in torch.randperm(len(y)).split(1024):
            X,Y,W=x[idx],y[idx],w[idx]
            # Reflect continuous relative motion only. No swapping hold identities.
            mirrored=torch.rand(len(idx))<.5
            for col in (0,2,4):
                X[mirrored,col]*=-1
            Y[mirrored]+=10-2*(Y[mirrored]%11)
            # One requested style or unconditional, matching the UI.
            scores=torch.rand(len(idx),4)*X[:,-4:]
            X[:,-4:]*=(scores==scores.amax(1,keepdim=True))*(torch.rand(len(idx),1)>.25)
            if transfer:
                W*=1+2*X[:,14]*(X[:,13]==0)
            loss=(F.cross_entropy(model(X),Y,reduction="none")*W).sum()/W.sum()
            opt.zero_grad()
            loss.backward()
            opt.step()
        val=metrics(model,data["valid"])
        if val["nll"]<best_loss:
            best_loss=val["nll"]
            best=deepcopy(model)
        if epoch%4==0 or epoch==epochs-1:
            print("all" if transfer else "mirror",epoch+1,val,flush=True)
    return best,best_loss


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db",type=Path,default=DB)
    parser.add_argument("--output",type=Path,default=ROOT/"data/tb2-move-prior.js")
    parser.add_argument("--epochs",type=int,default=16)
    parser.add_argument("--epochs-mirror",type=int,default=32)
    args=parser.parse_args()
    torch.set_num_threads(2)
    data,counts,styles=dataset(args.db)
    print("Moves",{k:len(d[0]) for k,d in data.items()},flush=True)
    baseline,base_val=fit(data,False,args.epochs_mirror,180)
    expanded,new_val=fit(data,True,args.epochs,180)
    model=expanded if new_val<base_val else baseline
    report={"groups":counts,"styleProxies":styles,"trainMoves":len(data["mirror"][0])+(len(data["other"][0]) if model is expanded else 0),
            "selection":"expanded" if model is expanded else "mirror","validationNLL":[base_val,new_val],
            "mirrorTest":metrics(baseline,data["test"]),"expandedTest":metrics(expanded,data["test"])}
    x,y,w=data["test"]
    no_style=x.clone()
    no_style[:,-4:]=0
    report["unconditionalTest"]=metrics(model,(no_style,y,w))
    report["testByStyle"]={}
    for i,style in enumerate(STYLES[1:]):
        m=x[:,16+i]>0
        if m.any():
            report["testByStyle"][style]={"moves":int(m.sum()),**metrics(model,(x[m],y[m],w[m]))}
    print(json.dumps(report),flush=True)
    def packed(t):
        return np.round(t.detach().numpy().astype(float),6).tolist()
    export={"version":1,"styles":STYLES,"report":report,
            "layers":[[packed(layer.weight),packed(layer.bias)] for layer in model if isinstance(layer,nn.Linear)]}
    args.output.write_text("globalThis.CLIMBGEN_MOVE_PRIOR = "+json.dumps(export,separators=(",",":"))+";\n")


if __name__=="__main__":
    main()
