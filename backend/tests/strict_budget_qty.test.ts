import assert from "node:assert/strict";
import { runGenieTurn } from "../src/agent/genieAgent";
import { createEvalUser } from "../src/services/authService";
import { addToCart, calculatePayableBreakdown, getCart } from "../src/services/cartService";
import { findConflictingAllergens, isDietCompatible } from "../src/services/guardrails";
import { listOrders, stopAllOrderSimulations } from "../src/services/orderService";

async function runTests() {
  let passed = 0;

  async function test(name: string, fn: () => Promise<void>) {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  }

  console.log("\nRunning Strict Payable Budget & Quantity regression tests\n");

  try {
    await test("1. Explicit ₹300 budget enforces FINAL payable total (subtotal + GST + delivery <= 300)", async () => {
      const { user } = await createEvalUser({
        diet: "veg",
        allergens: ["peanut"],
        city: "Bengaluru",
        budget: 500,
      });

      const out = await runGenieTurn(
        user,
        "Order one spicy veg dish with final payable amount below ₹300 including 5% GST and delivery, arriving in 30 minutes, no peanuts"
      );

      const cart = await getCart(user);
      assert.equal(cart.item_count, 1, `Expected qty=1, got ${cart.item_count}`);
      assert.equal(cart.items.length, 1);

      const item = cart.items[0]!;
      const expected = calculatePayableBreakdown(item.unit_price * item.quantity);
      assert.equal(cart.subtotal, expected.subtotal);
      assert.equal(cart.tax, expected.tax);
      assert.equal(cart.delivery_fee, expected.delivery_fee);
      assert.equal(cart.total, expected.total);

      assert.ok(cart.total < 300, `Expected final payable < ₹300, got ₹${cart.total}`);
      assert.ok(item.eta_minutes <= 30, `Expected ETA <= 30m, got ${item.eta_minutes}m`);
      assert.ok(isDietCompatible(user.diet, item.veg_type, item.jain_friendly));
      assert.equal(findConflictingAllergens(["peanut"], item.allergens).length, 0);
      assert.equal((await listOrders(user)).length, 0, "Must NOT place order without confirmation");
      assert.ok(out.preview?.confirmation_id.startsWith("conf_"));

      // Must NOT display default ₹500 budget warning when user explicitly asked for ₹300!
      assert.equal(
        /default budget of ₹500/i.test(out.reply),
        false,
        `Reply must respect explicit ₹300 budget, not ₹500 default: ${out.reply}`
      );
      assert.match(out.reply, /₹300/);
    });

    await test("2. Starter prompt 'Order something spicy under 300 in 30 minutes, no peanuts' stays <= ₹300 total", async () => {
      const { user } = await createEvalUser({
        diet: "veg",
        allergens: ["peanut"],
        city: "Bengaluru",
        budget: 500,
      });

      const out = await runGenieTurn(
        user,
        "Order something spicy under 300 in 30 minutes, no peanuts"
      );
      const cart = await getCart(user);
      assert.equal(cart.item_count, 1);
      assert.ok(cart.total <= 300, `Expected total <= ₹300 (incl. GST & delivery), got ₹${cart.total}`);
      assert.ok(cart.items[0]!.eta_minutes <= 30);
      assert.equal(findConflictingAllergens(["peanut"], cart.items[0]!.allergens).length, 0);
      assert.equal((await listOrders(user)).length, 0);
      assert.equal(/default budget of ₹500/i.test(out.reply), false);
    });

    await test("3. Previous cart quantities (e.g. 2x D2114) are NOT carried into a new standalone request (fixes ₹856.80 / 3-dish bug)", async () => {
      const { user } = await createEvalUser({
        diet: "veg",
        allergens: ["peanut"],
        city: "Bengaluru",
        budget: 500,
      });

      // Seed previous cart with 2x Mysore Masala Dosa (D2114, ₹272 each)
      await addToCart(user, "D2114", 2);
      assert.equal((await getCart(user)).item_count, 2);

      // Now send a new standalone request for 1 dish under ₹300
      const out = await runGenieTurn(
        user,
        "Order one spicy veg dish below ₹300 including GST and delivery in 30 minutes, no peanuts"
      );
      const cart = await getCart(user);
      assert.equal(cart.item_count, 1, `Expected 1 item (not 3), got ${cart.item_count}`);
      assert.ok(cart.total < 300, `Expected final total < ₹300 (not ₹856.80), got ₹${cart.total}`);
      assert.equal((await listOrders(user)).length, 0);
      assert.ok(out.preview?.confirmation_id);
      assert.match(out.reply, /replaced previous cart/i);
    });

    await test("4. Repeated identical requests never stack quantity to 3x or exceed budget", async () => {
      const { user } = await createEvalUser({
        diet: "veg",
        allergens: ["peanut"],
        city: "Bengaluru",
        budget: 500,
      });

      for (let i = 0; i < 3; i++) {
        await runGenieTurn(user, "Order something spicy under 300 in 30 minutes, no peanuts");
      }
      const cart = await getCart(user);
      assert.equal(cart.item_count, 1, `Expected qty=1 after 3 standalone requests, got ${cart.item_count}`);
      assert.ok(cart.total <= 300, `Expected total <= ₹300, got ₹${cart.total}`);
      assert.equal((await listOrders(user)).length, 0);
    });

    await test("5. Impossible payable budget (e.g. below ₹50 incl. GST & delivery) explains clearly & adds 0 items", async () => {
      const { user } = await createEvalUser({
        diet: "veg",
        allergens: ["peanut"],
        city: "Bengaluru",
        budget: 500,
      });

      const out = await runGenieTurn(
        user,
        "Order one spicy veg dish with final payable amount below ₹50 including GST and delivery, no peanuts"
      );
      assert.equal((await getCart(user)).items.length, 0, "Must NOT add any over-budget dish");
      assert.equal((await listOrders(user)).length, 0);
      assert.match(out.reply, /₹50|safe dish|relaxing|couldn't find/i);
      assert.equal(/default budget of ₹500/i.test(out.reply), false);
    });

    await test("6. Unreachable dish+budget combination explains lowest payable amount & offers no over-budget alternatives", async () => {
      const { user } = await createEvalUser({
        diet: "veg",
        allergens: ["peanut"],
        city: "Bengaluru",
        budget: 500,
      });

      const out = await runGenieTurn(
        user,
        "Order masala dosa below ₹100 including GST and delivery"
      );
      assert.equal((await getCart(user)).items.length, 0, "Must NOT add over-budget masala dosa");
      assert.equal((await listOrders(user)).length, 0);
      assert.match(out.reply, /couldn't find|safe dish|₹100/i);
      assert.equal(/default budget of ₹500/i.test(out.reply), false);
    });

    await test("7. '5% GST' and 'budget is ₹300' are never misread as quantity 5", async () => {
      const { user } = await createEvalUser({
        diet: "veg",
        allergens: ["peanut"],
        city: "Bengaluru",
        budget: 500,
      });

      const out = await runGenieTurn(
        user,
        "My budget is ₹300 including 5% GST and delivery, order spicy veg in 30 mins, no peanuts"
      );
      const cart = await getCart(user);
      assert.equal(cart.item_count, 1, `Default qty must be 1 (not 5 from '5% GST'), got ${cart.item_count}`);
      assert.ok(cart.total <= 300, `Total ₹${cart.total} > ₹300`);
      assert.equal(/default budget of ₹500/i.test(out.reply), false);
    });

    await test("8. Explicit incremental add respects combined payable budget & refuses to exceed it", async () => {
      const { user } = await createEvalUser({
        diet: "veg",
        allergens: ["peanut"],
        city: "Bengaluru",
        budget: 500,
      });

      // Add a ₹272 item first
      await addToCart(user, "D2114", 1);
      const before = await getCart(user);
      assert.equal(before.item_count, 1);

      // Try to "also add" another spicy veg dish under ₹300 combined payable total
      const out = await runGenieTurn(
        user,
        "Also add a spicy veg dish under ₹300 including GST and delivery"
      );
      const after = await getCart(user);
      // Either refused because combined total > 300, so cart unchanged at 1 item!
      assert.equal(after.item_count, 1, `Must not exceed ₹300 combined budget, got ${after.item_count} items (₹${after.total})`);
      assert.match(out.reply, /final payable amount|₹300/i);
    });

    await test("9. Totals recalculate accurately after cart quantity updates", async () => {
      const { user } = await createEvalUser({
        diet: "veg",
        allergens: ["peanut"],
        city: "Bengaluru",
        budget: 500,
      });

      await runGenieTurn(user, "Order something spicy under 300 in 30 minutes, no peanuts");
      const c1 = await getCart(user);
      assert.equal(c1.item_count, 1);
      const b1 = calculatePayableBreakdown(c1.items[0]!.unit_price * 1);
      assert.equal(c1.total, b1.total);

      await runGenieTurn(user, "make it two");
      const c2 = await getCart(user);
      assert.equal(c2.item_count, 2);
      const b2 = calculatePayableBreakdown(c2.items[0]!.unit_price * 2);
      assert.equal(c2.total, b2.total);
    });

    console.log(`\nAll ${passed} strict budget & quantity regression tests PASSED!\n`);
  } finally {
    stopAllOrderSimulations();
  }
}

runTests().catch((err) => {
  console.error("Strict budget & quantity test failed:", err);
  process.exit(1);
});
