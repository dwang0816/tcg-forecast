/**
 * CardTrader Full API — a source of real card art for the products TCGplayer
 * never photographed.
 *
 * Permission: Marc at CardTrader confirmed by email on 2026-07-30 that the API
 * is publicly accessible and we're welcome to use it for this, provided we stay
 * inside the rate limits. What we said we'd do in return is load-bearing, not
 * decoration, so it's encoded here rather than left to whoever writes the UI:
 *
 *   - Read blueprints for the cards we have no art for. Nothing else.
 *   - Hotlink the image so it stays on their CDN — we never copy the file.
 *   - Caption every one "Image via CardTrader" and link to the card's page
 *     there. See blueprintPageUrl(): an image with no resolvable link is
 *     DISCARDED rather than shown uncredited.
 *   - Never republish their pricing. This module doesn't even read it.
 *
 * Unlike lib/ebay.ts, what comes back is catalogue art, not a seller's
 * photograph of their own copy — so it's a genuine picture of the card and
 * sorts above the eBay fallback in cardImageSources(). It still sits below
 * TCGplayer's own art, so nothing that already looks right changes.
 */

const BASE = "https://api.cardtrader.com/api/v2";
const SITE = "https://www.cardtrader.com";

/** Their games, keyed by our slug. Resolved at runtime — ids aren't documented. */
export const CT_GAME_NAME: Record<string, string> = {
  pokemon: "pokemon",
  onepiece: "one piece",
  riftbound: "riftbound",
};

export interface Blueprint {
  id: number;
  name: string;
  version?: string | null;
  game_id: number;
  category_id: number;
  expansion_id: number | null;
  image_url?: string | null;
  /** The field we asked Marc about. May be absent or empty — see matching below. */
  tcg_player_id?: string | number | null;
  scryfall_id?: string | null;
  card_market_ids?: number[] | null;
  /** Undocumented but present on some payloads; the honest source for a link. */
  slug?: string | null;
  url?: string | null;
}

export interface Expansion {
  id: number;
  game_id: number;
  code?: string | null;
  name: string;
}

export interface Game {
  id: number;
  name: string;
  display_name?: string | null;
}

export function cardtraderConfigured(): boolean {
  return Boolean(process.env.CARDTRADER_TOKEN);
}

/**
 * One API call.
 *
 * The token is a JWT from the CardTrader profile settings page — it is NOT
 * obtainable programmatically, so a missing one is a setup error and says so
 * plainly. (lib/ebay.ts learned this the hard way: a silent null read downstream
 * as "not configured" and sent a debugging session after the wrong thing.)
 */
async function ctFetch<T>(path: string): Promise<T> {
  const token = process.env.CARDTRADER_TOKEN;
  if (!token) {
    throw new Error(
      "CARDTRADER_TOKEN is not set. Get the JWT from your CardTrader profile " +
        "settings page and put it in .env.local.",
    );
  }
  const res = await fetch(`${BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `[cardtrader] GET ${path} -> ${res.status} ${res.statusText}` +
        (body ? ` — ${body.slice(0, 200)}` : ""),
    );
  }
  return (await res.json()) as T;
}

export const getGames = () =>
  ctFetch<{ array: Game[] } | Game[]>("/games").then(unwrap<Game>);
export const getExpansions = () => ctFetch<Expansion[]>("/expansions");

/**
 * Every sellable item in one expansion. This is the only bulk endpoint, which is
 * why the backfill walks expansions rather than looking up cards one at a time:
 * one request buys a whole set, and it keeps us far inside the rate limit.
 */
export const exportBlueprints = (expansionId: number) =>
  ctFetch<Blueprint[]>(`/blueprints/export?expansion_id=${expansionId}`);

/** /games has been seen wrapping its payload in { array: [...] }; tolerate both. */
function unwrap<T>(j: { array: T[] } | T[]): T[] {
  return Array.isArray(j) ? j : (j.array ?? []);
}

/**
 * The image, as an absolute URL.
 *
 * Their payloads have carried both absolute URLs and CDN-relative paths
 * depending on the endpoint, and a relative one rendered as-is would resolve
 * against OUR origin and 404 — a broken image on a card page, which is exactly
 * the outcome the fallback chain exists to prevent.
 */
export function blueprintImage(bp: Blueprint): string | null {
  const u = bp.image_url?.trim();
  if (!u) return null;
  if (/^https?:\/\//i.test(u)) return u;
  return `${SITE}${u.startsWith("/") ? "" : "/"}${u}`;
}

/**
 * The card's page on CardTrader — the attribution link we promised.
 *
 * Returns null when the payload gives us nothing to build one from, and callers
 * treat that as "don't use this image". That's deliberate: showing their art
 * without the link is the one thing we said we wouldn't do, and a guessed URL
 * that 404s is worse than no image at all. If this returns null across the
 * board, the probe (`pnpm run cardtrader probe`) prints a raw blueprint so the
 * real field name can be read off it rather than guessed.
 */
export function blueprintPageUrl(bp: Blueprint): string | null {
  const direct = bp.url?.trim();
  if (direct) return /^https?:\/\//i.test(direct) ? direct : `${SITE}${direct}`;
  const slug = bp.slug?.trim();
  if (slug) return `${SITE}/en/cards/${slug}`;
  return null;
}

/** The TCGplayer product id on a blueprint, or null when they haven't mapped it. */
export function tcgPlayerId(bp: Blueprint): number | null {
  const raw = bp.tcg_player_id;
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/* ------------------------------------------------------------------ matching */

/** Lowercase, strip punctuation, collapse spaces. */
const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * A card's name with the variant qualifiers stripped, matching how our catalogue
 * writes them: "Pikachu (Alternate Art) [Promo]" -> "pikachu".
 */
function baseName(name: string): string {
  return norm(name.replace(/\([^)]*\)/g, " ").replace(/\[[^\]]*\]/g, " "));
}

/**
 * Their name for a card, as one comparable string. CardTrader splits the variant
 * off into `version` ("Reverse Holo", "Full Art"), where TCGplayer folds it into
 * the name, so the two only line up once both are flattened.
 */
export function blueprintKey(bp: Blueprint): string {
  return baseName(bp.name);
}

/**
 * Does this blueprint describe the same card as ours?
 *
 * Strict on purpose, and the strictness is bought with experience: this codebase
 * has already shipped 2,543 cards wearing a different card's art, and the ones
 * with no picture are disproportionately the valuable ones. A missing image is
 * recoverable because it's visibly missing; a confident wrong one isn't, because
 * nobody can tell.
 *
 * So the name must match exactly once flattened, and where we have a collector
 * number it must appear in theirs. Callers additionally require the match to be
 * UNIQUE within the expansion — two candidates means we don't know, and not
 * knowing means not showing.
 */
export function blueprintMatches(
  bp: Blueprint,
  card: { name: string; number: string | null },
): boolean {
  if (blueprintKey(bp) !== baseName(card.name)) return false;
  if (!card.number) return true;

  // Numbers are written every which way — "004/052", "4/52", "SV-P 001". Compare
  // the numerator canonically and let the rest be noise.
  const ours = card.number.trim().toLowerCase();
  const theirs = norm(`${bp.name} ${bp.version ?? ""}`);
  const head = ours.split("/")[0]?.replace(/^0+/, "") ?? ours;
  if (!head) return true;
  return new RegExp(`(^|[^0-9])0*${head}([^0-9]|$)`).test(theirs);
}
