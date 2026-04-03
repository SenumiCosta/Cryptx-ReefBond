// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./SSTOracle.sol";

/**
 * @title ReefBond
 * @notice Parametric coral-bleaching insurance protocol for Sri Lankan
 *         dive operators.
 *
 * Overview
 * --------
 * Dive operators pay an annual premium (in ETH) to enrol a reef location
 * as a coverage policy.  The protocol monitors Sea Surface Temperature
 * (SST) data fed on-chain by a satellite oracle (SSTOracle.sol).  When
 * the Degree Heating Weeks (DHW) value for a covered location crosses
 * the configured alert threshold the contract automatically triggers a
 * proportional payout to the operator — no claim filing required.
 *
 * DHW thresholds (NOAA Coral Reef Watch standard)
 * ------------------------------------------------
 *   DHW ≥ 4   → Alert Level 1: bleaching likely
 *   DHW ≥ 8   → Alert Level 2: significant bleaching / mortality expected
 *
 * By default the payout threshold is DHW = 8 (Alert Level 2, stored as
 * 800 in the oracle's ×100 fixed-point representation).
 *
 * Payout amount
 * -------------
 * When triggered the operator receives:
 *   payout = policy.coverageAmount × min(currentDHW, maxDHW) / maxDHW
 * where maxDHW = DHW_PAYOUT_CAP (20 DHW × 100 = 2000) so that
 * extreme bleaching events yield full coverage.
 *
 * Cooldown
 * --------
 * After a payout the policy enters a cooldown window (default 30 days).
 * During this window a new payout cannot be triggered for the same
 * policy, preventing repeated claims from a single bleaching event.
 *
 * Liquidity pool
 * --------------
 * Premiums collected flow into the contract's liquidity pool.  The
 * protocol owner may also deposit additional capital.  A minimum pool
 * ratio is enforced: the pool must hold at least MIN_POOL_RATIO (10×)
 * of the total active coverage liability before new policies are accepted.
 */
contract ReefBond {
    // ------------------------------------------------------------------ //
    //  Constants                                                           //
    // ------------------------------------------------------------------ //

    /// DHW trigger threshold (×100): DHW ≥ 8.00 → payout triggered
    uint256 public constant DHW_ALERT_THRESHOLD = 800;

    /// DHW cap for proportional payout calculation (×100): DHW = 20.00
    uint256 public constant DHW_PAYOUT_CAP = 2000;

    /// Minimum pool-to-liability ratio (pool must cover 10× active coverage)
    uint256 public constant MIN_POOL_RATIO = 10;

    /// Cooldown period after a payout before the same policy can be triggered again
    uint256 public constant COOLDOWN_PERIOD = 30 days;

    /// Maximum stale age for oracle data (6 hours)
    uint256 public constant MAX_ORACLE_STALENESS = 6 hours;

    // ------------------------------------------------------------------ //
    //  Storage                                                             //
    // ------------------------------------------------------------------ //

    address public owner;
    ISSTOracle public oracle;

    /// Total ETH premiums/deposits available for payouts
    uint256 public poolBalance;

    /// Sum of coverageAmount across all currently active policies
    uint256 public totalActiveCoverage;

    struct Policy {
        address operator;       // Dive operator's wallet
        bytes32 locationId;     // Reef location identifier (keccak256 of name)
        uint256 coverageAmount; // Max payout in wei
        uint256 premium;        // Annual premium paid in wei
        uint256 startTime;      // Policy start (Unix timestamp)
        uint256 expiryTime;     // Policy expiry (Unix timestamp)
        uint256 lastPayoutTime; // Timestamp of most recent payout (0 if none)
        uint256 totalPaidOut;   // Cumulative payout in wei
        bool    active;         // False once expired or cancelled
    }

    /// policyId → Policy
    mapping(uint256 => Policy) public policies;
    uint256 public nextPolicyId;

    /// operator → list of policy IDs
    mapping(address => uint256[]) public operatorPolicies;

    // ------------------------------------------------------------------ //
    //  Events                                                              //
    // ------------------------------------------------------------------ //

    event PolicyCreated(
        uint256 indexed policyId,
        address indexed operator,
        bytes32 indexed locationId,
        uint256 coverageAmount,
        uint256 premium,
        uint256 expiryTime
    );

    event PayoutTriggered(
        uint256 indexed policyId,
        address indexed operator,
        bytes32 indexed locationId,
        uint256 dhw,
        uint256 payoutAmount
    );

    event PolicyExpired(uint256 indexed policyId, address indexed operator);

    event CapitalDeposited(address indexed depositor, uint256 amount);

    event OracleUpdated(address indexed previous, address indexed next);

    event OwnershipTransferred(address indexed previous, address indexed next);

    // ------------------------------------------------------------------ //
    //  Constructor                                                         //
    // ------------------------------------------------------------------ //

    /**
     * @param _oracle  Address of the deployed SSTOracle contract.
     */
    constructor(address _oracle) {
        require(_oracle != address(0), "ReefBond: zero oracle address");
        owner  = msg.sender;
        oracle = ISSTOracle(_oracle);
        emit OracleUpdated(address(0), _oracle);
    }

    // ------------------------------------------------------------------ //
    //  Modifiers                                                           //
    // ------------------------------------------------------------------ //

    modifier onlyOwner() {
        require(msg.sender == owner, "ReefBond: not owner");
        _;
    }

    // ------------------------------------------------------------------ //
    //  Admin                                                               //
    // ------------------------------------------------------------------ //

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "ReefBond: zero address");
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function setOracle(address newOracle) external onlyOwner {
        require(newOracle != address(0), "ReefBond: zero address");
        emit OracleUpdated(address(oracle), newOracle);
        oracle = ISSTOracle(newOracle);
    }

    /**
     * @notice Deposit capital into the liquidity pool (owner or anyone).
     */
    function depositCapital() external payable {
        require(msg.value > 0, "ReefBond: zero deposit");
        poolBalance += msg.value;
        emit CapitalDeposited(msg.sender, msg.value);
    }

    // ------------------------------------------------------------------ //
    //  Policy management                                                   //
    // ------------------------------------------------------------------ //

    /**
     * @notice Enrol as an insured dive operator for a specific reef location.
     * @param locationId     Keccak-256 of the reef name (e.g. keccak256("Bar Reef")).
     * @param coverageAmount Maximum payout amount in wei.
     * @param durationDays   Policy duration in days (1–365).
     *
     * The caller must send exactly the required premium (= coverageAmount / 10)
     * as msg.value.  Premium is added to the liquidity pool.
     *
     * Reverts if the pool cannot sustain the new coverage liability at the
     * minimum pool ratio.
     */
    function createPolicy(
        bytes32 locationId,
        uint256 coverageAmount,
        uint256 durationDays
    ) external payable returns (uint256 policyId) {
        require(coverageAmount > 0,   "ReefBond: zero coverage");
        require(durationDays >= 1 && durationDays <= 365, "ReefBond: invalid duration");

        uint256 premium = (coverageAmount * durationDays) / (10 * 365); // pro-rated 10 % annual rate
        require(msg.value == premium, "ReefBond: incorrect premium");

        // Ensure pool can absorb the new coverage before the premium arrives.
        // The existing pool must already hold sufficient capital relative to the
        // new total coverage liability (1/MIN_POOL_RATIO of that liability).
        uint256 newTotalCoverage = totalActiveCoverage + coverageAmount;
        require(
            poolBalance >= newTotalCoverage / MIN_POOL_RATIO,
            "ReefBond: insufficient pool liquidity"
        );

        poolBalance         += msg.value;
        totalActiveCoverage += coverageAmount;

        policyId = nextPolicyId++;
        uint256 expiry = block.timestamp + durationDays * 1 days;

        policies[policyId] = Policy({
            operator:       msg.sender,
            locationId:     locationId,
            coverageAmount: coverageAmount,
            premium:        premium,
            startTime:      block.timestamp,
            expiryTime:     expiry,
            lastPayoutTime: 0,
            totalPaidOut:   0,
            active:         true
        });

        operatorPolicies[msg.sender].push(policyId);

        emit PolicyCreated(
            policyId,
            msg.sender,
            locationId,
            coverageAmount,
            premium,
            expiry
        );
    }

    /**
     * @notice Expire a policy once its duration has elapsed.
     *         Anyone may call this; it simply frees the coverage liability
     *         so the pool can underwrite new policies.
     */
    function expirePolicy(uint256 policyId) external {
        Policy storage p = policies[policyId];
        require(p.active,                           "ReefBond: policy not active");
        require(block.timestamp > p.expiryTime,     "ReefBond: policy not yet expired");

        p.active = false;
        totalActiveCoverage -= p.coverageAmount;

        emit PolicyExpired(policyId, p.operator);
    }

    // ------------------------------------------------------------------ //
    //  Payout logic                                                        //
    // ------------------------------------------------------------------ //

    /**
     * @notice Check the current DHW reading for a policy's reef location
     *         and trigger a proportional payout if the alert threshold is
     *         crossed.
     *
     *         Anyone may call this function — the protocol is designed to be
     *         permissionless so that keepers, oracles, or the operator
     *         themselves can initiate the check.
     *
     * @param policyId  The ID of the policy to evaluate.
     * @return triggered  True if a payout was issued.
     */
    function checkAndPayout(uint256 policyId)
        external
        returns (bool triggered)
    {
        Policy storage p = policies[policyId];
        require(p.active,                       "ReefBond: policy not active");
        require(block.timestamp <= p.expiryTime, "ReefBond: policy expired");
        require(
            block.timestamp >= p.lastPayoutTime + COOLDOWN_PERIOD,
            "ReefBond: cooldown active"
        );

        (uint256 dhw, uint256 updatedAt) = oracle.getLatestDHW(p.locationId);

        require(
            updatedAt != 0 &&
            block.timestamp - updatedAt <= MAX_ORACLE_STALENESS,
            "ReefBond: stale oracle data"
        );

        if (dhw < DHW_ALERT_THRESHOLD) {
            return false;
        }

        // Proportional payout: scales linearly from threshold to cap
        uint256 cappedDHW  = dhw > DHW_PAYOUT_CAP ? DHW_PAYOUT_CAP : dhw;
        uint256 payoutAmount =
            (p.coverageAmount * cappedDHW) / DHW_PAYOUT_CAP;

        // Clamp to remaining coverage and available pool
        uint256 remaining = p.coverageAmount - p.totalPaidOut;
        if (payoutAmount > remaining) payoutAmount = remaining;
        if (payoutAmount > poolBalance) payoutAmount = poolBalance;
        require(payoutAmount > 0, "ReefBond: nothing to pay out");

        p.lastPayoutTime  = block.timestamp;
        p.totalPaidOut   += payoutAmount;
        poolBalance      -= payoutAmount;

        if (p.totalPaidOut >= p.coverageAmount) {
            p.active             = false;
            totalActiveCoverage -= p.coverageAmount;
        }

        (bool success, ) = p.operator.call{value: payoutAmount}("");
        require(success, "ReefBond: ETH transfer failed");

        emit PayoutTriggered(policyId, p.operator, p.locationId, dhw, payoutAmount);
        return true;
    }

    // ------------------------------------------------------------------ //
    //  View helpers                                                        //
    // ------------------------------------------------------------------ //

    /**
     * @notice Returns all policy IDs owned by `operator`.
     */
    function getPoliciesByOperator(address operator)
        external
        view
        returns (uint256[] memory)
    {
        return operatorPolicies[operator];
    }

    /**
     * @notice Convenience: is a specific policy currently within its
     *         cooldown period?
     */
    function isInCooldown(uint256 policyId) external view returns (bool) {
        Policy storage p = policies[policyId];
        return p.lastPayoutTime != 0 &&
               block.timestamp < p.lastPayoutTime + COOLDOWN_PERIOD;
    }

    /**
     * @notice Returns the current DHW and freshness for a policy's
     *         reef location (useful for front-end monitoring).
     */
    function getCurrentDHW(uint256 policyId)
        external
        view
        returns (uint256 dhw, uint256 updatedAt, bool isFresh)
    {
        Policy storage p = policies[policyId];
        (dhw, updatedAt) = oracle.getLatestDHW(p.locationId);
        isFresh = updatedAt != 0 &&
                  block.timestamp - updatedAt <= MAX_ORACLE_STALENESS;
    }
}
