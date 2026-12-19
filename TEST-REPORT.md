# Lending Protocol Mini — Test Report

**Run:** Dec 19, 2026 · solc 0.8.20 · local Ganache chain · ethers v6
**Result: 26 passed, 0 failed** (`npm install && npm test`, ~6 seconds; verified stable across 3 consecutive runs)

## What was exercised

- **Setup (2 checks):** oracle prices set (collateral token $2.00, borrow token $1.00); pool seeded with 100,000 borrow-token liquidity.
- **LTV boundary (6 checks):** deposit of 1,000 collateral tokens ($2,000) recorded; borrowing $1,501 reverts (over 75% LTV); borrowing exactly $1,500 succeeds; debt reads ~1,500; one more token of borrowing at max LTV reverts; `maxAdditionalBorrow` reads ~0 at the boundary.
- **Interest + repay (5 checks):** debt starts at ~1,000; after `evm_increaseTime` of one year the debt is **1,049.9999…** (≈5% APR, index-based accrual); repaying 500 cuts the debt to ~550; overpaying clears the debt to exactly 0.
- **Withdrawal health-factor gate (3 checks):** with $2,000 collateral and 1,400 debt, withdrawing 200 collateral reverts (health factor would fall below 1); withdrawing 100 succeeds leaving 900; health factor stays ≥ 1.
- **Free withdrawal (1 check):** a user with no debt withdraws all collateral.
- **Liquidation (7 checks):** position healthy at $2.00 (HF ≥ 1); oracle drop to $1.80 pushes HF to **0.96**; liquidating more than the 50% close factor reverts; a 50% repayment (750) seizes **458.333… collateral** — exactly the repaid value + 10% bonus converted at $1.80; borrower collateral reduced by the seized amount; borrower debt halved; health factor restored to ≥ 1.
- **Guards (2 checks):** liquidating a healthy position reverts; borrowing with zero collateral reverts.

## A bug the suite caught during development (in the tests, not the contract)

The first runs failed intermittently on ordinary successful calls
(`transaction execution reverted`, status 0) at moving points in the
suite. Root cause: `accrueInterest()` costs more gas when time has
elapsed since the last accrual (two extra SSTOREs). Ethers estimates gas
against the latest block; when the transaction mined in the next second,
accrual did the expensive path and the transaction ran out of gas.
Fix: every state-changing call in the suite passes an explicit
`gasLimit`, and `expectRevert` waits for the mined receipt (with an
explicit limit, ethers skips its pre-flight call, so a revert only
surfaces in the receipt). After the fix: 26/26 across repeated runs.

## Honest scope

These are functional tests on a local chain with a mock oracle and test
tokens. They are not an independent audit, and they do not cover
reentrancy attack contracts, oracle manipulation, fuzzing/invariants, or
mainnet conditions. The protocol is an educational model — see the
README's Limitations section before drawing any production conclusions.
