"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { CardTile, type CardTileProps } from "@/components/CardTile";
import { CONVICTION_STYLES } from "@/components/MoveScoreBadge";
import { convictionTier } from "@/lib/conviction";
import { CONFIDENCE_TEXT, confidenceTier, spreadRatio } from "@/lib/confidence";
import { money, percent, signedMoney } from "@/lib/format";

/**
 * The tile, labelled.
 *
 * Every number on a mover tile has a tooltip, and MethodologyNote explains the maths
 * behind them — but neither tells a first-time reader which number is which. Seven
 * figures in three fonts on a 176px tile is a lot to decode unaided, and the one
 * people most need ("22.5" — the score, the thing the list is sorted by) is also the
 * least self-explanatory.
 *
 * So this takes the real #1 tile and draws callouts to each figure. It's the actual
 * CardTile, not a mock-up: the anchors are `data-legend` attributes on the real
 * elements, so the diagram can never drift from what the tiles below look like, and
 * the figures it explains are the ones the reader is about to see. Which callouts
 * appear follows the data — a Normal printing has no tag to point at, a card with no
 * listings has no spread badge — so the legend only ever labels what's on screen.
 *
 * Positions are measured, not computed: the markers and connector lines are laid
 * over the tile after mount from getBoundingClientRect, so font loading, name
 * wrapping and the badges' flex-wrap all just work. Lines are desktop-only (the
 * columns collapse under the tile on mobile); the numbered markers carry the mapping
 * on both.
 */

type Key = "rank" | "printing" | "score" | "believed" | "spread" | "price" | "change";

interface Callout {
  key: Key;
  /** Which side of the tile the callout sits on. */
  side: "left" | "right";
  title: string;
  /** The figure as it appears on the tile, so the eye can match it. */
  sample: React.ReactNode;
  body: React.ReactNode;
}

interface Placement {
  key: Key;
  /** Marker centre, relative to the wrapper. */
  mx: number;
  my: number;
  /** Connector start (the callout's tile-facing edge). Null when stacked. */
  sx: number | null;
  sy: number | null;
}

const MD_QUERY = "(min-width: 768px)";

/**
 * Marker centre to element edge. The marker is 16px across with a 2px ring, so 10
 * puts its inner edge exactly on the element's edge — touching, never covering.
 */
const MARKER_OUTSET = 10;

export function TileLegend({ tile, windowDays }: { tile: CardTileProps; windowDays: number }) {
  const callouts = buildCallouts(tile, windowDays);
  const left = callouts.filter((c) => c.side === "left");
  const right = callouts.filter((c) => c.side === "right");
  const rows = Math.max(left.length, right.length, 3);

  const wrapRef = useRef<HTMLDivElement>(null);
  const [placements, setPlacements] = useState<Placement[]>([]);
  const keys = callouts.map((c) => c.key).join(",");

  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;

    const update = () => {
      const w = wrap.getBoundingClientRect();
      const wide = window.matchMedia(MD_QUERY).matches;
      const next: Placement[] = [];
      for (const key of keys.split(",") as Key[]) {
        const box = wrap.querySelector<HTMLElement>(`[data-callout="${key}"]`);
        const target = wrap.querySelector<HTMLElement>(`[data-legend="${key}"]`);
        if (!box || !target) continue;
        const left = box.dataset.side === "left";
        const t = target.getBoundingClientRect();
        const b = box.getBoundingClientRect();
        next.push({
          key,
          mx: (left ? t.left - MARKER_OUTSET : t.right + MARKER_OUTSET) - w.left,
          my: t.top + t.height / 2 - w.top,
          sx: wide ? (left ? b.right : b.left) - w.left : null,
          sy: wide ? b.top + b.height / 2 - w.top : null,
        });
      }
      setPlacements(next);
    };

    update();
    const ro = new ResizeObserver(update);
    ro.observe(wrap);
    // Web fonts swap in after first paint and shift every anchor by a few pixels.
    document.fonts?.ready.then(update);
    return () => ro.disconnect();
  }, [keys]);

  const index = (key: Key) => callouts.findIndex((c) => c.key === key) + 1;

  return (
    <section className="rounded-2xl border border-edge bg-panel p-5">
      <h3 className="font-display text-base font-bold tracking-tight text-ink">
        How to read a tile
      </h3>
      <p className="mt-1 text-sm leading-relaxed text-ink-dim">
        This is the #1 card below, labelled. Every tile on the list wears the same
        numbers in the same places.
      </p>

      <div
        ref={wrapRef}
        className="relative mt-5 grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_11rem_minmax(0,1fr)] md:gap-x-8 md:gap-y-3"
      >
        {/* Connector lines. Under the markers, over the tile. */}
        <svg
          aria-hidden
          className="pointer-events-none absolute inset-0 z-10 hidden h-full w-full overflow-visible text-gold md:block"
        >
          {placements.map((p) =>
            p.sx == null || p.sy == null ? null : (
              <g key={p.key} strokeOpacity={0.6} stroke="currentColor" fill="none">
                <path d={connector(p.sx, p.sy, p.mx, p.my)} strokeWidth={1.25} />
                <circle cx={p.sx} cy={p.sy} r={2.5} fill="currentColor" stroke="none" />
              </g>
            ),
          )}
        </svg>

        {/* Numbered markers on the tile itself. */}
        {placements.map((p) => (
          <span
            key={p.key}
            aria-hidden
            className="pointer-events-none absolute z-20 flex h-4 w-4 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-gold font-mono text-[9px] font-bold leading-none text-graphite shadow-[0_0_0_2px_var(--color-graphite)]"
            style={{ left: p.mx, top: p.my }}
          >
            {index(p.key)}
          </span>
        ))}

        {/* The tile. Fixed at the width it has on a phone, so the badges wrap the
            same way they do there — the most cramped, and so most confusing, case. */}
        <div
          className={`order-first w-44 justify-self-center md:col-start-2 md:row-start-1 md:self-center ${ROW_SPAN[rows]}`}
        >
          <CardTile {...tile} />
        </div>

        {left.map((c, i) => (
          <CalloutBox
            key={c.key}
            callout={c}
            n={index(c.key)}
            className={`${ORDER[index(c.key)]} md:col-start-1 ${ROW_START[leftRow(i, left.length, rows)]}`}
          />
        ))}
        {right.map((c, i) => (
          <CalloutBox
            key={c.key}
            callout={c}
            n={index(c.key)}
            className={`${ORDER[index(c.key)]} md:col-start-3 ${ROW_START[i + 1]}`}
          />
        ))}
      </div>
    </section>
  );
}

// Tailwind only emits classes it can see, so placement is a lookup rather than a
// template string. Four rows is the most any tile can need; seven callouts likewise.
//
// Stacked (mobile) the callouts read 1..7 in tile order; from md up the grid
// placement takes over and `order` has to get out of the way.
const ORDER: Record<number, string> = {
  1: "order-1 md:order-none",
  2: "order-2 md:order-none",
  3: "order-3 md:order-none",
  4: "order-4 md:order-none",
  5: "order-5 md:order-none",
  6: "order-6 md:order-none",
  7: "order-7 md:order-none",
};
const ROW_START: Record<number, string> = {
  1: "md:row-start-1",
  2: "md:row-start-2",
  3: "md:row-start-3",
  4: "md:row-start-4",
};
const ROW_SPAN: Record<number, string> = {
  3: "md:row-span-3",
  4: "md:row-span-4",
};

/**
 * Left-hand callouts pin to the top and bottom rows (rank is at the tile's top,
 * price at its bottom) with anything else spread between.
 */
function leftRow(i: number, count: number, rows: number): number {
  if (count === 1) return 1;
  return 1 + Math.round((i * (rows - 1)) / (count - 1));
}

/** A horizontal-tangent S-curve: leaves the callout flat, arrives at the marker flat. */
function connector(sx: number, sy: number, mx: number, my: number): string {
  const bend = Math.max(24, Math.abs(mx - sx) * 0.45);
  const dir = mx > sx ? 1 : -1;
  return `M ${sx} ${sy} C ${sx + bend * dir} ${sy}, ${mx - bend * dir} ${my}, ${mx} ${my}`;
}

function CalloutBox({
  callout,
  n,
  className,
}: {
  callout: Callout;
  n: number;
  className: string;
}) {
  return (
    <div
      data-callout={callout.key}
      data-side={callout.side}
      className={`flex flex-col gap-1 rounded-xl border border-edge bg-graphite p-3 md:self-center ${className}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span
          aria-hidden
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-gold font-mono text-[9px] font-bold leading-none text-graphite"
        >
          {n}
        </span>
        <span className="text-sm font-medium text-ink">{callout.title}</span>
        <span className="ml-auto shrink-0">{callout.sample}</span>
      </div>
      <p className="text-xs leading-relaxed text-ink-faint">{callout.body}</p>
    </div>
  );
}

const SPREAD_STYLES: Record<string, string> = {
  high: "bg-up/10 text-up",
  medium: "bg-gold/10 text-gold-bright",
  low: "bg-down/10 text-down-bright",
};

/** Which callouts this tile earns, in the order the eye reads the tile. */
function buildCallouts(tile: CardTileProps, windowDays: number): Callout[] {
  const { rank, subTypeName, move, change, price, lowPrice, highPrice } = tile;
  const up = change ? change.pct >= 0 : true;
  const ratio = spreadRatio(lowPrice, highPrice);
  const days = `${windowDays} day${windowDays === 1 ? "" : "s"}`;
  const out: Callout[] = [];

  out.push({
    key: "rank",
    side: "left",
    title: "Rank",
    sample: (
      <span className="rounded-md bg-panel-hi px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-ink-dim">
        #{rank}
      </span>
    ),
    body: (
      <>
        Its place on the list. Ordered by the{" "}
        <strong className="font-medium text-ink-dim">score</strong>, not the raw % —
        so a smaller move we trust can sit above a bigger one we don&apos;t.
      </>
    ),
  });

  if (subTypeName && subTypeName !== "Normal") {
    out.push({
      key: "printing",
      side: "right",
      title: "Printing",
      sample: (
        <span className="rounded-md border border-gold/40 px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-wide text-gold-bright">
          {subTypeName}
        </span>
      ),
      body: (
        <>
          Which version this is. Each printing is tracked on its own, so a{" "}
          {subTypeName} copy is never compared against a Normal one.
        </>
      ),
    });
  }

  if (move) {
    out.push({
      key: "score",
      side: "left",
      title: "Score",
      sample: (
        <span
          className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
            move.score >= 0 ? "bg-up/10 text-up" : "bg-down/10 text-down-bright"
          }`}
        >
          {Math.abs(move.score).toFixed(1)}
        </span>
      ),
      body: (
        <>
          <strong className="font-medium text-ink-dim">
            The number the list is sorted by.
          </strong>{" "}
          0 to 99.9: the change, spread over the days it really took, times how much
          of it we believe. Green for a rise, red for a fall.
        </>
      ),
    });
    out.push({
      key: "believed",
      side: "right",
      title: "Believed",
      sample: (
        <span
          className={`font-mono text-[10px] tabular-nums ${CONVICTION_STYLES[convictionTier(move.conviction)]}`}
        >
          {Math.round(move.conviction)}% believed
        </span>
      ),
      body: (
        <>
          How much of the move we trust. Two things multiplied: do sellers agree on
          the price, and is a swing this size normal for this card. Green from 80%,
          gold from 55%, red below that.
        </>
      ),
    });
  }

  if (ratio != null) {
    const tier = confidenceTier(lowPrice, highPrice);
    out.push({
      key: "spread",
      side: "right",
      title: "Spread",
      sample: (
        <span
          className={`rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${SPREAD_STYLES[tier]}`}
        >
          {CONFIDENCE_TEXT[tier]} · {ratio.toFixed(1)}x
        </span>
      ),
      body: (
        <>
          Priciest copy on sale ÷ cheapest. Under 4× sellers broadly agree
          (&ldquo;confident&rdquo;); up to 10× the price is unsettled; past that,
          nobody knows what it&apos;s worth.
        </>
      ),
    });
  }

  out.push({
    key: "price",
    side: "left",
    title: "Market price",
    sample: (
      <span
        className={`font-mono text-sm font-semibold tabular-nums ${
          change ? (up ? "text-up-bright" : "text-down-bright") : "text-ink"
        }`}
      >
        {money(price)}
      </span>
    ),
    body: (
      <>
        TCGplayer&apos;s market price today — worked out from real completed sales,
        not what sellers are asking. Coloured by which way it moved.
      </>
    ),
  });

  if (change) {
    const paced = !!move?.paced;
    out.push({
      key: "change",
      side: "right",
      title: "Change",
      sample: (
        <span
          className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
            up
              ? "border-up/40 bg-up/10 text-up-bright"
              : "border-down/40 bg-down/10 text-down-bright"
          }`}
        >
          {up ? "▲" : "▼"} {percent(change.pct)}
          {!paced && (
            <span className="ml-1 font-normal opacity-70">{signedMoney(change.abs)}</span>
          )}
        </span>
      ),
      body: paced ? (
        <>
          What the price did over the last {days}. The line under it is the catch:
          this price had gone stale, so the move really spans {move!.effectiveDays}{" "}
          days, and that line restates it at the honest per-{days} rate.
        </>
      ) : (
        <>
          What the price did over the last {days}, and the same move in dollars. When
          a price had gone stale, the second line instead shows the move spread over
          the days it really took.
        </>
      ),
    });
  }

  return out;
}
