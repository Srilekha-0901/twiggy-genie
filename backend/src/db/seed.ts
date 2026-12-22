import { getDb, seedCatalogIfEmpty } from "./index";

const db = getDb();
const res = seedCatalogIfEmpty(db, true);
const rCount = (db.prepare("SELECT COUNT(*) as c FROM restaurants").get() as { c: number }).c;
const dCount = (db.prepare("SELECT COUNT(*) as c FROM dishes").get() as { c: number }).c;
console.log(
  `Seed complete. Upserted ${res.restaurantsSeeded} restaurants, ${res.dishesSeeded} dishes. Totals: ${rCount} restaurants, ${dCount} dishes.`
);
