import json, urllib.request, sys, time
RPC="https://bsc-dataseed.binance.org"; C="0x18B2A687610328590Bc8F2e5fEdDe3b582A49cdA"
def rpc(payload):
    for i in range(6):
        try:
            req=urllib.request.Request(RPC,data=json.dumps(payload).encode(),headers={"Content-Type":"application/json","User-Agent":"research"})
            with urllib.request.urlopen(req,timeout=30) as r: return json.load(r)
        except Exception as e: err=e; time.sleep(2+2*i)
    raise err
cur=int(rpc({"jsonrpc":"2.0","id":1,"method":"eth_call","params":[{"to":C,"data":"0x76671808"},"latest"]})["result"],16)
print("currentEpoch",cur, flush=True)
if len(sys.argv)>1 and sys.argv[1]=="probe":
    r=rpc({"jsonrpc":"2.0","id":1,"method":"eth_call","params":[{"to":C,"data":"0x8c65c81f"+hex(cur-2)[2:].rjust(64,"0")},"latest"]})
    print(r); sys.exit()
N=int(sys.argv[1]); out=open("cake/rounds.jsonl","a",buffering=1); B=20
for start in range(cur-1-N, cur-1, B):
    batch=[{"jsonrpc":"2.0","id":e,"method":"eth_call","params":[{"to":C,"data":"0x8c65c81f"+hex(e)[2:].rjust(64,"0")},"latest"]} for e in range(start,min(start+B,cur-1))]
    for attempt in range(8):
        res=rpc(batch)
        if isinstance(res,list) and all("result" in x for x in res): break
        time.sleep(3+3*attempt)
    else:
        print("gave up on batch",start, flush=True); continue
    for x in res:
        if "result" not in x: continue
        h=x["result"][2:]; w=[int(h[i:i+64],16) for i in range(0,len(h),64)]
        if len(w)<14: continue
        s=lambda v: v-(1<<256) if v>=1<<255 else v
        out.write(json.dumps({"e":w[0],"start":w[1],"lock":w[2],"close":w[3],"lp":s(w[4])/1e8,"cp":s(w[5])/1e8,"tot":w[8]/1e18,"bull":w[9]/1e18,"bear":w[10]/1e18,"base":w[11]/1e18,"rew":w[12]/1e18,"ok":w[13]})+"\n")
    if (start//B)%250==0: print(start, flush=True)
    time.sleep(0.15)
