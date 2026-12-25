import { getDb, seedCatalogIfEmpty } from "./index";

async function main() {
  const db = await getDb();
  const res = await seedCatalogIfEmpty(db, true);
  const rRow = await db.queryOne<{ c: number }>(
    "SELECT COUNT(*) as c FROM restaurants"
  );
  const dRow = await db.queryOne<{ c: number }>("SELECT COUNT(*) as c FROM dishes");
  console.log(
    `Seed complete. Upserted ${res.restaurantsSeeded} restaurants, ${res.dishesSeeded} dishes. Totals: ${Number(rRow?.c ?? 0)} restaurants, ${Number(dRow?.c ?? 0)} dishes.`
  );
  db.close();
}

void main();
