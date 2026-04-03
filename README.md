# Cryptx-ReefBond

**Parametric Coral Bleaching Insurance for Sri Lankan Dive Operators**

ReefBond is a blockchain-based parametric insurance protocol for Sri Lankan dive operators. It monitors Sea Surface Temperature (SST) data via satellite in real time, uses an AI model to predict bleaching onset up to 6 weeks ahead, and automatically triggers a smart-contract payout the moment a defined heat-stress threshold is crossed — without the operator filing a single claim.

---

## How It Works

```
Satellite SST Data
      │
      ▼
 SSTOracle.sol ◄── Oracle Submitter (Chainlink node / NOAA CRW feed)
      │
      │  DHW readings pushed on-chain every 6 hours
      ▼
 ReefBond.sol
  • Dive operators pay a 10% annual premium to enrol a reef location
  • Contract monitors Degree Heating Weeks (DHW) for each covered location
  • When DHW ≥ 8 (NOAA Alert Level 2) → automatic proportional payout
  • No claim filing required
      │
      ▼
 BleachingPredictor (AI)
  • Ingests SST anomaly, DHW trend, and bleaching history
  • Forecasts bleaching probability for each of the next 6 weeks
  • Helps operators and the protocol anticipate risk weeks in advance
```

### DHW Thresholds (NOAA Coral Reef Watch standard)

| DHW value | Alert level | Implication |
|-----------|-------------|-------------|
| ≥ 4       | Level 1     | Bleaching likely |
| ≥ 8       | Level 2     | Significant bleaching / coral mortality expected |

Payout amount scales proportionally: `coverage × min(DHW, 20) / 20`, so an extreme event (DHW ≥ 20) yields the full coverage amount.

---

## Repository Structure

```
Cryptx-ReefBond/
├── contracts/
│   ├── SSTOracle.sol          # Satellite SST / DHW data oracle
│   └── ReefBond.sol           # Core parametric insurance contract
├── scripts/
│   └── deploy.ts              # Hardhat deployment script
├── test/
│   └── ReefBond.test.ts       # Smart-contract test suite (38 tests)
├── ai/
│   ├── bleaching_predictor.py # AI bleaching-onset prediction model
│   └── tests/
│       └── test_bleaching_predictor.py  # AI model test suite (23 tests)
├── hardhat.config.ts
├── tsconfig.json
├── package.json
└── requirements.txt
```

---

## Smart Contracts

### `SSTOracle.sol`

Stores the latest SST readings pushed on-chain by an authorised submitter (in production, a Chainlink External Adapter that ingests the NOAA CoralTemp 5 km grid product).

| Function | Description |
|----------|-------------|
| `submitReading(locationId, dhw, sstAnomaly)` | Push a new reading (submitter only) |
| `getLatestDHW(locationId)` | Returns DHW × 100 and last-update timestamp |
| `getSSTAnomaly(locationId)` | Returns SST anomaly × 100 (°C) and timestamp |
| `setSubmitter(address)` | Change the oracle submitter (owner only) |

### `ReefBond.sol`

Core insurance contract. Accepts premiums, tracks active policies, and triggers payouts.

| Function | Description |
|----------|-------------|
| `createPolicy(locationId, coverageAmount, durationDays)` | Enrol as insured operator; send 10% of coverage as premium |
| `checkAndPayout(policyId)` | Check current DHW; trigger payout if ≥ threshold (permissionless) |
| `expirePolicy(policyId)` | Mark an expired policy inactive; frees coverage liability |
| `depositCapital()` | Add ETH to the liquidity pool |
| `getPoliciesByOperator(address)` | List all policy IDs for an operator |
| `isInCooldown(policyId)` | True if policy is within the 30-day post-payout cooldown |
| `getCurrentDHW(policyId)` | Current DHW value and freshness for a policy's reef location |

**Key parameters**

| Constant | Value | Description |
|----------|-------|-------------|
| `DHW_ALERT_THRESHOLD` | 800 (= 8.00 DHW) | Minimum DHW to trigger payout |
| `DHW_PAYOUT_CAP` | 2000 (= 20.00 DHW) | DHW value at which 100% coverage is paid out |
| `MIN_POOL_RATIO` | 10 | Pool must hold ≥ 1/10 of total active coverage |
| `COOLDOWN_PERIOD` | 30 days | Minimum time between payouts for the same policy |
| `MAX_ORACLE_STALENESS` | 6 hours | Oracle data older than this is rejected |

---

## AI Bleaching Predictor

`ai/bleaching_predictor.py` implements a `BleachingPredictor` class that uses a `GradientBoostingRegressor` ensemble (via scikit-learn's `MultiOutputRegressor`) to forecast the probability of a coral bleaching Alert Level 2 event (DHW ≥ 8) for each of the next 6 weeks.

### Input features

| Feature | Description |
|---------|-------------|
| `sst` | Sea surface temperature (°C) |
| `sst_anomaly` | Departure from 1985-2012 climatological mean (°C) |
| `dhw` | Degree Heating Weeks accumulated so far |
| `dhw_rate` | DHW accumulation rate over the last 7 days |
| `bleach_history` | Fraction of weeks in the last 52 weeks with DHW ≥ 4 |

### Output

A list of 6 floats — one bleaching probability per forecast week (week+1 through week+6), each in [0, 1].

### Quick start

```python
from ai.bleaching_predictor import BleachingPredictor

predictor = BleachingPredictor()
predictor.train()          # trains on synthetic physics-based data

observation = {
    "sst": 30.5,
    "sst_anomaly": 1.8,
    "dhw": 3.2,
    "dhw_rate": 0.6,
    "bleach_history": 0.15,
}

forecast = predictor.predict(observation)
# → [0.12, 0.34, 0.61, 0.78, 0.83, 0.85]  (week+1 … week+6)

week = predictor.weeks_until_alert(observation, threshold=0.5)
# → 3  (bleaching probable within 3 weeks)

predictor.save("model.pkl")    # persist trained model
predictor.load("model.pkl")    # reload
```

---

## Development

### Prerequisites

- Node.js ≥ 18
- Python ≥ 3.10

### Install dependencies

```bash
npm install
pip install -r requirements.txt
```

### Compile contracts

```bash
npm run compile
```

### Run smart-contract tests

```bash
npm test
```

### Run AI model tests

```bash
cd ai && python -m pytest tests/ -v
```

### Deploy (local Hardhat network)

```bash
npm run deploy:local
```

### Deploy to a live network

```bash
SUBMITTER_ADDRESS=0x... INITIAL_CAPITAL_ETH=10 npx hardhat run scripts/deploy.ts --network <network>
```

---

## Bleaching Threshold Reference

Sri Lanka's reef systems face recurring bleaching events correlated with Indian Ocean Dipole (IOD) and ENSO cycles. The following NOAA Coral Reef Watch alert thresholds are used by ReefBond:

| Alert | DHW | Expected outcome |
|-------|-----|-----------------|
| Watch | 1–3 | Thermal stress building |
| Warning | 4–7 | Bleaching likely; some mortality |
| Alert Level 1 | 4+ | Significant bleaching probable |
| **Alert Level 2** | **8+** | **Severe bleaching / significant mortality — payout triggered** |

---

## License

MIT
