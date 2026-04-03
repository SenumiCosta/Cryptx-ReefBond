// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title ISSTOracle
 * @notice Interface for Sea Surface Temperature (SST) data oracle.
 *         Provides satellite-derived Degree Heating Weeks (DHW) and SST
 *         readings for reef monitoring locations, following the NOAA
 *         Coral Reef Watch data format.
 *
 *         In production this interface would be implemented by a
 *         Chainlink External-Adapter oracle that ingests NOAA CRW
 *         satellite products (5km CoralTemp + DHW grid) and pushes
 *         updates on-chain every six hours.
 */
interface ISSTOracle {
    /**
     * @notice Returns the latest Degree Heating Weeks (DHW) value for a
     *         given reef location.
     * @param locationId  Keccak-256 hash of the reef's name/identifier.
     * @return dhw        Accumulated DHW value scaled by 100 (e.g. 800 = 8.00 DHW).
     * @return updatedAt  Unix timestamp of the last oracle update.
     */
    function getLatestDHW(bytes32 locationId)
        external
        view
        returns (uint256 dhw, uint256 updatedAt);

    /**
     * @notice Returns the latest Sea Surface Temperature anomaly for a
     *         given reef location.
     * @param locationId    Keccak-256 hash of the reef's name/identifier.
     * @return sstAnomaly   Temperature anomaly in °C scaled by 100
     *                      (e.g. 150 = +1.50 °C above climatological mean).
     * @return updatedAt    Unix timestamp of the last oracle update.
     */
    function getSSTAnomaly(bytes32 locationId)
        external
        view
        returns (int256 sstAnomaly, uint256 updatedAt);
}

/**
 * @title SSTOracle
 * @notice Concrete, owner-controlled implementation of ISSTOracle.
 *         An authorised data-submitter (the oracle operator) pushes
 *         new DHW and SST-anomaly readings on-chain.  In production
 *         the submitter role would be fulfilled by a Chainlink node.
 */
contract SSTOracle is ISSTOracle {
    // ------------------------------------------------------------------ //
    //  Storage                                                             //
    // ------------------------------------------------------------------ //

    struct Reading {
        uint256 dhw;         // DHW × 100
        int256  sstAnomaly;  // SST anomaly × 100 (°C)
        uint256 updatedAt;   // Unix timestamp
    }

    address public owner;
    address public submitter;

    /// locationId => latest Reading
    mapping(bytes32 => Reading) private _readings;

    // ------------------------------------------------------------------ //
    //  Events                                                              //
    // ------------------------------------------------------------------ //

    event ReadingUpdated(
        bytes32 indexed locationId,
        uint256 dhw,
        int256  sstAnomaly,
        uint256 updatedAt
    );
    event SubmitterChanged(address indexed previous, address indexed next);
    event OwnershipTransferred(address indexed previous, address indexed next);

    // ------------------------------------------------------------------ //
    //  Constructor                                                         //
    // ------------------------------------------------------------------ //

    constructor(address _submitter) {
        require(_submitter != address(0), "SSTOracle: zero submitter");
        owner     = msg.sender;
        submitter = _submitter;
        emit SubmitterChanged(address(0), _submitter);
    }

    // ------------------------------------------------------------------ //
    //  Modifiers                                                           //
    // ------------------------------------------------------------------ //

    modifier onlyOwner() {
        require(msg.sender == owner, "SSTOracle: not owner");
        _;
    }

    modifier onlySubmitter() {
        require(msg.sender == submitter, "SSTOracle: not submitter");
        _;
    }

    // ------------------------------------------------------------------ //
    //  Admin                                                               //
    // ------------------------------------------------------------------ //

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "SSTOracle: zero address");
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function setSubmitter(address newSubmitter) external onlyOwner {
        require(newSubmitter != address(0), "SSTOracle: zero address");
        emit SubmitterChanged(submitter, newSubmitter);
        submitter = newSubmitter;
    }

    // ------------------------------------------------------------------ //
    //  Data submission                                                     //
    // ------------------------------------------------------------------ //

    /**
     * @notice Push a new reading for a reef location on-chain.
     * @param locationId  Keccak-256 identifier of the reef location.
     * @param dhw         DHW value × 100 (e.g. 800 = 8.00 DHW).
     * @param sstAnomaly  SST anomaly × 100 in °C (signed).
     */
    function submitReading(
        bytes32 locationId,
        uint256 dhw,
        int256  sstAnomaly
    ) external onlySubmitter {
        _readings[locationId] = Reading({
            dhw:        dhw,
            sstAnomaly: sstAnomaly,
            updatedAt:  block.timestamp
        });
        emit ReadingUpdated(locationId, dhw, sstAnomaly, block.timestamp);
    }

    // ------------------------------------------------------------------ //
    //  ISSTOracle view functions                                           //
    // ------------------------------------------------------------------ //

    /// @inheritdoc ISSTOracle
    function getLatestDHW(bytes32 locationId)
        external
        view
        override
        returns (uint256 dhw, uint256 updatedAt)
    {
        Reading storage r = _readings[locationId];
        return (r.dhw, r.updatedAt);
    }

    /// @inheritdoc ISSTOracle
    function getSSTAnomaly(bytes32 locationId)
        external
        view
        override
        returns (int256 sstAnomaly, uint256 updatedAt)
    {
        Reading storage r = _readings[locationId];
        return (r.sstAnomaly, r.updatedAt);
    }
}
