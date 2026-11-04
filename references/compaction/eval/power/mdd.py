# Cluster-robust detection power (paired t on per-prefix mean differences), alpha 0.05 two-sided.
import numpy as np
from scipy.stats import norm, t as tdist
rng = np.random.default_rng(11)
def power(npf, per, pA, d, rho=0.4, icc=0.10, reps=1500):
    tA, tB = norm.ppf(pA), norm.ppf(pA - d); hit = 0; n = npf * per
    for _ in range(reps):
        u = rng.normal(0, np.sqrt(icc), npf).repeat(per)
        z = rng.multivariate_normal([0, 0], [[1, rho], [rho, 1]], n) * np.sqrt(1 - icc)
        diff = (((z[:, 0] + u) < tA).astype(int) - ((z[:, 1] + u) < tB).astype(int)).reshape(npf, per).mean(1)
        se = diff.std(ddof=1) / np.sqrt(npf)
        if se > 0 and abs(diff.mean() / se) > tdist.ppf(0.975, npf - 1): hit += 1
    return hit / reps
for npf, per in [(6, 7), (20, 10), (40, 10), (60, 10)]:
    print(f"{npf}x{per}", " ".join(f"{d*100:.0f}pt:{power(npf, per, 0.35, d):.2f}" for d in (0.05, 0.08, 0.10, 0.15, 0.25)))
