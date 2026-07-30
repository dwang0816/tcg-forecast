import { getDb } from "@/db";
import { sql } from "drizzle-orm";
import { GameSlug, Language } from "./games";
import { flatRunBefore, volatilityBefore, type PricePoint } from "./cardStats";
import { moveScore, scoreCeiling, HISTORY_DAYS, type MoveScore } from "./conviction";
import { identityOf } from "./printings";

export type Direction = "gainers" | "losers";
export type Kind = "single" | "sealed";

/** What stage 1 of getMovers selects, before the move is scored. */
interface ShortlistRow {
  game: string;
  productId: number;
  name: string;
  groupName: string;
  imageUrl: string | null;
  altImageUrls: string[] | null;
  /** Photo from a live eBay listing — only for cards with no real art. */
  ebayPhotoUrl: string | null;
  /** Catalogue art from CardTrader — likewise, and always shown credited. */
  cardtraderImageUrl: string | null;
  cardtraderUrl: string | null;
  url: string | null;
  rarity: string | null;
  number: string | null;
  /** Set code (OP05, EB01) — mainly so sealed products can show one. */
  setCode: string | null;
  subTypeName: string;
  curPrice: number;
  prevPrice: number;
  prevDate: string;
  latestDate: string;
  absChange: number;
  pctChange: number;
  /** Current listing spread — drives the confidence signal (see lib/confidence.ts). */
  lowPrice: number | null;
  highPrice: number | null;
}

export interface MoverRow extends ShortlistRow {
  /**
   * Why this card is where it is: the paced move, the conviction behind it, and the
   * named dampers that got it there. `move.score` is what the list is ordered by.
   */
  move: MoveScore;
}

export interface ValuableRow {
  game: string;
  productId: number;
  name: string;
  groupName: string;
  imageUrl: string | null;
  altImageUrls: string[] | null;
  /** Photo from a live eBay listing — only for cards with no real art. */
  ebayPhotoUrl: string | null;
  /** Catalogue art from CardTrader — likewise, and always shown credited. */
  cardtraderImageUrl: string | null;
  cardtraderUrl: string | null;
  url: string | null;
  rarity: string | null;
  number: string | null;
  /** Set code (OP05, EB01) — mainly so sealed products can show one. */
  setCode: string | null;
  subTypeName: string;
  /** TCGplayer market price (sales-based). Null when TCGplayer has none. */
  marketPrice: number | null;
  /** TCGplayer average listing price (mid, then low/high), ignoring junk sentinels. */
  listingPrice: number | null;
  /** Current listing spread — drives the confidence signal (see lib/confidence.ts). */
  lowPrice: number | null;
  highPrice: number | null;
  // eBay fields intentionally omitted until a sold-data source is wired.
}

// node-postgres returns a QueryResult, which carries the rows on `.rows`. This
// is why db/index.ts uses node-postgres and not postgres.js — that driver returns
// a bare array, so every caller here would quietly get [] instead of throwing.
function rowsOf<T>(res: unknown): T[] {
  const r = res as { rows?: T[] };
  return (Array.isArray(res) ? (res as T[]) : r.rows) ?? [];
}

/**
 * How many rows stage 1 hands to stage 2 before the real ranking happens.
 *
 * Not a guess, and not a truncation: it's a provable superset. Pacing only ever
 * shrinks |move| and every damper is <= 1, so a card's final |score| can never
 * exceed scoreCeiling(|rawPct|) — which makes raw % a valid upper bound and a sort
 * by raw % a valid shortlist. Anything cut here had a smaller raw move than all 400
 * kept, so it could not have out-scored them however tight its spread.
 *
 * 400 measured against live Pokémon singles, the widest game: the 20th score lands
 * around 28 while the 400th card's ceiling is far below it, so the true top 20 is
 * comfortably inside. assertShortlistCovers() below re-checks that every call
 * rather than trusting the measurement to hold as the data grows.
 */
const SHORTLIST_SIZE = 400;

/**
 * Top price movers over roughly `windowDays`.
 * - `game` omitted  -> across all games (used by the cross-game Products view).
 * - `kind`          -> "single" (individual cards) or "sealed" (boxes/packs).
 * If we lack `windowDays` of history it compares against the oldest snapshot we
 * have and reports the real `prevDate`, so the UI can label the true period.
 * `minPrice` filters out cheap items whose percentage swings are just noise.
 */
/**
 * How far before the target date getMovers will accept a "previous" price.
 *
 * Load-bearing in two ways. Without a lower bound, the prev CTE's date <= target
 * selects the entire history back to 2024 — 8.5M rows for DISTINCT ON to sort,
 * which took 12 seconds. That was invisible when we held 45 days of snapshots.
 *
 * It's also a correctness fix. Unbounded, a card whose nearest earlier snapshot
 * was a year old got compared against that price and the result labelled a
 * "7-day change". Snapshots are daily, so a gap that big means we have no honest
 * basis for comparison and the card belongs out of the list — not in it with a
 * fabricated percentage.
 *
 * 3 days, measured rather than guessed. On a 7-day window it covers a missed cron
 * run with room to spare, and buys everything a wider bound does: at 3 days 876
 * One Piece singles are eligible, at 14 days 878 — and both extra cards are ones
 * whose "7-day" change was really measured over 8+ days. The tolerance past a few
 * days adds no coverage, only overstated windows.
 */
const PREV_LOOKBACK_DAYS = 3;

/**
 * Guards the superset argument behind SHORTLIST_SIZE at runtime.
 *
 * The shortlist is only sound while the worst card kept can't out-score the 20th
 * card returned. That held when measured, but the data grows daily and a quiet
 * violation would silently drop real movers off the list — the failure mode would
 * be an absence, which nobody notices. Cheap to check, so check it.
 */
function assertShortlistCovers(
  /** Raw % of the weakest card stage 1 kept — the ceiling any cut card is under. */
  worstKeptPct: number,
  ranked: MoveScore[],
  limit: number,
  full: boolean,
  windowDays: number,
) {
  // Nothing was cut unless stage 1 actually hit the limit, so nothing to prove.
  if (!full || ranked.length < limit) return;
  const cutoff = Math.abs(ranked[limit - 1].score);
  const ceiling = scoreCeiling(worstKeptPct, windowDays);
  if (ceiling > cutoff) {
    console.warn(
      `[getMovers] shortlist may be too narrow: a cut card could score up to ` +
        `${ceiling.toFixed(1)} vs a #${limit} of ${cutoff.toFixed(1)}. Raise SHORTLIST_SIZE.`,
    );
  }
}

export async function getMovers({
  game,
  language,
  kind,
  windowDays,
  direction,
  limit = 20,
  minPrice = 2,
}: {
  game?: GameSlug;
  language?: Language;
  kind: Kind;
  windowDays: number;
  direction: Direction;
  limit?: number;
  minPrice?: number;
}): Promise<MoverRow[]> {
  const db = getDb();
  const order = sql.raw(direction === "gainers" ? "DESC" : "ASC");
  const gameFilter = game ? sql`AND c.game = ${game}` : sql``;
  const langFilter = language ? sql`AND c.language = ${language}` : sql``;
  const isSingle = kind === "single";

  // Stage 1: shortlist by raw move. This is the old query, minus the ranking — the
  // formula that used to live in that ORDER BY now lives only in lib/conviction.ts.
  const res = await db.execute(sql`
    WITH bounds AS (
      SELECT max(date) AS latest, min(date) AS earliest FROM price_snapshots
    ),
    tgt AS (
      SELECT latest, earliest,
        GREATEST(earliest, latest - make_interval(days => ${windowDays}))::date AS target
      FROM bounds
    ),
    cur AS (
      SELECT ps.product_id, ps.sub_type_name, ps.market_price,
             ps.low_price, ps.high_price
      FROM price_snapshots ps, tgt
      WHERE ps.date = tgt.latest AND ps.market_price IS NOT NULL
    ),
    -- The newest snapshot at or before the target date, per card+printing.
    -- (See PREV_LOOKBACK_DAYS above for why the lower bound matters.)
    prev AS (
      SELECT DISTINCT ON (ps.product_id, ps.sub_type_name)
        ps.product_id, ps.sub_type_name, ps.market_price, ps.date
      FROM price_snapshots ps, tgt
      WHERE ps.date <= tgt.target
        AND ps.date >= (tgt.target - make_interval(days => ${PREV_LOOKBACK_DAYS}))::date
        AND ps.market_price IS NOT NULL
      ORDER BY ps.product_id, ps.sub_type_name, ps.date DESC
    )
    SELECT
      c.game            AS "game",
      c.product_id      AS "productId",
      c.name            AS "name",
      c.group_name      AS "groupName",
      c.image_url       AS "imageUrl",
      c.alt_image_urls  AS "altImageUrls",
      c.ebay_photo_url  AS "ebayPhotoUrl",
      c.cardtrader_image_url AS "cardtraderImageUrl",
      c.cardtrader_url  AS "cardtraderUrl",
      c.url             AS "url",
      c.rarity          AS "rarity",
      c.number          AS "number",
      c.set_code        AS "setCode",
      cur.sub_type_name AS "subTypeName",
      cur.market_price  AS "curPrice",
      cur.low_price     AS "lowPrice",
      cur.high_price    AS "highPrice",
      prev.market_price AS "prevPrice",
      prev.date         AS "prevDate",
      (SELECT latest FROM bounds) AS "latestDate",
      (cur.market_price - prev.market_price) AS "absChange",
      ((cur.market_price - prev.market_price) / prev.market_price) AS "pctChange"
    FROM cur
    JOIN prev ON prev.product_id = cur.product_id AND prev.sub_type_name = cur.sub_type_name
    JOIN cards c ON c.product_id = cur.product_id
    WHERE prev.market_price >= ${minPrice}
      AND cur.market_price <> prev.market_price
      AND prev.date < (SELECT latest FROM bounds)
      AND c.is_single = ${isSingle}
      ${gameFilter} ${langFilter}
    ORDER BY
      ((cur.market_price - prev.market_price) / prev.market_price) ${order}
    LIMIT ${SHORTLIST_SIZE}
  `);

  const shortlist = rowsOf<ShortlistRow>(res);
  if (shortlist.length === 0) return [];

  // Stage 2: history for the shortlist only — the two inputs SQL can't cheaply give
  // us. Bounded by HISTORY_DAYS, which is why this is a fast query and not a scan of
  // the 8.6M-row table: ~400 products x ~120 days.
  const ids = [...new Set(shortlist.map((r) => r.productId))];
  const hist = rowsOf<{
    productId: number;
    subTypeName: string;
    date: string;
    marketPrice: number | null;
  }>(
    await db.execute(sql`
      SELECT ps.product_id AS "productId", ps.sub_type_name AS "subTypeName",
             ps.date AS "date", ps.market_price AS "marketPrice"
      FROM price_snapshots ps, (SELECT max(date) AS latest FROM price_snapshots) b
      -- sql.param, not a bare \${ids}: drizzle expands an array in a template into a
      -- tuple ($1, $2, ...), which ANY() rejects outright ("requires array on right
      -- side"). param() binds it as one value so pg encodes a real int[].
      WHERE ps.product_id = ANY(${sql.param(ids)}::int[])
        AND ps.date >= (b.latest - make_interval(days => ${HISTORY_DAYS}))::date
      ORDER BY ps.product_id, ps.sub_type_name, ps.date
    `),
  );

  const seriesKey = (productId: number, subTypeName: string) => `${productId}|${subTypeName}`;
  const byCard = new Map<string, PricePoint[]>();
  for (const h of hist) {
    const key = seriesKey(h.productId, h.subTypeName);
    let pts = byCard.get(key);
    if (!pts) byCard.set(key, (pts = []));
    // Only `market` and `date` matter here; the rest of PricePoint is for the card
    // page's chart, and filling it would mean carrying four more columns per row.
    pts.push({ date: h.date, market: h.marketPrice, low: null, mid: null, high: null, directLow: null });
  }

  // Stage 3: the actual ranking, in one place, in TypeScript.
  const scored = shortlist.map((row) => {
    const points = byCard.get(seriesKey(row.productId, row.subTypeName)) ?? [];
    return {
      ...row,
      move: moveScore({
        windowDays,
        rawPct: row.pctChange,
        low: row.lowPrice,
        high: row.highPrice,
        flatDaysBefore: flatRunBefore(points, row.prevDate, row.prevPrice),
        volatility: volatilityBefore(points, row.prevDate),
      }),
    };
  });

  // Gainers want the most positive score, losers the most negative — one signed key
  // read from either end, exactly as the old ORDER BY did.
  scored.sort((a, b) =>
    direction === "gainers" ? b.move.score - a.move.score : a.move.score - b.move.score,
  );

  assertShortlistCovers(
    shortlist[shortlist.length - 1].pctChange,
    scored.map((s) => s.move),
    limit,
    shortlist.length === SHORTLIST_SIZE,
    windowDays,
  );

  return scored.slice(0, limit);
}

/** Highest current market price. Works from the very first ingest. */
/**
 * Most valuable cards.
 * - basis "confirmed":   only cards with a real TCGplayer market price (an actual
 *                        sales-based value), ranked by it. This is the honest list.
 * - basis "unconfirmed": cards with NO market price — nobody has bought one — so
 *                        all we have is a seller's asking price. Ranked by ask and
 *                        shown separately so fantasy numbers can't top the list.
 * (When eBay sold data lands, its median becomes the primary "confirmed" signal.)
 */
export async function getMostValuable({
  game,
  language,
  kind = "single",
  limit = 100,
  basis = "confirmed",
}: {
  game?: GameSlug;
  language?: Language;
  kind?: Kind;
  limit?: number;
  basis?: "confirmed" | "unconfirmed";
}): Promise<ValuableRow[]> {
  const db = getDb();
  const gameFilter = game ? sql`AND c.game = ${game}` : sql``;
  const langFilter = language ? sql`AND c.language = ${language}` : sql``;
  const isSingle = kind === "single";
  const basisFilter =
    basis === "confirmed"
      ? sql`WHERE "marketPrice" IS NOT NULL`
      : sql`WHERE "marketPrice" IS NULL AND "listingPrice" IS NOT NULL`;
  const orderCol =
    basis === "confirmed" ? sql.raw(`"marketPrice"`) : sql.raw(`"listingPrice"`);

  // Return market and listing price separately so the UI can show both. Listing
  // = mid, then low, then high — TCGplayer's actual listed price, including the
  // $99,999-style placeholders sellers park ultra-rare grails at. Rank by
  // whichever price we have (market preferred, else listing).
  const res = await db.execute(sql`
    WITH latest AS (SELECT max(date) AS d FROM price_snapshots),
    rows AS (
      SELECT
        c.game           AS "game",
        c.product_id     AS "productId",
        c.name           AS "name",
        c.group_name     AS "groupName",
        c.image_url      AS "imageUrl",
        c.alt_image_urls AS "altImageUrls",
        c.ebay_photo_url AS "ebayPhotoUrl",
        c.cardtrader_image_url AS "cardtraderImageUrl",
        c.cardtrader_url AS "cardtraderUrl",
        c.url            AS "url",
        c.rarity         AS "rarity",
        c.number         AS "number",
        c.set_code       AS "setCode",
        ps.sub_type_name AS "subTypeName",
        ps.market_price  AS "marketPrice",
        ps.low_price     AS "lowPrice",
        ps.high_price    AS "highPrice",
        COALESCE(ps.mid_price, ps.low_price, ps.high_price) AS "listingPrice"
      FROM price_snapshots ps
      JOIN latest ON ps.date = latest.d
      JOIN cards c ON c.product_id = ps.product_id
      WHERE c.is_single = ${isSingle} ${gameFilter} ${langFilter}
    )
    -- Columns are named once, in the CTE, and passed straight through. An earlier
    -- version listed them again out here, which meant adding a column to one list
    -- and not the other produced a query that only failed when someone opened the
    -- tab. c.* can't be used instead: cards and price_snapshots share
    -- market_price/low_price/high_price, so it would make those references
    -- ambiguous and would shadow the snapshot prices with cards' stamped ones.
    SELECT * FROM rows
    ${basisFilter}
    ORDER BY ${orderCol} DESC
    LIMIT ${limit}
  `);

  return rowsOf<ValuableRow>(res);
}

export interface GameStats {
  latestDate: string | null;
  earliestDate: string | null;
  daysOfHistory: number;
  cardCount: number;
}

/**
 * Card count and last-updated date for one game — reads `cards` only.
 *
 * The home page shows exactly these two numbers, one per game, and was calling
 * getGameStats() for them: three concurrent DISTINCT-date scans over 8.6M
 * snapshots (~770MB of reads each) to print "Updated Jul 16, 2026". They then
 * contended for Railway's disk and the page took 8-9s in production.
 *
 * ingest stamps cards.price_date with the snapshot date, so max(price_date) is
 * the same answer for ~5x less work and no snapshot access at all. Verified
 * equal to max(price_snapshots.date) for every game.
 *
 * Use getGameStats() where daysOfHistory/earliestDate are genuinely needed —
 * those can't come from `cards` and are worth their cost once per page.
 */
export async function getGameSummary(
  game: GameSlug,
): Promise<{ cardCount: number; latestDate: string | null }> {
  const db = getDb();
  const res = await db.execute(sql`
    SELECT count(*)::int AS "cardCount", max(price_date)::text AS "latestDate"
    FROM cards WHERE game = ${game}
  `);
  const row = rowsOf<{ cardCount: number; latestDate: string | null }>(res)[0];
  return { cardCount: Number(row?.cardCount ?? 0), latestDate: row?.latestDate ?? null };
}

/** Coverage summary used to drive empty states and "data through" labels. */
export async function getGameStats(
  game?: GameSlug,
  language?: Language,
): Promise<GameStats> {
  const db = getDb();
  const conds = [];
  if (game) conds.push(sql`c.game = ${game}`);
  if (language) conds.push(sql`c.language = ${language}`);
  let gameFilter = sql``;
  if (conds.length === 1) gameFilter = sql`WHERE ${conds[0]}`;
  if (conds.length === 2) gameFilter = sql`WHERE ${conds[0]} AND ${conds[1]}`;

  // Shaped carefully, because this is cheap at 600k snapshots and ruinous at 8.6M.
  //
  // The obvious version — one LEFT JOIN with count(DISTINCT ps.date) and
  // count(DISTINCT c.product_id) — made Postgres materialise all ~8M joined rows
  // and SORT them (140MB spilled to disk, 8.7s) just to find ~730 distinct dates.
  // count(DISTINCT) always forces a sort. A DISTINCT subquery doesn't: the planner
  // uses a HashAggregate, 8M rows collapse to 730 groups, and it drops to ~1.5s.
  //
  // Counting cards is also split out entirely — it only needs the cards index, and
  // dragging it through the join was what forced the second DISTINCT.
  const res = await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM cards c ${gameFilter}) AS "cards",
      d.latest   AS "latestDate",
      d.earliest AS "earliestDate",
      d.days     AS "days"
    FROM (
      SELECT max(t.date) AS latest, min(t.date) AS earliest, count(*)::int AS days
      FROM (
        SELECT DISTINCT ps.date
        FROM price_snapshots ps
        JOIN cards c ON c.product_id = ps.product_id
        ${gameFilter}
      ) t
    ) d
  `);
  const row = rowsOf<{
    latestDate: string | null;
    earliestDate: string | null;
    days: number;
    cards: number;
  }>(res)[0];

  return {
    latestDate: row?.latestDate ?? null,
    earliestDate: row?.earliestDate ?? null,
    daysOfHistory: Number(row?.days ?? 0),
    cardCount: Number(row?.cards ?? 0),
  };
}

export interface CardDetail {
  productId: number;
  game: string;
  language: string;
  name: string;
  groupName: string;
  rarity: string | null;
  number: string | null;
  setCode: string | null;
  imageUrl: string | null;
  altImageUrls: string[] | null;
  /**
   * A seller's photo from a live eBay listing, for cards TCGplayer has no art
   * for. Shown only when there's no real art, and always captioned + linked —
   * the photograph is the seller's, and it looks like one.
   */
  ebayPhotoUrl: string | null;
  ebayListingUrl: string | null;
  ebayListingPrice: number | null;
  /**
   * Catalogue art from CardTrader, for cards TCGplayer never photographed. Shown
   * with their permission, hotlinked from their CDN, and never without the link
   * back — which is why the two arrive together or not at all.
   */
  cardtraderImageUrl: string | null;
  cardtraderUrl: string | null;
  url: string | null;
  isSingle: boolean;
  extended: { name: string; displayName: string; value: string }[] | null;
}

export interface HistoryPoint {
  date: string;
  subTypeName: string;
  marketPrice: number | null;
  lowPrice: number | null;
  midPrice: number | null;
  highPrice: number | null;
  directLowPrice: number | null;
}

/** One card's metadata. Null when we don't have that product. */
export async function getCard(productId: number): Promise<CardDetail | null> {
  const db = getDb();
  const res = await db.execute(sql`
    SELECT
      product_id     AS "productId",
      game           AS "game",
      language       AS "language",
      name           AS "name",
      group_name     AS "groupName",
      rarity         AS "rarity",
      number         AS "number",
      set_code       AS "setCode",
      image_url      AS "imageUrl",
      alt_image_urls AS "altImageUrls",
      ebay_photo_url     AS "ebayPhotoUrl",
      ebay_listing_url   AS "ebayListingUrl",
      ebay_listing_price AS "ebayListingPrice",
      cardtrader_image_url AS "cardtraderImageUrl",
      cardtrader_url     AS "cardtraderUrl",
      url            AS "url",
      is_single      AS "isSingle",
      extended       AS "extended"
    FROM cards WHERE product_id = ${productId} LIMIT 1
  `);
  return rowsOf<CardDetail>(res)[0] ?? null;
}

/** Full daily price series for a card, oldest first, one row per subtype per day. */
export async function getCardHistory(productId: number): Promise<HistoryPoint[]> {
  const db = getDb();
  const res = await db.execute(sql`
    SELECT
      date::text        AS "date",
      sub_type_name     AS "subTypeName",
      market_price      AS "marketPrice",
      low_price         AS "lowPrice",
      mid_price         AS "midPrice",
      high_price        AS "highPrice",
      direct_low_price  AS "directLowPrice"
    FROM price_snapshots
    WHERE product_id = ${productId}
    ORDER BY date ASC, sub_type_name ASC
  `);
  return rowsOf<HistoryPoint>(res);
}

export interface SiblingPrinting {
  productId: number;
  name: string;
  rarity: string | null;
  number: string | null;
  marketPrice: number | null;
  imageUrl: string | null;
  altImageUrls: string[] | null;
  ebayPhotoUrl: string | null;
  cardtraderImageUrl: string | null;
  cardtraderUrl: string | null;
}

/**
 * The other printings of the same card — alternate art, parallel, wanted
 * poster, and the plain print. Matched exactly as ingest matches them when
 * lending art (lib/ingest.ts): same set (group), same number, same leading
 * identity. Returns the whole family INCLUDING the card asked about, priciest
 * first, so the caller can lay out the set and mark the current one.
 *
 * A card with no number can't be grouped reliably, and one with no siblings
 * returns just itself; callers should render nothing below a family of one.
 */
export async function getSiblingPrintings(card: {
  productId: number;
  name: string;
  number: string | null;
}): Promise<SiblingPrinting[]> {
  if (!card.number) return [];
  const db = getDb();
  // Match on the base card's own game/group/number via a CTE keyed on its
  // product_id — number is only unique within a set, so both must come from the
  // same product, never from a passed-in value that could match another set.
  const res = await db.execute(sql`
    WITH base AS (
      SELECT game, group_id, number FROM cards WHERE product_id = ${card.productId}
    )
    SELECT
      c.product_id     AS "productId",
      c.name           AS "name",
      c.rarity         AS "rarity",
      c.number         AS "number",
      c.market_price   AS "marketPrice",
      c.image_url      AS "imageUrl",
      c.alt_image_urls AS "altImageUrls",
      c.ebay_photo_url AS "ebayPhotoUrl",
      c.cardtrader_image_url AS "cardtraderImageUrl",
      c.cardtrader_url AS "cardtraderUrl"
    FROM cards c, base b
    WHERE c.game = b.game
      AND c.group_id = b.group_id
      AND c.number = b.number
      AND c.is_single = true
    ORDER BY c.market_price DESC NULLS LAST, c.product_id ASC
  `);
  // Numbers aren't reliably unique even within a set, so the identity has to
  // agree too — the same filter ingest applies. Done here rather than in SQL
  // because identityOf is the one definition of that rule.
  const wanted = identityOf(card.name);
  const rows = rowsOf<SiblingPrinting>(res).filter(
    (r) => identityOf(r.name) === wanted,
  );
  // A family of one is just this card — nothing to show.
  return rows.length > 1 ? rows : [];
}

export interface SearchResult extends ValuableRow {
  tracked: boolean;
}

/**
 * Search the whole catalog — all ~71k cards, not just the tracked ones.
 *
 * Every word you type must appear SOMEWHERE on the card: its name, set, rarity,
 * number, game or language. That's what makes "cleffa obsidian" find the Cleffa
 * from Obsidian Flames — the name holds one word and the set holds the other, so
 * matching a single field (or the raw phrase) finds nothing. Matching is against
 * a generated `search_text` blob with a trigram GIN index, so it stays fast.
 *
 * Ranking is by VALUE, matching the Most Valuable lists: confirmed TCGplayer
 * market price first, then ask-only cards by their listing price. This app is
 * about value, and the token matching above already narrows things — someone
 * hunting one specific card types its name and gets it either way. Ranking by
 * market price (not by any price) also stops the $99,999-style asks from
 * crowning results, exactly as in the rankings.
 *
 * If nothing matches, we retry fuzzily (trigram similarity on the name) so typos
 * like "charzard" still land somewhere useful.
 */
export async function searchCards({
  q,
  game,
  language,
  kind,
  limit = 60,
  offset = 0,
}: {
  q: string;
  game?: GameSlug;
  language?: Language;
  kind?: Kind;
  limit?: number;
  offset?: number;
}): Promise<{ rows: SearchResult[]; total: number; fuzzy: boolean }> {
  const db = getDb();
  const term = q.trim();
  if (!term) return { rows: [], total: 0, fuzzy: false };

  const tokens = term.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const gameFilter = game ? sql`AND c.game = ${game}` : sql``;
  const langFilter = language ? sql`AND c.language = ${language}` : sql``;
  const kindFilter = kind ? sql`AND c.is_single = ${kind === "single"}` : sql``;

  // Every token must appear somewhere on the card.
  let tokenWhere = sql`TRUE`;
  for (const t of tokens) {
    tokenWhere = sql`${tokenWhere} AND c.search_text LIKE ${"%" + t + "%"}`;
  }

  const SELECT = sql`
    c.game            AS "game",
    c.product_id      AS "productId",
    c.name            AS "name",
    c.group_name      AS "groupName",
    c.image_url       AS "imageUrl",
    c.alt_image_urls  AS "altImageUrls",
    c.ebay_photo_url  AS "ebayPhotoUrl",
    c.cardtrader_image_url AS "cardtraderImageUrl",
    c.cardtrader_url  AS "cardtraderUrl",
    c.url             AS "url",
    c.rarity          AS "rarity",
    c.number          AS "number",
    c.set_code        AS "setCode",
    'Normal'          AS "subTypeName",
    c.market_price    AS "marketPrice",
    c.listing_price   AS "listingPrice",
    c.low_price       AS "lowPrice",
    c.high_price      AS "highPrice",
    c.tracked         AS "tracked"`;

  const where = sql`WHERE ${tokenWhere} ${gameFilter} ${langFilter} ${kindFilter}`;

  const countRes = await db.execute(sql`SELECT count(*)::int AS n FROM cards c ${where}`);
  const total = rowsOf<{ n: number }>(countRes)[0]?.n ?? 0;

  if (total > 0) {
    const res = await db.execute(sql`
      SELECT ${SELECT}
      FROM cards c
      ${where}
      ORDER BY
        c.market_price DESC NULLS LAST,
        c.listing_price DESC NULLS LAST,
        c.name ASC
      LIMIT ${limit} OFFSET ${offset}
    `);
    return { rows: rowsOf<SearchResult>(res), total, fuzzy: false };
  }

  // Nothing matched — fall back to fuzzy name matching so typos still land.
  const fuzzyRes = await db.execute(sql`
    SELECT ${SELECT}
    FROM cards c
    WHERE similarity(c.name, ${term}) > 0.25 ${gameFilter} ${langFilter} ${kindFilter}
    ORDER BY similarity(c.name, ${term}) DESC,
             COALESCE(c.market_price, c.listing_price) DESC NULLS LAST
    LIMIT ${limit}
  `);
  const rows = rowsOf<SearchResult>(fuzzyRes);
  return { rows, total: rows.length, fuzzy: rows.length > 0 };
}

export interface GapRow {
  productId: number;
  game: string;
  language: string;
  name: string;
  groupName: string;
  rarity: string | null;
  number: string | null;
  tracked: boolean;
  value: number | null;
  confirmed: boolean;
  isSingle: boolean;
}

export interface GapCounts {
  tracked: number;
  untracked: number;
  noNumber: number;
  searched: number;
  value: number;
}

/**
 * Cards we have no picture for: no TCGplayer art, nothing to borrow from a
 * sibling printing in the same set, and no eBay listing photo.
 *
 * Kept as an honest public page rather than a private checklist. This is a site
 * people quote prices from, and "we don't have a picture of this one" is worth
 * saying out loud — the alternative is a reader assuming the blank is a bug, or
 * worse, us papering over it with a picture of some other card.
 */
const NO_PICTURE = sql`
  image_url IS NULL
  AND (alt_image_urls IS NULL OR array_length(alt_image_urls, 1) = 0)
  AND cardtrader_image_url IS NULL
  AND ebay_photo_url IS NULL`;

export async function getCardsWithoutPictures({
  game,
  tracked = true,
  q,
  limit = 500,
}: {
  game?: GameSlug;
  tracked?: boolean;
  q?: string;
  limit?: number;
}): Promise<{ rows: GapRow[]; total: number }> {
  const db = getDb();
  const gameFilter = game ? sql`AND game = ${game}` : sql``;
  const trackedFilter = tracked ? sql`AND tracked` : sql``;

  // Same token-AND against the generated search_text blob as the main search, so
  // the words can come from different fields ("japanese booster", "sv2a 205")
  // and muscle memory from /search carries over. No fuzzy fallback here: this is
  // a filter over a list you're already looking at, and silently swapping in
  // similar-but-different cards would undercut the one promise this page makes.
  let termFilter = sql``;
  for (const t of (q ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8)) {
    termFilter = sql`${termFilter} AND search_text LIKE ${"%" + t + "%"}`;
  }

  const where = sql`WHERE ${NO_PICTURE} ${gameFilter} ${trackedFilter} ${termFilter}`;

  // total is counted under the same filters rather than derived from the headline
  // stats — the footer has to say how many the *search* matched, not how many
  // gaps exist.
  const [res, countRes] = await Promise.all([
    db.execute(sql`
      SELECT
        product_id  AS "productId",
        game        AS "game",
        language    AS "language",
        name        AS "name",
        group_name  AS "groupName",
        rarity      AS "rarity",
        number      AS "number",
        tracked     AS "tracked",
        COALESCE(market_price, listing_price) AS "value",
        (market_price IS NOT NULL)            AS "confirmed",
        is_single   AS "isSingle"
      FROM cards
      ${where}
      ORDER BY tracked DESC, COALESCE(market_price, listing_price) DESC NULLS LAST, name ASC
      LIMIT ${limit}
    `),
    db.execute(sql`SELECT count(*)::int AS n FROM cards ${where}`),
  ]);

  return {
    rows: rowsOf<GapRow>(res),
    total: rowsOf<{ n: number }>(countRes)[0]?.n ?? 0,
  };
}

/** Headline counts for the coverage page. */
export async function getGapCounts(game?: GameSlug): Promise<GapCounts> {
  const db = getDb();
  const gameFilter = game ? sql`AND game = ${game}` : sql``;
  const res = await db.execute(sql`
    SELECT
      count(*) FILTER (WHERE tracked)::int      AS "tracked",
      count(*) FILTER (WHERE NOT tracked)::int  AS "untracked",
      -- No card number means no eBay match is ever attempted: there's nothing to
      -- anchor on. Every sealed product is in here by nature.
      count(*) FILTER (WHERE tracked AND number IS NULL)::int     AS "noNumber",
      count(*) FILTER (WHERE tracked AND number IS NOT NULL)::int AS "searched",
      COALESCE(sum(COALESCE(market_price, listing_price)) FILTER (WHERE tracked), 0)::float AS "value"
    FROM cards
    WHERE ${NO_PICTURE} ${gameFilter}
  `);
  const r = rowsOf<GapCounts>(res)[0];
  return r ?? { tracked: 0, untracked: 0, noNumber: 0, searched: 0, value: 0 };
}
