"""PancakeSwap Prediction (BNB, 5-minute rounds): strategy test on on-chain round history.

Payout for a winning side = rewardAmount / that side's pool (stake included; the 3% fee
is already out of rewardAmount). Tie (lock == close): every bet loses. A round with no
oracle call or no opposing bets is skipped. EV is per 1 unit staked: mean(return) - 1.

Caveat built into every "pool" rule: the final pools are only known at lock. A bettor
deciding in the last seconds sees most but not all of it, so pool-based results are an
upper bound. And our own stake would shift the payout: pools are small.
"""
import json, math, statistics as st, sys
from collections import defaultdict

def wilson(w, n, z=1.96):
    if n == 0: return 0
    p = w / n; d = 1 + z * z / n
    return (p + z * z / (2 * n) - z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d

R = {}
for line in open(sys.argv[1] if len(sys.argv) > 1 else "cake/rounds.jsonl"):
    r = json.loads(line); R[r["e"]] = r
E = sorted(R)
rounds = []
for e in E:
    r = R[e]
    if not r["ok"] or r["lp"] <= 0 or r["cp"] <= 0: continue
    up = r["cp"] > r["lp"]; tie = r["cp"] == r["lp"]
    r["res"] = "tie" if tie else ("up" if up else "down")
    r["pay_up"] = r["rew"] / r["bull"] if r["bull"] > 0 and r["rew"] > 0 else None
    r["pay_dn"] = r["rew"] / r["bear"] if r["bear"] > 0 and r["rew"] > 0 else None
    # payout a bettor is shown just before lock if both sides have money (0.97 * total / side)
    r["odds_up"] = 0.97 * r["tot"] / r["bull"] if r["bull"] > 0 else None
    r["odds_dn"] = 0.97 * r["tot"] / r["bear"] if r["bear"] > 0 else None
    rounds.append(r)
byE = {r["e"]: r for r in rounds}

def ret(r, side):
    if r["res"] == "tie": return 0.0
    if r["res"] != side: return 0.0
    p = r["pay_up"] if side == "up" else r["pay_dn"]
    return p if p is not None else 0.97  # no opposing bets: 97% back

def score(name, picks):
    """picks: list of (round, side)."""
    if not picks: print(f"  {name:<52} n=0"); return
    rs = [ret(r, s) for r, s in picks]
    w = sum(1 for (r, s) in picks if r["res"] == s)
    n = len(picks); ev = st.mean(rs) - 1
    half = n // 2
    ev1 = st.mean(rs[:half]) - 1 if half else 0; ev2 = st.mean(rs[half:]) - 1 if half else 0
    se = st.pstdev(rs) / math.sqrt(n)
    print(f"  {name:<52} n={n:6}  win {w/n:5.1%} (floor {wilson(w,n):5.1%})  EV {ev:+6.1%} ±{1.96*se:4.1%}  halves {ev1:+5.1%} / {ev2:+5.1%}")

t0, t1 = rounds[0]["lock"], rounds[-1]["lock"]
import datetime as dt
d = lambda t: dt.datetime.fromtimestamp(t, dt.timezone.utc).strftime("%Y-%m-%d")
ups = sum(r["res"] == "up" for r in rounds); ties = sum(r["res"] == "tie" for r in rounds)
print(f"{len(rounds)} rounds {d(t0)} → {d(t1)} · up {ups/len(rounds):.1%} · down {(len(rounds)-ups-ties)/len(rounds):.1%} · tie {ties/len(rounds):.2%}")
print(f"pool per round: median {st.median(r['tot'] for r in rounds):.2f} BNB · mean {st.mean(r['tot'] for r in rounds):.2f} BNB")
print(f"BNB {rounds[0]['lp']:.2f} → {rounds[-1]['cp']:.2f}")

print("\n1. Always one side")
score("always UP", [(r, "up") for r in rounds])
score("always DOWN", [(r, "down") for r in rounds])

print("\n2. Crowd: bet with or against the bigger pool (final pool = upper bound)")
fav = lambda r: "up" if r["bull"] > r["bear"] else "down"
dog = lambda r: "down" if r["bull"] > r["bear"] else "up"
both = [r for r in rounds if r["bull"] > 0 and r["bear"] > 0]
score("bet the favourite (bigger pool)", [(r, fav(r)) for r in both])
score("bet the underdog (smaller pool)", [(r, dog(r)) for r in both])
for lo in (2.5, 3.0, 4.0):
    score(f"underdog only when its odds ≥ {lo}x", [(r, dog(r)) for r in both if (r["odds_up"] if dog(r) == "up" else r["odds_dn"]) >= lo])

print("\n3. Price moves known at bet time (lock price of this round vs earlier locks)")
def mom(r, k):
    p = byE.get(r["e"] - k)
    return None if p is None else r["lp"] / p["lp"] - 1
for k, lab in ((1, "last 5 min"), (3, "last 15 min"), (6, "last 30 min")):
    picks_with = []; picks_against = []
    for r in rounds:
        m = mom(r, k)
        if m is None or m == 0: continue
        picks_with.append((r, "up" if m > 0 else "down")); picks_against.append((r, "down" if m > 0 else "up"))
    score(f"with the {lab} move", picks_with)
    score(f"against the {lab} move", picks_against)
for th in (0.003, 0.005, 0.01):
    score(f"fade: BNB down ≥{th:.1%} over 30 min → UP", [(r, "up") for r in rounds if (m := mom(r, 6)) is not None and m <= -th])
    score(f"fade: BNB up ≥{th:.1%} over 30 min → DOWN", [(r, "down") for r in rounds if (m := mom(r, 6)) is not None and m >= th])

print("\n4. Last known result (round n-2 closed before round n locks)")
picks_same = []; picks_flip = []
for r in rounds:
    p = byE.get(r["e"] - 2)
    if p is None or p["res"] == "tie": continue
    picks_same.append((r, p["res"])); picks_flip.append((r, "down" if p["res"] == "up" else "up"))
score("repeat the last known result", picks_same)
score("flip the last known result", picks_flip)
