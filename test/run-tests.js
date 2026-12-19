// LendingPool (mini) — executable test suite
// Compiles the contracts with solc 0.8.20, deploys them to a local Ganache
// chain, and exercises: LTV boundary, interest accrual (evm_increaseTime),
// repay, health-factor-gated withdrawals, oracle-driven liquidation with
// close factor + bonus, and the healthy-position liquidation guard.
// Run: npm install && npm test
//
// NOTE on GAS overrides: every state-changing call carries an explicit
// gasLimit. LendingPool.accrueInterest() costs noticeably more gas when
// time has elapsed since the last accrual (two extra SSTOREs), and ethers
// estimates gas against the latest block — if the tx then mines in the
// next second, the estimate comes up short and the tx dies out-of-gas.
// An explicit limit removes that timing race entirely.
const fs = require("fs");
const path = require("path");
const solc = require("solc");
const ganache = require("ganache");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const GAS = { gasLimit: 1_500_000 };
let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log("  PASS", name); }
  else { failed++; console.log("  FAIL", name); }
}
async function expectRevert(name, promise) {
  try {
    const tx = await promise;
    // With an explicit gasLimit, ethers sends without a pre-flight call, so
    // a revert only surfaces in the mined receipt — wait for it.
    if (tx && typeof tx.wait === "function") await tx.wait();
    check(name + " (reverts)", false);
  } catch { check(name + " (reverts)", true); }
}
// tolerance check for BigInt values: |a - b| <= b * pct / 100
function near(a, b, pct = 1) {
  const diff = a > b ? a - b : b - a;
  return diff * 100n <= b * BigInt(pct);
}

function compile() {
  const files = ["LendingPool.sol", "MockERC20.sol", "MockOracle.sol"];
  const sources = {};
  for (const f of files) sources[f] = { content: fs.readFileSync(path.join(ROOT, "contracts", f), "utf8") };
  const input = { language: "Solidity", sources,
    settings: { outputSelection: { "*": { "*": ["abi", "evm.bytecode"] } } } };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter(e => e.severity === "error");
  if (errors.length) throw new Error(errors.map(e => e.formattedMessage).join("\n"));
  const artifacts = {};
  for (const f in out.contracts) for (const c in out.contracts[f])
    if (out.contracts[f][c].evm.bytecode.object) artifacts[c] = out.contracts[f][c];
  return artifacts;
}

async function main() {
  const art = compile();
  console.log("Compiled:", Object.keys(art).join(", "));
  const server = ganache.server({ logging: { quiet: true } });
  await server.listen(0);
  const port = server.address().port;
  const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${port}`, undefined, { cacheTimeout: -1 });
  const [owner, alice, carol, dave, erin, frank, liquidator, grace] = await Promise.all(
    [0, 1, 2, 3, 4, 5, 6, 7].map(i => provider.getSigner(i)));
  const T = n => ethers.parseEther(String(n)); // token units

  async function deploy(name, signer, args = []) {
    const f = new ethers.ContractFactory(art[name].abi, art[name].evm.bytecode.object, signer);
    const c = await f.deploy(...args); await c.waitForDeployment(); return c;
  }

  // ---------- Setup: tokens, oracle, pool ----------
  console.log("\nSetup");
  const ctk = await deploy("MockERC20", owner, ["Collateral Token", "CTK", 0]);
  const btk = await deploy("MockERC20", owner, ["Borrow Token", "BTK", 0]);
  const oracle = await deploy("MockOracle", owner);
  const pool = await deploy("LendingPool", owner,
    [await ctk.getAddress(), await btk.getAddress(), await oracle.getAddress()]);
  const poolAddr = await pool.getAddress();

  await (await oracle.setPrice(await ctk.getAddress(), T(2), GAS)).wait();   // CTK = $2.00
  await (await oracle.setPrice(await btk.getAddress(), T(1), GAS)).wait();   // BTK = $1.00
  check("oracle prices set (CTK $2, BTK $1)",
    (await oracle.getPrice(await ctk.getAddress())) === T(2) &&
    (await oracle.getPrice(await btk.getAddress())) === T(1));

  for (const u of [alice, carol, dave, erin, frank, grace])
    await (await ctk.mint(await u.getAddress(), T(10000), GAS)).wait();
  await (await btk.mint(await owner.getAddress(), T(200000), GAS)).wait();
  await (await btk.mint(await liquidator.getAddress(), T(10000), GAS)).wait();
  // Carol gets spare BTK so she can cover the interest portion of her debt —
  // repaying in full means paying principal AND accrued interest.
  await (await btk.mint(await carol.getAddress(), T(1000), GAS)).wait();

  await (await btk.connect(owner).approve(poolAddr, T(100000), GAS)).wait();
  await (await pool.connect(owner).supplyLiquidity(T(100000), GAS)).wait();
  check("pool holds 100,000 BTK liquidity", (await btk.balanceOf(poolAddr)) === T(100000));

  async function deposit(user, amt) {
    await (await ctk.connect(user).approve(poolAddr, amt, GAS)).wait();
    await (await pool.connect(user).depositCollateral(amt, GAS)).wait();
  }

  // ---------- Alice: LTV boundary ----------
  console.log("\nBorrow at the LTV boundary (Alice: 1,000 CTK @ $2 = $2,000 collateral)");
  await deposit(alice, T(1000));
  check("collateral recorded", (await pool.collateralOf(await alice.getAddress())) === T(1000));
  await expectRevert("borrow $1,501 against $2,000 (over 75% LTV)",
    pool.connect(alice).borrow(T(1501), GAS));
  await (await pool.connect(alice).borrow(T(1500), GAS)).wait();
  check("borrow exactly at 75% LTV succeeds", (await btk.balanceOf(await alice.getAddress())) === T(1500));
  check("debt reads ~1,500 BTK", near(await pool.getDebt(await alice.getAddress()), T(1500)));
  await expectRevert("one more BTK borrowed at max LTV",
    pool.connect(alice).borrow(T(1), GAS));
  check("maxAdditionalBorrow is ~0 at the boundary",
    (await pool.maxAdditionalBorrow(await alice.getAddress())) < T(1));

  // ---------- Carol: interest accrual + repay ----------
  console.log("\nInterest accrual + repay (Carol)");
  await deposit(carol, T(1000));
  await (await pool.connect(carol).borrow(T(1000), GAS)).wait();
  const debtBefore = await pool.getDebt(await carol.getAddress());
  check("debt starts at ~1,000", near(debtBefore, T(1000)));
  await provider.send("evm_increaseTime", [31_536_000]); // +1 year
  await provider.send("evm_mine", []);
  const debtAfter = await pool.getDebt(await carol.getAddress());
  console.log("   debt after 1 year at ~5% APR:", ethers.formatEther(debtAfter), "BTK");
  check("interest accrued: debt grew past principal", debtAfter > debtBefore);
  check("debt after 1 year is ~1,050 BTK (5% APR)", near(debtAfter, T(1050)));

  await (await btk.connect(carol).approve(poolAddr, T(500), GAS)).wait();
  await (await pool.connect(carol).repay(T(500), GAS)).wait();
  const debtMid = await pool.getDebt(await carol.getAddress());
  check("repay 500 cuts debt to ~550", near(debtMid, T(550)));
  await (await btk.connect(carol).approve(poolAddr, T(10000), GAS)).wait();
  await (await pool.connect(carol).repay(T(10000), GAS)).wait(); // overpay clears
  check("overpay clears debt to exactly 0", (await pool.getDebt(await carol.getAddress())) === 0n);

  // ---------- Dave: health-factor-gated withdrawal ----------
  console.log("\nWithdrawal health-factor gate (Dave: 1,000 CTK, borrows 1,400)");
  await deposit(dave, T(1000));
  await (await pool.connect(dave).borrow(T(1400), GAS)).wait();
  await expectRevert("withdraw 200 CTK (HF would drop below 1)",
    pool.connect(dave).withdrawCollateral(T(200), GAS));
  await (await pool.connect(dave).withdrawCollateral(T(100), GAS)).wait();
  check("withdraw 100 CTK succeeds, 900 remain",
    (await pool.collateralOf(await dave.getAddress())) === T(900));
  check("health factor still >= 1 after safe withdrawal",
    (await pool.healthFactor(await dave.getAddress())) >= T(1));

  // ---------- Grace: full withdrawal with no debt ----------
  console.log("\nFree withdrawal with no debt (Grace)");
  await deposit(grace, T(100));
  await (await pool.connect(grace).withdrawCollateral(T(100), GAS)).wait();
  check("no-debt user withdraws everything",
    (await pool.collateralOf(await grace.getAddress())) === 0n &&
    (await ctk.balanceOf(await grace.getAddress())) === T(10000));

  // ---------- Erin: liquidation after an oracle price drop ----------
  console.log("\nLiquidation (Erin: 1,000 CTK, borrows 1,500, price drops $2.00 -> $1.80)");
  await deposit(erin, T(1000));
  await (await pool.connect(erin).borrow(T(1500), GAS)).wait();
  const erinAddr = await erin.getAddress();
  check("position healthy before the drop", (await pool.healthFactor(erinAddr)) >= T(1));
  await (await oracle.setPrice(await ctk.getAddress(), ethers.parseEther("1.8"), GAS)).wait();
  const hfDropped = await pool.healthFactor(erinAddr);
  console.log("   health factor after drop:", ethers.formatEther(hfDropped));
  check("price drop pushes health factor below 1", hfDropped < T(1));

  const debtErin = await pool.getDebt(erinAddr);
  await expectRevert("liquidating more than the 50% close factor",
    pool.connect(liquidator).liquidate(erinAddr, debtErin, GAS));
  const repayAmt = debtErin / 2n; // close factor 50%
  // Expected seize: repaid value x 1.10 bonus, converted at $1.80 / CTK
  const seizeValue = (repayAmt * 11000n) / 10000n;
  const expectedSeize = (seizeValue * T(1)) / ethers.parseEther("1.8");
  await (await btk.connect(liquidator).approve(poolAddr, repayAmt, GAS)).wait();
  const liqCtkBefore = await ctk.balanceOf(await liquidator.getAddress());
  await (await pool.connect(liquidator).liquidate(erinAddr, repayAmt, GAS)).wait();
  const seized = (await ctk.balanceOf(await liquidator.getAddress())) - liqCtkBefore;
  console.log("   liquidator seized:", ethers.formatEther(seized), "CTK (expected ~" + ethers.formatEther(expectedSeize) + ")");
  check("liquidator seizes repaid value + 10% bonus in collateral", near(seized, expectedSeize));
  check("borrower collateral reduced by the seized amount",
    near(await pool.collateralOf(erinAddr), T(1000) - expectedSeize));
  check("borrower debt halved by the close-factor repayment",
    near(await pool.getDebt(erinAddr), debtErin - repayAmt));
  check("health factor restored to >= 1 after liquidation",
    (await pool.healthFactor(erinAddr)) >= T(1));

  // ---------- Frank: healthy position cannot be liquidated ----------
  console.log("\nHealthy-position guard (Frank)");
  await deposit(frank, T(1000));
  await (await pool.connect(frank).borrow(T(500), GAS)).wait();
  await (await btk.connect(liquidator).approve(poolAddr, T(100), GAS)).wait();
  await expectRevert("liquidating a healthy position",
    pool.connect(liquidator).liquidate(await frank.getAddress(), T(100), GAS));

  // ---------- No collateral, no borrow ----------
  console.log("\nNo-collateral guard");
  await expectRevert("borrow with zero collateral",
    pool.connect(liquidator).borrow(T(1), GAS));

  await server.close();
  console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
