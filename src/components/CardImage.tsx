"use client";

import { useState } from "react";
import type { ImageSource } from "@/lib/images";
import { money } from "@/lib/format";

/**
 * Renders a card image, advancing through `sources` whenever one fails to load.
 * When every source is exhausted (or there are none), shows a styled placeholder
 * with the card name so the grid never has broken images or empty gaps.
 *
 * Also renders the credit for whichever source actually loaded. This component is
 * the only thing that knows which one that was — the server can propose an order,
 * but the browser decides — so borrowed art gets named here or nowhere. Two of the
 * sources aren't ours: CardTrader's catalogue art, shown under the terms we agreed
 * with them, and a photograph belonging to an eBay seller.
 */
export function CardImage({
  sources,
  alt,
  caption,
  noun = "card",
}: {
  sources: ImageSource[];
  alt: string;
  /**
   * Spell the credit out underneath instead of tucking a badge into the corner.
   * For the card page, where there's room to say what the picture is and why it
   * isn't the usual artwork.
   */
  caption?: boolean;
  /** "card" or "product" — a booster box isn't a card, and the caption says so. */
  noun?: string;
}) {
  const [idx, setIdx] = useState(0);
  const current = sources[idx];

  if (!current) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-gradient-to-br from-panel-hi to-transparent p-3 text-center">
        <span className="text-2xl opacity-30">🃏</span>
        <span className="line-clamp-3 font-mono text-[10px] leading-tight text-ink-faint">
          {alt}
        </span>
      </div>
    );
  }

  const img = (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={current.url}
      alt={alt}
      loading="lazy"
      onError={() => setIdx((i) => i + 1)}
      className="h-full w-full object-contain p-2 transition-transform duration-300 group-hover:scale-105"
    />
  );

  const credit = current.credit;

  // The card page: room for a sentence, so say what the picture actually is.
  if (caption) {
    return (
      <>
        {img}
        {credit && (
          <p className="absolute inset-x-0 bottom-0 bg-graphite/85 px-3 py-1.5 text-[11px] leading-snug text-ink-faint backdrop-blur">
            {credit.kind === "cardtrader" ? (
              <>Image via CardTrader. </>
            ) : (
              <>
                No official picture exists for this {noun}, so this is a photo from a
                live eBay listing
                {credit.price != null ? ` (${money(credit.price)})` : ""}, taken by
                the seller.{" "}
              </>
            )}
            {credit.href && (
              <a
                href={credit.href}
                target="_blank"
                rel="noopener noreferrer nofollow"
                onClick={(e) => e.stopPropagation()}
                className="text-ink-dim underline underline-offset-2 hover:text-ink"
              >
                {credit.kind === "cardtrader" ? "See it there ↗" : "See the listing ↗"}
              </a>
            )}
          </p>
        )}
      </>
    );
  }

  // Everywhere else — grids and tiles. A corner badge, linked where the parent
  // isn't already a link swallowing the click.
  return (
    <>
      {img}
      {credit && (
        <span
          className="absolute bottom-2 right-2 rounded bg-graphite/85 px-1.5 py-0.5 font-mono text-[9px] text-ink-faint backdrop-blur"
          title={
            credit.kind === "cardtrader"
              ? "No picture of this card exists on TCGplayer — this one is from CardTrader's catalogue, shown with their permission."
              : "No official art exists for this card — this is a photo from a live eBay listing."
          }
        >
          {credit.label}
        </span>
      )}
    </>
  );
}
