import type { ReactNode } from "react";
import type { Async } from "../hooks.ts";
import { explain } from "../lib/api.ts";

/** One consistent loading / error / content treatment for every data-driven page. */
export function Load<T>({
  state,
  children,
  empty,
}: {
  state: Async<T>;
  children: (data: T) => ReactNode;
  empty?: (data: T) => ReactNode | null;
}) {
  if (state.loading && state.data === undefined)
    return <output className="muted">Loading…</output>;
  if (state.error !== undefined) {
    return (
      <div className="notice error" role="alert">
        <p>{explain(state.error)}</p>
        <button onClick={state.reload}>Try again</button>
      </div>
    );
  }
  if (state.data === undefined) return null;
  return <>{empty?.(state.data) ?? children(state.data)}</>;
}

/** A deterministic gradient "poster" from the title: no image assets needed. */
export function Poster({ title }: { title: string }) {
  let h = 0;
  for (const ch of title) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return (
    <div
      className="poster"
      style={{
        background: `linear-gradient(145deg, hsl(${h} 70% 38%), hsl(${(h + 55) % 360} 65% 22%))`,
      }}
      aria-hidden="true"
    >
      <span>{title.slice(0, 2).toUpperCase()}</span>
    </div>
  );
}
