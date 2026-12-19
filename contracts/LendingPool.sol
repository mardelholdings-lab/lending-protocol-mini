// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Minimal ERC-20 surface the pool needs.
interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @notice Price feed surface: USD price scaled by 1e18.
interface IPriceOracle {
    function getPrice(address token) external view returns (uint256);
}

/// @title LendingPool (mini)
/// @notice Aave-style single-market lending pool, built for education:
///         - One collateral asset and one borrow asset.
///         - Deposit collateral, borrow up to 75% LTV.
///         - Debt accrues simple per-second interest through a global
///           borrow index (Aave/Compound pattern).
///         - Health factor = (collateral value x 80% liquidation threshold)
///           / debt value. Below 1.0 the position can be liquidated.
///         - Liquidation: close factor 50%, liquidator seizes the repaid
///           value in collateral plus a 10% bonus.
/// @dev EDUCATIONAL CODE. Single market, mock-oracle pricing, no supplier
///      yield, no reserve factor, no flash loans, no governance. NOT audited
///      and NOT production-ready — see README before even thinking about
///      real funds.
contract LendingPool {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant BPS = 10_000;

    /// @notice Max share of collateral value that can be borrowed (75%).
    uint256 public constant MAX_LTV_BPS = 7_500;
    /// @notice Collateral haircut used in the health factor (80%).
    uint256 public constant LIQUIDATION_THRESHOLD_BPS = 8_000;
    /// @notice Extra collateral a liquidator seizes (10%).
    uint256 public constant LIQUIDATION_BONUS_BPS = 1_000;
    /// @notice Max share of a debt one liquidation can repay (50%).
    uint256 public constant CLOSE_FACTOR_BPS = 5_000;
    /// @notice Borrow interest, ~5% APR, as a per-second rate scaled by 1e18
    ///         (0.05e18 / 31_536_000 seconds ≈ 1585489599).
    uint256 public constant BORROW_RATE_PER_SECOND = 1_585_489_599;

    IERC20 public immutable collateralToken;
    IERC20 public immutable borrowToken;
    IPriceOracle public immutable oracle;

    /// @notice Collateral deposited per user (collateral-token units).
    mapping(address => uint256) public collateralOf;
    /// @notice Debt stored divided by the borrow index (Aave "scaled" debt),
    ///         so interest accrues to everyone with one global number.
    mapping(address => uint256) internal _scaledDebtOf;

    uint256 public borrowIndex = WAD;
    uint256 public lastAccrualTimestamp;
    uint256 public totalScaledDebt;

    bool internal _locked;
    modifier nonReentrant() {
        require(!_locked, "Reentrant call");
        _locked = true;
        _;
        _locked = false;
    }

    event LiquiditySupplied(address indexed supplier, uint256 amount);
    event CollateralDeposited(address indexed user, uint256 amount);
    event CollateralWithdrawn(address indexed user, uint256 amount);
    event Borrowed(address indexed user, uint256 amount);
    event Repaid(address indexed user, address indexed payer, uint256 amount);
    event Liquidated(
        address indexed user,
        address indexed liquidator,
        uint256 repayAmount,
        uint256 collateralSeized
    );
    event InterestAccrued(uint256 newIndex, uint256 timestamp);

    constructor(address collateralToken_, address borrowToken_, address oracle_) {
        require(collateralToken_ != address(0), "Zero collateral token");
        require(borrowToken_ != address(0), "Zero borrow token");
        require(oracle_ != address(0), "Zero oracle");
        require(collateralToken_ != borrowToken_, "Same token");
        collateralToken = IERC20(collateralToken_);
        borrowToken = IERC20(borrowToken_);
        oracle = IPriceOracle(oracle_);
        lastAccrualTimestamp = block.timestamp;
    }

    // ------------------------------------------------------------------
    // Liquidity
    // ------------------------------------------------------------------

    /// @notice Seed the pool with borrow-asset liquidity. In this mini
    ///         protocol suppliers earn no yield — the pool is a teaching
    ///         model of the borrow side only.
    function supplyLiquidity(uint256 amount) external nonReentrant {
        require(amount > 0, "Amount is 0");
        require(borrowToken.transferFrom(msg.sender, address(this), amount), "Transfer failed");
        emit LiquiditySupplied(msg.sender, amount);
    }

    // ------------------------------------------------------------------
    // Core user actions
    // ------------------------------------------------------------------

    /// @notice Deposit collateral tokens. Deposit first, then borrow.
    function depositCollateral(uint256 amount) external nonReentrant {
        require(amount > 0, "Amount is 0");
        require(collateralToken.transferFrom(msg.sender, address(this), amount), "Transfer failed");
        collateralOf[msg.sender] += amount;
        emit CollateralDeposited(msg.sender, amount);
    }

    /// @notice Borrow the borrow asset against deposited collateral.
    ///         Total debt value after the borrow must stay within 75% LTV.
    function borrow(uint256 amount) external nonReentrant {
        require(amount > 0, "Amount is 0");
        accrueInterest();
        require(borrowToken.balanceOf(address(this)) >= amount, "Insufficient liquidity");

        uint256 newDebt = _debtOf(msg.sender, borrowIndex) + amount;
        uint256 collateralValue = _value(collateralOf[msg.sender], address(collateralToken));
        require(
            _value(newDebt, address(borrowToken)) * BPS <= collateralValue * MAX_LTV_BPS,
            "Exceeds max LTV"
        );

        // Round the scaled debt up so rounding never favors the borrower.
        uint256 scaled = (amount * WAD + borrowIndex - 1) / borrowIndex;
        _scaledDebtOf[msg.sender] += scaled;
        totalScaledDebt += scaled;

        require(borrowToken.transfer(msg.sender, amount), "Transfer failed");
        emit Borrowed(msg.sender, amount);
    }

    /// @notice Repay some or all of your debt. Paying more than the current
    ///         debt repays exactly the debt and clears the position.
    /// @return paid The amount actually applied to the debt.
    function repay(uint256 amount) external nonReentrant returns (uint256 paid) {
        require(amount > 0, "Amount is 0");
        accrueInterest();
        paid = _repay(msg.sender, msg.sender, amount);
    }

    /// @notice Withdraw collateral. Blocked if the remaining collateral
    ///         would push the health factor below 1.
    function withdrawCollateral(uint256 amount) external nonReentrant {
        require(amount > 0, "Amount is 0");
        accrueInterest();
        uint256 deposited = collateralOf[msg.sender];
        require(deposited >= amount, "Insufficient collateral");

        uint256 remaining = deposited - amount;
        uint256 debt = _debtOf(msg.sender, borrowIndex);
        if (debt > 0) {
            uint256 remainingValue = _value(remaining, address(collateralToken));
            require(
                remainingValue * LIQUIDATION_THRESHOLD_BPS >= _value(debt, address(borrowToken)) * BPS,
                "Withdrawal breaks health factor"
            );
        }

        collateralOf[msg.sender] = remaining;
        require(collateralToken.transfer(msg.sender, amount), "Transfer failed");
        emit CollateralWithdrawn(msg.sender, amount);
    }

    // ------------------------------------------------------------------
    // Liquidation
    // ------------------------------------------------------------------

    /// @notice Liquidate an unhealthy position (health factor < 1). You repay
    ///         up to 50% of the debt (close factor) and seize that value in
    ///         collateral plus a 10% bonus.
    function liquidate(address user, uint256 repayAmount) external nonReentrant {
        require(user != address(0), "Zero user");
        require(repayAmount > 0, "Amount is 0");
        accrueInterest();

        uint256 debt = _debtOf(user, borrowIndex);
        require(debt > 0, "No debt");
        require(healthFactor(user) < WAD, "Position is healthy");

        uint256 maxRepay = (debt * CLOSE_FACTOR_BPS) / BPS;
        require(repayAmount <= maxRepay, "Exceeds close factor");

        _repay(user, msg.sender, repayAmount);

        // Seize repaid value + bonus, denominated in the collateral token.
        uint256 repayValue = _value(repayAmount, address(borrowToken));
        uint256 seizeValue = (repayValue * (BPS + LIQUIDATION_BONUS_BPS)) / BPS;
        uint256 collateralPrice = oracle.getPrice(address(collateralToken));
        uint256 seizeAmount = (seizeValue * WAD) / collateralPrice;
        if (seizeAmount > collateralOf[user]) seizeAmount = collateralOf[user];

        collateralOf[user] -= seizeAmount;
        require(collateralToken.transfer(msg.sender, seizeAmount), "Transfer failed");
        emit Liquidated(user, msg.sender, repayAmount, seizeAmount);
    }

    // ------------------------------------------------------------------
    // Interest
    // ------------------------------------------------------------------

    /// @notice Fold elapsed time into the global borrow index. Interest is
    ///         linear within each accrual window and compounds across
    ///         windows because every interaction accrues first.
    function accrueInterest() public {
        uint256 elapsed = block.timestamp - lastAccrualTimestamp;
        if (elapsed == 0) return;
        uint256 factor = WAD + BORROW_RATE_PER_SECOND * elapsed;
        borrowIndex = (borrowIndex * factor) / WAD;
        lastAccrualTimestamp = block.timestamp;
        emit InterestAccrued(borrowIndex, block.timestamp);
    }

    /// @notice What the borrow index would be if interest accrued right now.
    function currentIndex() public view returns (uint256) {
        uint256 elapsed = block.timestamp - lastAccrualTimestamp;
        if (elapsed == 0) return borrowIndex;
        uint256 factor = WAD + BORROW_RATE_PER_SECOND * elapsed;
        return (borrowIndex * factor) / WAD;
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    /// @notice Current debt (principal + accrued interest) of a user.
    function getDebt(address user) public view returns (uint256) {
        return _debtOf(user, currentIndex());
    }

    /// @notice Health factor scaled by 1e18. >= 1e18 is healthy, < 1e18 is
    ///         liquidatable. Returns max uint256 when the user has no debt.
    function healthFactor(address user) public view returns (uint256) {
        uint256 debt = getDebt(user);
        if (debt == 0) return type(uint256).max;
        uint256 collateralValue = _value(collateralOf[user], address(collateralToken));
        uint256 adjusted = (collateralValue * LIQUIDATION_THRESHOLD_BPS) / BPS;
        return (adjusted * WAD) / _value(debt, address(borrowToken));
    }

    /// @notice Max borrow-asset amount the user could still borrow at 75% LTV.
    function maxAdditionalBorrow(address user) external view returns (uint256) {
        uint256 collateralValue = _value(collateralOf[user], address(collateralToken));
        uint256 maxDebtValue = (collateralValue * MAX_LTV_BPS) / BPS;
        uint256 debtValue = _value(getDebt(user), address(borrowToken));
        if (maxDebtValue <= debtValue) return 0;
        uint256 borrowPrice = oracle.getPrice(address(borrowToken));
        return ((maxDebtValue - debtValue) * WAD) / borrowPrice;
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _debtOf(address user, uint256 index) internal view returns (uint256) {
        return (_scaledDebtOf[user] * index) / WAD;
    }

    /// @notice USD value (1e18-scaled) of a token amount at the oracle price.
    function _value(uint256 amount, address token) internal view returns (uint256) {
        return (amount * oracle.getPrice(token)) / WAD;
    }

    /// @notice Apply a repayment of `amount` borrow tokens from `payer`
    ///         against `user`'s debt. Caller must have accrued interest.
    function _repay(address user, address payer, uint256 amount) internal returns (uint256 paid) {
        uint256 debt = _debtOf(user, borrowIndex);
        require(debt > 0, "No debt");
        paid = amount > debt ? debt : amount;
        require(borrowToken.transferFrom(payer, address(this), paid), "Transfer failed");
        if (paid == debt) {
            totalScaledDebt -= _scaledDebtOf[user];
            _scaledDebtOf[user] = 0;
        } else {
            uint256 scaled = (paid * WAD) / borrowIndex;
            _scaledDebtOf[user] -= scaled;
            totalScaledDebt -= scaled;
        }
    }
}
