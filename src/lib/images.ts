// Builds an ordered list of candidate images for a card. The UI tries them in
// order, falling back to the next when one fails to load, so cards missing a
// TCGplayer image can still show art from a secondary source.
//
// Each candidate carries its own credit, because two of the sources are somebody
// else's and have to say so. Which one the reader ends up seeing isn't knowable
// on the server — it's whichever URL the browser managed to load — so the credit
// travels WITH the URL and CardImage renders the one that won. Before this, the
// caption was inferred server-side from "no official art exists, so it must be
// the eBay photo", which happened to be true only because eBay was last.

const OP_CODE = /^[A-Za-z0-9]+-[A-Za-z0-9]+$/;

/** Who an image belongs to, and how to say so on screen. */
export interface ImageCredit {
  kind: "ebay" | "cardtrader";
  /** Short form, for the badge over a tile. */
  label: string;
  /** The page to link back to. */
  href: string | null;
  /** eBay only: the asking price, so the caption can name it as a live listing. */
  price?: number | null;
}

export interface ImageSource {
  url: string;
  /** null for art that's ours to show plainly (TCGplayer, optcgapi). */
  credit: ImageCredit | null;
}

// TCGplayer serves tiny 200px thumbnails by default (blurry when displayed
// larger). Upgrade to a crisp 1000x1000 render; keep the 200w as a backup.
function hiRes(url: string): string {
  return url.replace(
    /(tcgplayer-cdn\.tcgplayer\.com\/product\/\d+)_200w\.jpg/,
    "$1_in_1000x1000.jpg",
  );
}

/**
 * Does this card have real card art, as opposed to a seller's photo?
 *
 * Kept for the queries that ask "which cards still have no picture" — the
 * missing-pictures page and the photo queue both reason about it. Captioning no
 * longer uses it: that's decided per-source now, by whichever image loaded.
 */
export function hasOfficialArt(opts: {
  imageUrl: string | null;
  altImageUrls?: string[] | null;
}): boolean {
  return Boolean(opts.imageUrl) || (opts.altImageUrls?.length ?? 0) > 0;
}

export function cardImageSources(opts: {
  game?: string | null;
  number: string | null;
  imageUrl: string | null;
  /** Images from sibling printings that share this card's number. */
  altImageUrls?: string[] | null;
  /** Catalogue art from CardTrader, shown with permission and always credited. */
  cardtraderImageUrl?: string | null;
  cardtraderUrl?: string | null;
  /** A photo from a live eBay listing — last resort, and always attributed. */
  ebayPhotoUrl?: string | null;
  ebayListingUrl?: string | null;
  ebayListingPrice?: number | null;
}): ImageSource[] {
  const sources: ImageSource[] = [];
  const push = (url: string | null | undefined, credit: ImageCredit | null = null) => {
    if (url && !sources.some((s) => s.url === url)) sources.push({ url, credit });
  };
  // Push a TCGplayer image at high resolution first, original as a backup.
  const pushImg = (u: string | null | undefined) => {
    if (!u) return;
    const hi = hiRes(u);
    push(hi);
    if (hi !== u) push(u);
  };

  // Primary: whatever TCGplayer gave us (null when imageCount was 0).
  pushImg(opts.imageUrl);

  // Fallbacks: sibling printings' images for this card number.
  for (const u of opts.altImageUrls ?? []) pushImg(u);

  // One Piece: the official card art is served by optcgapi at a predictable
  // path keyed on the card code (e.g. OP01-024 -> .../Card_Images/OP01-024.jpg).
  if (opts.game === "onepiece" && opts.number) {
    const code = opts.number.trim().toUpperCase();
    if (OP_CODE.test(code)) {
      push(`https://optcgapi.com/media/static/Card_Images/${code}.jpg`);
    }
  }

  // Then CardTrader's catalogue art, hotlinked from their CDN with permission
  // (see lib/cardtrader.ts). Above eBay because this is a scan of the card
  // rather than a photograph of one copy of it, so it's the better picture by
  // some distance; below everything above because those need no credit at all.
  //
  // Only ever paired with its link: the undertaking we gave was that every one
  // of these is captioned and linked back, and a source with a null href can't
  // honour that. The backfill won't store one, and this won't show one.
  if (opts.cardtraderImageUrl && opts.cardtraderUrl) {
    push(opts.cardtraderImageUrl, {
      kind: "cardtrader",
      label: "Image via CardTrader",
      href: opts.cardtraderUrl,
    });
  }

  // Last: a photo from a live eBay listing. Only reached when nothing above
  // exists, i.e. nobody has photographed this card — whole old Japanese sets.
  // It's a seller's photograph of their own copy: sometimes a clean scan,
  // sometimes sleeved and angled, and for two-part LEGEND cards a picture of both
  // halves on a table. Never reordered above the real art.
  push(opts.ebayPhotoUrl, {
    kind: "ebay",
    label: "listing photo",
    href: opts.ebayListingUrl ?? null,
    price: opts.ebayListingPrice ?? null,
  });

  return sources;
}
