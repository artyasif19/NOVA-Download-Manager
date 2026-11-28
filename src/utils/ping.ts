/** Plain-language rating of a ping (latency) in milliseconds. Lower is better. */
export interface PingQuality {
  label: string;
  hint: string;
  color: string; // tailwind text colour class
  bar: string; // tailwind background colour class
}

export function pingQuality(ms: number): PingQuality {
  if (ms < 30) return { label: 'Excellent', hint: 'Very fast response', color: 'text-emerald-400', bar: 'bg-emerald-500' };
  if (ms < 60) return { label: 'Good', hint: 'Fast response', color: 'text-lime-400', bar: 'bg-lime-500' };
  if (ms < 100) return { label: 'Fair', hint: 'Normal response', color: 'text-amber-300', bar: 'bg-amber-400' };
  if (ms < 200) return { label: 'High', hint: 'Slow response, downloads may start slowly', color: 'text-orange-400', bar: 'bg-orange-500' };
  return { label: 'Very high', hint: 'Very slow response, expect delays', color: 'text-rose-400', bar: 'bg-rose-500' };
}

/** Jitter = how much the ping changes from moment to moment (steadier is better). */
export function jitterQuality(ms: number): PingQuality {
  if (ms < 5) return { label: 'Excellent', hint: 'Very steady connection', color: 'text-emerald-400', bar: 'bg-emerald-500' };
  if (ms < 15) return { label: 'Good', hint: 'Steady connection', color: 'text-lime-400', bar: 'bg-lime-500' };
  if (ms < 30) return { label: 'Fair', hint: 'Slightly unsteady', color: 'text-amber-300', bar: 'bg-amber-400' };
  if (ms < 60) return { label: 'High', hint: 'Unsteady connection', color: 'text-orange-400', bar: 'bg-orange-500' };
  return { label: 'Very high', hint: 'Very unsteady connection', color: 'text-rose-400', bar: 'bg-rose-500' };
}
