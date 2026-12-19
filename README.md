# Lending Protocol Mini

An Aave-style **single-market lending pool** in one self-contained Solidity
file — built to learn and demonstrate how overcollateralized lending
actually works: collateral deposits, LTV-capped borrows, interest accrual
through a global borrow index, health factors, and liquidations with a
close factor and liquidation bonus.

> ⚠️ **Educational code. NOT audited. NOT production-ready.** It uses a
> mock, owner-settable price oracle and test tokens. Do not deploy this
> with real funds. Real lending protocols need manipulation-resistant
> oracles, audits, risk parameters per asset, and a lot more machinery
> (see *Limitations* below).

## How it works

| Concept | Implementation |
|---|---|
| Market | One collateral token + one borrow token (both `MockERC20`) |
| Prices | `MockOracle` — USD prices scaled by 1e18, settable by the owner |
| Max borrow | **75% LTV** — debt value can never exceed 75% of collateral value at borrow time |
| Interest | **~5% APR**, per-second rate folded into a global **borrow index** (the Aave/Compound pattern): each user's debt is stored "scaled" by the index, so one number accrues interest for everyone |
| Health factor | `(collateral value × 80% liquidation threshold) ÷ debt value`. ≥ 1 is healthy, < 1 is liquidatable. No debt → ∞ |
| Withdrawals | Blocked if the remaining collateral would push the health factor below 1 |
| Liquidation | Anyone can repay up to **50%** of an unhealthy position's debt (**close factor**) and seize that value in collateral **plus a 10% bonus** |

### Flow

1. A supplier seeds the pool with borrow-token liquidity (`supplyLiquidity`).
2. A borrower deposits collateral (`depositCollateral`).
3. The borrower borrows up to 75% of the collateral's value (`borrow`).
   Interest starts accruing immediately.
4. The borrower repays (`repay` — overpaying clears the debt exactly) and
   withdraws collateral (`withdrawCollateral`) as long as the position
   stays healthy.
5. If the collateral price falls and the health factor drops below 1, a
   liquidator repays part of the debt and takes collateral at a discount
   (`liquidate`) — which is what keeps the pool solvent.

## Demo front-end (`frontend/`)

A working lending dApp UI for LendingPool: MetaMask connect, a live
position dashboard — collateral deposited, current debt **with accrued
interest** (`getDebt`), max additional borrow at 75% LTV, and a
**color-coded health factor** (green ≥ 1.5, amber 1–1.5, red < 1, with a
LIQUIDATABLE flag) — plus deposit collateral (with automatic approve),
borrow, repay (with automatic approve), and withdraw collateral. Static
HTML + ethers v6 — open `frontend/index.html`, deploy the contracts on a
testnet, seed the pool with borrow-token liquidity (`supplyLiquidity`),
paste the three addresses, connect, and borrow.

> Testnet demo only, with the **mock oracle** — prices are set by the
> oracle owner, not a real market feed. Not production, not audited.

## Files

- `contracts/LendingPool.sol` — the protocol (interfaces included, no imports)
- `contracts/MockERC20.sol` — minimal test token with owner mint
- `contracts/MockOracle.sol` — settable price feed (test scaffolding only)
- `test/run-tests.js` — executable test suite (solc 0.8.20 + Ganache + ethers v6)
- `frontend/` — demo lending dApp UI (MetaMask + ethers v6, testnet/mock-oracle demo)

## Run the tests

```bash
npm install
npm test
```

**26 checks, all passing** — see [TEST-REPORT.md](TEST-REPORT.md). Covered:
borrowing exactly at the 75% LTV boundary (and reverting 1 unit past it),
interest accrual over a simulated year (`evm_increaseTime`), partial and
full repayment, health-factor-gated withdrawals, an oracle price drop
making a position liquidatable, close-factor enforcement, exact
bonus seizure math (750 repaid → 458.333… collateral seized at the dropped
price), health-factor restoration after liquidation, and the
healthy-position / zero-collateral guards.

One implementation note for readers of the test file: every state-changing
call passes an explicit `gasLimit`. `accrueInterest()` costs more gas when
time has elapsed (extra SSTOREs), and ethers estimates gas against the
latest block — a transaction that mines in the next second can outgrow
its estimate and die out-of-gas. The explicit limit removes that race.

## Limitations (what a real protocol has that this doesn't)

- **Mock oracle.** The owner can set any price at any time. Production
  pools use decentralized feeds (e.g. Chainlink) with staleness checks —
  oracle manipulation is the #1 way lending pools get drained.
- **Single market, single collateral.** No per-asset risk parameters, no
  isolation mode, no e-mode, no supply caps or borrow caps.
- **Suppliers earn nothing.** No interest is shared with liquidity
  suppliers, no reserve factor, no yield-bearing aTokens.
- **Fixed interest rate.** Real protocols use utilization curves (rate
  rises as the pool empties) — here it's a flat ~5% APR.
- **No flash loans, no governance, no pause, no upgrade path.**
- **Functional tests only.** No fuzzing, no invariant tests, no formal
  verification, no independent audit.

## License

MIT
