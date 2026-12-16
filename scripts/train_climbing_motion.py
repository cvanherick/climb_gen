"""Fit and evaluate small contact-conditioned pelvis motion baselines locally."""

import argparse
import json
from collections import Counter
from pathlib import Path

import numpy as np

from collect_tb2_media import DEFAULT_OUTPUT, write_json


def features(row):
    dx,dy,sx,sy=row["geometry"]
    return [1.0, dx, dy, sx, sy, np.hypot(dx,dy), float(row["kind"]=="foot"),
            float(row["category"]=="cross"), float(row["category"]=="high"), float(row["category"]=="match")]


def targets(row):
    # Fixed endpoints are supplied by IK during retargeting. Predict only
    # the seven interior in-plane/depth residuals and log movement duration.
    return [*np.ravel(np.asarray(row["root_residual"][1:-1])/100), np.log(row["phase"][1]/1000)]


def partition(rows, source):
    if source=="way-up":
        group,route="p8","green"
        test=[r for r in rows if r["climber_group"]==group and r["route"]==route]
    else:
        groups=[key for key,_ in sorted(Counter(r["climber_group"] for r in rows).items(), key=lambda item:(-item[1],item[0]))[:3]]
        test=[r for r in rows if r["climber_group"] in groups]
    excluded_groups={r["climber_group"] for r in test}
    excluded_routes={r["route"] for r in test}
    train=[r for r in rows if r["climber_group"] not in excluded_groups and r["route"] not in excluded_routes]
    return train,test


def fit(train,test):
    x=np.asarray([features(r) for r in train])
    y=np.asarray([targets(r) for r in train])
    q=np.asarray([features(r) for r in test])
    observed=np.asarray([targets(r) for r in test])
    weights=np.asarray([r["quality"] for r in train])
    offset=x[:,1:].mean(axis=0)
    scale=np.maximum(x[:,1:].std(axis=0),.25)
    x[:,1:]=(x[:,1:]-offset)/scale
    q[:,1:]=(q[:,1:]-offset)/scale
    penalty=np.eye(x.shape[1])*4
    penalty[0,0]=1e-6
    coefficients=np.linalg.solve(x.T@(weights[:,None]*x)+penalty,x.T@(weights[:,None]*y))
    learned=q@coefficients
    nearest,average=[],[]
    for query in test:
        eligible=[(i,r) for i,r in enumerate(train) if r["kind"]==query["kind"]]
        ordered=sorted(eligible,key=lambda pair:np.linalg.norm(np.subtract(query["geometry"],pair[1]["geometry"]))
                       + .48*(query["category"]!=pair[1]["category"]))
        nearest.append(np.median(y[[i for i,_ in ordered[:5]]],axis=0))
        average.append(np.median(y[[i for i,_ in eligible]],axis=0))
    straight=np.asarray(average).copy()
    straight[:,:-1]=0
    def score(prediction):
        residual=prediction[:,:-1]-observed[:,:-1]
        active=2 if test[0]["source"]=="way-up" else 3
        distance=np.linalg.norm(residual.reshape(len(observed),7,3)[:,:,:active],axis=2)
        return {"pelvis_path_error_body_scale":round(float(distance.mean()),4),
                "transfer_duration_mae_ms":round(float(1000*np.mean(np.abs(np.exp(prediction[:,-1])-np.exp(observed[:,-1])))),1)}
    return {"model":"ridge regression, 10 contact/geometry features → 21 pelvis residuals plus log duration",
            "parameters":int(coefficients.size),"training_moves":len(train),"validation_moves":len(test),
            "train_groups":len({r["climber_group"] for r in train}),"validation_groups":len({r["climber_group"] for r in test}),
            "metrics":{"straight":score(straight),"per_limb_median":score(np.array(average)),
                       "five_nearest":score(np.array(nearest)),"ridge":score(learned)}}, {
               "offset":offset.tolist(),"scale":scale.tolist(),"weights":coefficients.tolist()
            }


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--windows",type=Path,default=DEFAULT_OUTPUT/"motion/windows.jsonl")
    parser.add_argument("--out",type=Path,default=DEFAULT_OUTPUT/"motion/model-evaluation.json")
    args=parser.parse_args()
    rows=[json.loads(line) for line in args.windows.read_text().splitlines()]
    reports={}
    for source in sorted({r["source"] for r in rows}):
        train,test=partition([r for r in rows if r["source"]==source],source)
        if len(train)<25 or len(test)<10 or len({r["kind"] for r in train})<2:
            continue
        reports[source],weights=fit(train,test)
        write_json(args.out.with_name(source+"-root-ridge.json"),weights)
    write_json(args.out,reports)
    print(json.dumps(reports,indent=2))


if __name__=="__main__":
    main()
