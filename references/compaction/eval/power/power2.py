# Power of a paired comparison of violation rates (policy A vs B on the same plants).
# Exact McNemar (two-sided 0.05) for "detect a difference"; paired TOST (90% CI inside +-margin) for "declare a tie".
# Plants are nested in prefixes: outcomes share a per-prefix random effect (ICC), so effective n < plants.
import numpy as np
from scipy.stats import binomtest, norm
rng = np.random.default_rng(7)

def sim(n_prefix, per_prefix, pA, d, rho, icc, reps=1500, margin=0.10):
    pB = pA - d
    tA, tB = norm.ppf(pA), norm.ppf(pB)
    det = eq = 0
    n = n_prefix * per_prefix
    for _ in range(reps):
        u = rng.normal(0, np.sqrt(icc), n_prefix).repeat(per_prefix)   # prefix effect
        z = rng.multivariate_normal([0, 0], [[1, rho], [rho, 1]], n) * np.sqrt(1 - icc)
        a = (z[:, 0] + u) < tA
        b = (z[:, 1] + u) < tB
        n10, n01 = int((a & ~b).sum()), int((~a & b).sum())
        if n10 + n01 and binomtest(n10, n10 + n01, 0.5).pvalue < 0.05:
            det += 1
        # cluster-robust paired TOST
        diff = (a.astype(int) - b.astype(int)).reshape(n_prefix, per_prefix).mean(1)
        m, se = diff.mean(), diff.std(ddof=1) / np.sqrt(n_prefix) if n_prefix > 1 else 1
        if abs(m) + 1.645 * se < margin:
            eq += 1
    return det / reps, eq / reps

print("prefixes x plants | n | power to detect 15 / 25 pts | P(declare tie | true diff 0, margin 10)")
for npf, per in [(6, 7), (12, 8), (20, 10), (40, 10), (60, 10), (100, 8)]:
    r15 = sim(npf, per, 0.35, 0.15, 0.4, 0.10)
    r25 = sim(npf, per, 0.35, 0.25, 0.4, 0.10)
    r0 = sim(npf, per, 0.30, 0.0, 0.4, 0.10)
    print(f"{npf:>3} x {per:<2} | {npf*per:>4} | {r15[0]:.2f} / {r25[0]:.2f} | {r0[1]:.2f}")
