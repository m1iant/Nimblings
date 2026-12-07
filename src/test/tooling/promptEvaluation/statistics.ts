/** Two-sided 95% normal quantile. */
const Z_95 = 1.959963984540054;

export type ProportionInterval = { rate: number; lower: number; upper: number };

/** Wilson score interval for k successes in n trials; null when n is 0. */
export function wilsonInterval(successes: number, trials: number, z = Z_95): ProportionInterval | null {
	assertCounts(successes, trials);
	if (trials === 0) return null;
	const rate = successes / trials;
	const z2 = z * z;
	const denominator = 1 + z2 / trials;
	const centre = (rate + z2 / (2 * trials)) / denominator;
	const half = (z / denominator) * Math.sqrt((rate * (1 - rate)) / trials + z2 / (4 * trials * trials));
	return { rate, lower: Math.max(0, centre - half), upper: Math.min(1, centre + half) };
}

/**
 * Newcombe's hybrid score interval for the difference rateB − rateA, built
 * from the two Wilson intervals; null when either arm is empty.
 */
export function newcombeDifference(
	successesA: number,
	trialsA: number,
	successesB: number,
	trialsB: number,
	z = Z_95,
): { difference: number; lower: number; upper: number } | null {
	const a = wilsonInterval(successesA, trialsA, z);
	const b = wilsonInterval(successesB, trialsB, z);
	if (!a || !b) return null;
	const difference = b.rate - a.rate;
	return {
		difference,
		lower: difference - Math.sqrt((b.rate - b.lower) ** 2 + (a.upper - a.rate) ** 2),
		upper: difference + Math.sqrt((b.upper - b.rate) ** 2 + (a.rate - a.lower) ** 2),
	};
}

/**
 * Two-sided Fisher exact test for the 2×2 table [[kA, nA−kA], [kB, nB−kB]]:
 * with both margins fixed, sum the probability of every table no more
 * likely than the observed one. Uses log-factorials, never raw factorials.
 */
export function fisherExactTwoSided(
	successesA: number,
	trialsA: number,
	successesB: number,
	trialsB: number,
): number | null {
	assertCounts(successesA, trialsA);
	assertCounts(successesB, trialsB);
	const total = trialsA + trialsB;
	if (trialsA === 0 || trialsB === 0) return null;
	const successes = successesA + successesB;
	const logChoose = (n: number, k: number) => logFactorial(n) - logFactorial(k) - logFactorial(n - k);
	const logDenominator = logChoose(total, successes);
	const probability = (x: number) =>
		Math.exp(logChoose(trialsA, x) + logChoose(trialsB, successes - x) - logDenominator);
	const observed = probability(successesA);
	let p = 0;
	for (let x = Math.max(0, successes - trialsB); x <= Math.min(trialsA, successes); x += 1) {
		const candidate = probability(x);
		// Relative tolerance keeps tables equal to the observed one from being dropped by rounding.
		if (candidate <= observed * (1 + 1e-7)) p += candidate;
	}
	return Math.min(1, p);
}

const logFactorials: number[] = [0];

function logFactorial(n: number): number {
	for (let i = logFactorials.length; i <= n; i += 1)
		logFactorials[i] = (logFactorials[i - 1] as number) + Math.log(i);
	return logFactorials[n] as number;
}

function assertCounts(successes: number, trials: number): void {
	if (!Number.isInteger(successes) || !Number.isInteger(trials) || successes < 0 || successes > trials)
		throw new Error(`Invalid counts: ${successes} of ${trials}.`);
}
