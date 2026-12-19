// LendingPool demo front-end — ethers v6, MetaMask, testnet only.
// Testnet demo with a mock oracle — not production, not audited.
const POOL_ABI = [
  "function depositCollateral(uint256 amount)",
  "function borrow(uint256 amount)",
  "function repay(uint256 amount) returns (uint256 paid)",
  "function withdrawCollateral(uint256 amount)",
  "function collateralOf(address) view returns (uint256)",
  "function getDebt(address) view returns (uint256)",
  "function healthFactor(address) view returns (uint256)",
  "function maxAdditionalBorrow(address) view returns (uint256)"
];
const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)"
];

let provider, signer, account;
const $ = (id) => document.getElementById(id);
const status = (m) => { $("status").textContent = m; };

async function connect() {
  if (!window.ethereum) { status("MetaMask not detected. Install MetaMask to use this demo."); return; }
  provider = new ethers.BrowserProvider(window.ethereum);
  await provider.send("eth_requestAccounts", []);
  signer = await provider.getSigner();
  account = await signer.getAddress();
  $("account").textContent = "Connected: " + account;
  status("Wallet connected. Paste the contract addresses and refresh.");
  refresh();
}

function contracts() {
  const poolAddr = $("poolAddr").value.trim();
  const collateralAddr = $("collateralAddr").value.trim();
  const borrowAddr = $("borrowAddr").value.trim();
  if (!ethers.isAddress(poolAddr) || !ethers.isAddress(collateralAddr) || !ethers.isAddress(borrowAddr)) {
    status("Enter valid LendingPool, collateral token and borrow token addresses first.");
    return null;
  }
  return {
    pool: new ethers.Contract(poolAddr, POOL_ABI, signer),
    collateral: new ethers.Contract(collateralAddr, ERC20_ABI, signer),
    borrowToken: new ethers.Contract(borrowAddr, ERC20_ABI, signer),
    poolAddr
  };
}

async function refresh() {
  const c = contracts(); if (!c || !signer) return;
  try {
    const cDec = await c.collateral.decimals();
    const bDec = await c.borrowToken.decimals();
    const cSym = await c.collateral.symbol().catch(() => "CTK");
    const bSym = await c.borrowToken.symbol().catch(() => "BTK");
    const fc = (v) => ethers.formatUnits(v, cDec) + " " + cSym;
    const fb = (v) => ethers.formatUnits(v, bDec) + " " + bSym;

    $("collateralDeposited").textContent = fc(await c.pool.collateralOf(account));
    const debt = await c.pool.getDebt(account);
    $("debt").textContent = fb(debt);
    $("maxBorrow").textContent = fb(await c.pool.maxAdditionalBorrow(account));
    $("walletCollateral").textContent = fc(await c.collateral.balanceOf(account));
    $("walletBorrow").textContent = fb(await c.borrowToken.balanceOf(account));

    const hfEl = $("healthFactor");
    if (debt === 0n) {
      hfEl.textContent = "∞ (no debt)";
      hfEl.style.color = "#4ade80";
    } else {
      const hf = await c.pool.healthFactor(account);
      const hfNum = parseFloat(ethers.formatUnits(hf, 18));
      hfEl.textContent = hfNum.toFixed(2) + (hfNum < 1 ? " — LIQUIDATABLE" : "");
      hfEl.style.color = hfNum >= 1.5 ? "#4ade80" : hfNum >= 1 ? "#fbbf24" : "#f87171";
    }
    status("Dashboard refreshed. Debt includes interest accrued up to now (~5% APR).");
  } catch (e) { status("Refresh failed: " + (e.shortMessage || e.message)); }
}

async function ensureAllowance(token, spender, amount, label) {
  const allowance = await token.allowance(account, spender);
  if (allowance < amount) {
    status("Approving " + label + " spend… confirm in MetaMask.");
    await (await token.approve(spender, amount)).wait();
  }
}

function parseAmount(inputId, dec) {
  const raw = $(inputId).value || "0";
  try { return ethers.parseUnits(raw, dec); } catch (e) { return 0n; }
}

async function deposit() {
  const c = contracts(); if (!c) return;
  const dec = await c.collateral.decimals();
  const amount = parseAmount("collateralAmount", dec);
  if (amount <= 0n) { status("Enter a collateral amount to deposit."); return; }
  try {
    await ensureAllowance(c.collateral, c.poolAddr, amount, "collateral token");
    status("Depositing collateral… confirm in MetaMask.");
    await (await c.pool.depositCollateral(amount)).wait();
    status("Collateral deposited. You can now borrow up to 75% of its value.");
    refresh();
  } catch (e) { status("Deposit failed: " + (e.shortMessage || e.message)); }
}

async function withdraw() {
  const c = contracts(); if (!c) return;
  const dec = await c.collateral.decimals();
  const amount = parseAmount("collateralAmount", dec);
  if (amount <= 0n) { status("Enter a collateral amount to withdraw."); return; }
  try {
    status("Withdrawing collateral… confirm in MetaMask. (Blocked if it would drop your health factor below 1.)");
    await (await c.pool.withdrawCollateral(amount)).wait();
    status("Collateral withdrawn back to your wallet.");
    refresh();
  } catch (e) { status("Withdraw failed: " + (e.shortMessage || e.message)); }
}

async function borrow() {
  const c = contracts(); if (!c) return;
  const dec = await c.borrowToken.decimals();
  const amount = parseAmount("borrowAmount", dec);
  if (amount <= 0n) { status("Enter an amount to borrow."); return; }
  try {
    status("Borrowing… confirm in MetaMask.");
    await (await c.pool.borrow(amount)).wait();
    status("Borrowed. Interest accrues from now (~5% APR) — watch the debt and health factor on refresh.");
    refresh();
  } catch (e) { status("Borrow failed: " + (e.shortMessage || e.message)); }
}

async function repay() {
  const c = contracts(); if (!c) return;
  const dec = await c.borrowToken.decimals();
  const amount = parseAmount("borrowAmount", dec);
  if (amount <= 0n) { status("Enter an amount to repay."); return; }
  try {
    await ensureAllowance(c.borrowToken, c.poolAddr, amount, "borrow token");
    status("Repaying… confirm in MetaMask. (Overpaying repays exactly the full debt — the contract only pulls what's owed.)");
    await (await c.pool.repay(amount)).wait();
    status("Repayment done.");
    refresh();
  } catch (e) { status("Repay failed: " + (e.shortMessage || e.message)); }
}

$("connect").onclick = connect;
$("refresh").onclick = refresh;
$("deposit").onclick = deposit;
$("withdraw").onclick = withdraw;
$("borrow").onclick = borrow;
$("repay").onclick = repay;
