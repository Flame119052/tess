import json,sys
from tokenizers import Tokenizer
import onnxruntime as ort, numpy as np
d="/Volumes/DellSSD/tess-models/bge-small-en-v1.5"
tok=Tokenizer.from_file(d+"/tokenizer.json")
texts=json.load(open(sys.argv[1]))
ids=[tok.encode(t).ids[:256] for t in texts]
s=ort.InferenceSession(d+"/onnx/model_quantized.onnx")
embs=[]
for i in ids:
    a=np.array([i],dtype=np.int64)
    feeds={"input_ids":a,"attention_mask":np.ones_like(a)}
    if "token_type_ids" in [x.name for x in s.get_inputs()]: feeds["token_type_ids"]=np.zeros_like(a)
    h=s.run(None,feeds)[0][0,0]; h=h/np.linalg.norm(h); embs.append(h.tolist())
json.dump({"ids":ids,"embs":embs},open(sys.argv[2],"w"))
