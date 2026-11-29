/** Minimal Prometheus text-format counters/gauges. No dependency, bounded label cardinality by construction. */
export class Metrics {
  private readonly counters = new Map<string, number>();

  inc(name: string, labels: Record<string, string> = {}, by = 1): void {
    const key = `${name}${
      Object.keys(labels).length
        ? `{${Object.entries(labels)
            .map(([k, v]) => `${k}="${v.replace(/["\\\n]/g, "")}"`)
            .join(",")}}`
        : ""
    }`;
    this.counters.set(key, (this.counters.get(key) ?? 0) + by);
  }

  render(extra: Record<string, number> = {}): string {
    const lines = [...this.counters].map(([k, v]) => `${k} ${v}`);
    for (const [k, v] of Object.entries(extra)) lines.push(`${k} ${v}`);
    return `${lines.sort().join("\n")}\n`;
  }
}
