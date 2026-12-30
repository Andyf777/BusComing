// Only the direct stop response is sampled, once per shared network request.
// Relative to the device. Do not move the system clock or rewrite provider ETAs.
export class GmbClock {
  private points: { at: number; offset: number; stamp: number }[] = [];

  measure(start: number, end: number, stamp?: number, httpDate?: number) {
    const rtt = end - start;
    const offset = stamp == null ? NaN : Math.round(stamp - (start + end) / 2);
    const prev = this.points.at(-1);
    if (prev && (end < prev.at || end - prev.at > 60_000)) this.points = [];
    // A lagging feed alone is never proof of a fast device. Require the
    // independently exposed HTTP clock for a negative adjustment.
    const corroborated = httpDate != null && Number.isFinite(httpDate) &&
      stamp != null && Math.abs(httpDate - stamp) <= 1000;
    if (stamp == null || !Number.isFinite(offset) || rtt < 0 || rtt > 1500 ||
        Math.abs(offset) > 5000 || (offset < 0 && !corroborated)) {
      this.points = [];
    } else if (!this.points.length || (end - prev!.at >= 5000 && stamp > prev!.stamp)) {
      this.points = [...this.points.slice(-2), { at: end, offset, stamp }];
    }
    const values = this.points.map(p => p.offset).sort((a, b) => a - b);
    const stable = values.length === 3 && values[2] - values[0] <= 600 &&
      Math.abs(values[1] - offset) <= 600 && Math.abs(values[1]) > 1000;
    return { offset: Number.isFinite(offset) ? offset : undefined, rtt,
      samples: values.length, correction: stable ? values[1] : 0 };
  }
}
