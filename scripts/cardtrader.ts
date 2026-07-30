// Fill in card art from CardTrader for the products TCGplayer never photographed.
//
//   pnpm run cardtrader probe        -> what the API actually returns; run this first
//   pnpm run cardtrader              -> backfill cards with no art, never asked before
//   pnpm run cardtrader --recheck    -> also re-ask for cards we've already tried
//   pnpm run cardtrader --game=pokemon --expansions=20
//
// Used with CardTrader's written permission (Marc, 2026-07-30): the API is public,
// we stay inside the rate limits, and every image we show is captioned and links
// back to them. Nothing here copies an image — we store the URL and hotlink it, so
// the file never leaves their CDN.
//
// Why it walks EXPANSIONS rather than looking up cards one at a time: /blueprints
// /export is the only bulk endpoint, and one request buys a whole set. A few
// hundred requests covers the entire catalogue, which is nothing against a limit
// of 200 per 10 seconds — and it means a rerun costs the same whether one card is
// missing art or a thousand.
import { config } from "dotenv";
config({ path: ".env.local", quiet: true });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Comfortably inside 200 requests / 10s, and we only make one per expansion. */
const PACE_MS = 120;

interface Candidate {
  product_id: number;
  game: string;
  group_id: number;
  group_name: string;
  name: string;
  number: string | null;
  market_price: number | null;
}

async function main() {
  const argv = process.argv.slice(2);
  const probe = argv.includes("probe");
  const recheck = argv.includes("--recheck");
  const arg = (k: string) =>
    argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1] ?? null;
  const onlyGame = arg("game");
  const expansionCap = Number(arg("expansions") ?? 0) || Infinity;

  const { getDb, getPool } = await import("../src/db");
  const { sql } = await import("drizzle-orm");
  const ct = await import("../src/lib/cardtrader");

  if (!ct.cardtraderConfigured()) {
    throw new Error(
      "CARDTRADER_TOKEN is not set.\n" +
        "Get the JWT from your CardTrader profile settings page (the same account\n" +
        "Marc replied to) and add it to .env.local as CARDTRADER_TOKEN=...",
    );
  }

  const db = getDb();
  const rowsOf = <T,>(r: unknown) => (r as { rows?: T[] }).rows ?? [];

  /* ---------------------------------------------------------------- probe */
  // Run this before the first backfill. Three things about their payloads aren't
  // in the docs and decide whether this works at all: whether tcg_player_id is
  // populated (the question Marc's reply didn't answer), whether image_url is
  // absolute, and which field — if any — gives us the page to link back to.
  // Guessing at those would mean either broken images or uncredited ones.
  if (probe) {
    const games = await ct.getGames();
    console.log("\ngames:");
    for (const g of games) console.log(`  ${String(g.id).padStart(4)}  ${g.name}`);

    const want = new Set(
      Object.entries(ct.CT_GAME_NAME)
        .filter(([slug]) => !onlyGame || slug === onlyGame)
        .map(([, n]) => n),
    );
    const ids = new Set(
      games
        .filter((g) => want.has(g.name.toLowerCase().replace(/[^a-z ]/g, "").trim()))
        .map((g) => g.id),
    );
    console.log(`\nmatched game ids: ${[...ids].join(", ") || "(none — check names)"}`);

    const expansions = (await ct.getExpansions()).filter((e) => ids.has(e.game_id));
    console.log(`expansions for those games: ${expansions.length}`);
    console.log(
      expansions
        .slice(0, 10)
        .map((e) => `  ${String(e.id).padStart(6)}  ${e.code ?? "----"}  ${e.name}`)
        .join("\n"),
    );

    const sample = expansions[0];
    if (!sample) throw new Error("No expansions came back — nothing to sample.");
    const bps = await ct.exportBlueprints(sample.id);
    console.log(`\nblueprints in "${sample.name}": ${bps.length}`);
    console.log("\nraw first blueprint (this is the ground truth for field names):");
    console.log(JSON.stringify(bps[0], null, 2));

    const withTcg = bps.filter((b) => ct.tcgPlayerId(b) !== null).length;
    const withImg = bps.filter((b) => ct.blueprintImage(b) !== null).length;
    const withUrl = bps.filter((b) => ct.blueprintPageUrl(b) !== null).length;
    console.log(
      `\nof ${bps.length}: ${withTcg} have tcg_player_id, ${withImg} have an image, ` +
        `${withUrl} give us a page to link to`,
    );
    if (withUrl === 0) {
      console.log(
        "\n!! No linkable page field. Read the raw blueprint above and teach\n" +
          "   blueprintPageUrl() the real field name — until then the backfill\n" +
          "   will refuse every image, because we promised to credit each one.",
      );
    }
    await getPool().end();
    return;
  }

  /* -------------------------------------------------------------- backfill */
  // Every card, just id -> group. This is what lets an expansion identify itself:
  // a CardTrader expansion doesn't say which TCGplayer group it is, but the
  // blueprints inside it carry tcg_player_ids, and those DO. See the vote below.
  const all = rowsOf<{ product_id: number; group_id: number }>(
    await db.execute(sql`SELECT product_id, group_id FROM cards`),
  );
  const groupOf = new Map(all.map((r) => [r.product_id, r.group_id]));
  console.log(`catalogue: ${groupOf.size.toLocaleString()} products`);

  const candidates = rowsOf<Candidate>(
    await db.execute(sql`
      SELECT product_id, game, group_id, group_name, name, number, market_price
      FROM cards
      WHERE image_url IS NULL
        AND (alt_image_urls IS NULL OR array_length(alt_image_urls, 1) = 0)
        AND cardtrader_image_url IS NULL
        ${onlyGame ? sql`AND game = ${onlyGame}` : sql``}
        ${recheck ? sql`` : sql`AND cardtrader_at IS NULL`}
      ORDER BY market_price DESC NULLS LAST
    `),
  );
  console.log(`${candidates.length.toLocaleString()} products with no art to fill\n`);
  if (candidates.length === 0) {
    await getPool().end();
    return;
  }

  const byId = new Map(candidates.map((c) => [c.product_id, c]));
  const byGroup = new Map<number, Candidate[]>();
  for (const c of candidates) {
    const list = byGroup.get(c.group_id) ?? [];
    list.push(c);
    byGroup.set(c.group_id, list);
  }

  // Which CardTrader games are ours?
  const games = await ct.getGames();
  const wanted = new Set(
    Object.entries(ct.CT_GAME_NAME)
      .filter(([slug]) => !onlyGame || slug === onlyGame)
      .map(([, n]) => n),
  );
  const gameIds = new Set(
    games
      .filter((g) => wanted.has(g.name.toLowerCase().replace(/[^a-z ]/g, "").trim()))
      .map((g) => g.id),
  );
  if (gameIds.size === 0) {
    throw new Error(
      `None of CardTrader's games matched. They call them: ${games
        .map((g) => g.name)
        .join(", ")}. Update CT_GAME_NAME in lib/cardtrader.ts.`,
    );
  }

  const expansions = (await ct.getExpansions())
    .filter((e) => gameIds.has(e.game_id))
    .slice(0, expansionCap);
  console.log(`walking ${expansions.length} expansions\n`);

  interface Hit {
    imageUrl: string;
    pageUrl: string;
    blueprintId: number;
    how: "id" | "name";
  }
  const hits = new Map<number, Hit>();
  let noLink = 0;
  let scanned = 0;

  for (const [i, exp] of expansions.entries()) {
    let bps;
    try {
      bps = await ct.exportBlueprints(exp.id);
    } catch (e) {
      // One bad expansion shouldn't cost the whole run — some are empty or
      // restricted and simply 404.
      console.log(`  !! ${exp.name}: ${(e as Error).message.slice(0, 100)}`);
      await sleep(PACE_MS);
      continue;
    }
    scanned++;

    // Which of our groups is this expansion? Let the blueprints vote: each one
    // carrying a tcg_player_id we recognise names the group it belongs to. This
    // is what makes the name-based fallback safe — it only ever compares a card
    // against the expansion that our own catalogue says is the same set, rather
    // than against every card CardTrader sells.
    const votes = new Map<number, number>();
    for (const bp of bps) {
      const pid = ct.tcgPlayerId(bp);
      const g = pid == null ? undefined : groupOf.get(pid);
      if (g != null) votes.set(g, (votes.get(g) ?? 0) + 1);
    }

    const take = (bp: (typeof bps)[number], c: Candidate, how: Hit["how"]) => {
      if (hits.has(c.product_id)) return;
      const imageUrl = ct.blueprintImage(bp);
      const pageUrl = ct.blueprintPageUrl(bp);
      if (!imageUrl) return;
      // No link, no image. We undertook that every one of these would be
      // captioned and linked back; an image we can't attribute is one we don't
      // get to use, however much we'd like the coverage.
      if (!pageUrl) {
        noLink++;
        return;
      }
      hits.set(c.product_id, { imageUrl, pageUrl, blueprintId: bp.id, how });
    };

    // Exact, by TCGplayer product id — the mapping Marc's reply left open, and
    // the only one that needs no interpretation.
    for (const bp of bps) {
      const pid = ct.tcgPlayerId(bp);
      const c = pid == null ? undefined : byId.get(pid);
      if (c) take(bp, c, "id");
    }

    // Then by name, but only within a group this expansion demonstrably IS, and
    // only when exactly one blueprint fits. Two candidates means we don't know
    // which printing it is, and this codebase has already shipped 2,543 cards
    // wearing the wrong art — so "don't know" resolves to "don't show".
    for (const [groupId, n] of votes) {
      if (n < 3) continue; // a couple of stray ids isn't an identification
      for (const c of byGroup.get(groupId) ?? []) {
        if (hits.has(c.product_id)) continue;
        const fits = bps.filter((bp) => ct.blueprintMatches(bp, c));
        if (fits.length === 1) take(fits[0], c, "name");
      }
    }

    if ((i + 1) % 25 === 0 || i === expansions.length - 1) {
      console.log(
        `  ${String(i + 1).padStart(4)}/${expansions.length} expansions — ${hits.size} matched`,
      );
    }
    await sleep(PACE_MS);
  }

  console.log(`\nscanned ${scanned} expansions, matched ${hits.size} products`);
  if (noLink > 0) {
    console.log(
      `${noLink} images skipped for having no page to link back to — run ` +
        `\`pnpm run cardtrader probe\` and teach blueprintPageUrl() the field name.`,
    );
  }

  // Stamp every candidate we considered, hit or miss. A miss is worth recording
  // so the next run spends its requests on cards we haven't tried yet.
  for (const c of candidates) {
    const hit = hits.get(c.product_id);
    await db.execute(sql`
      UPDATE cards SET
        cardtrader_image_url    = ${hit?.imageUrl ?? null},
        cardtrader_url          = ${hit?.pageUrl ?? null},
        cardtrader_blueprint_id = ${hit?.blueprintId ?? null},
        cardtrader_at           = now()
      WHERE product_id = ${c.product_id}
    `);
  }

  const byHow = [...hits.values()].reduce<Record<string, number>>(
    (a, h) => ({ ...a, [h.how]: (a[h.how] ?? 0) + 1 }),
    {},
  );
  console.log(
    `\ndone — ${hits.size}/${candidates.length} products got art ` +
      `(${byHow.id ?? 0} by tcgplayer id, ${byHow.name ?? 0} by name)`,
  );

  for (const c of candidates.slice(0, 15)) {
    const h = hits.get(c.product_id);
    console.log(
      `  ${h ? "found" : "none "}  $${String(c.market_price ?? "-").padStart(8)}  ` +
        `${(c.number ?? "-").padEnd(10)} ${c.name.slice(0, 38)}`,
    );
  }

  await getPool().end();
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
