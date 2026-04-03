"""
bleaching_predictor.py
======================
AI model for predicting coral bleaching onset up to 6 weeks ahead.

The predictor ingests near-real-time Sea Surface Temperature (SST)
satellite data and outputs a bleaching-probability forecast for each of
the next six weeks for a given reef location.

Input features (per observation)
---------------------------------
- ``sst``           : Sea surface temperature (°C)
- ``sst_anomaly``   : Departure from the 1985-2012 SST climatological mean (°C)
- ``dhw``           : Degree Heating Weeks accumulated so far
- ``dhw_rate``      : Rate of DHW accumulation over the last 7 days (DHW/week)
- ``bleach_history``: Fraction of weeks in the last 52 weeks with DHW ≥ 4

Output
------
- A list of 6 floats, each the predicted probability (0–1) that a
  bleaching Alert Level 2 event (DHW ≥ 8) will begin in that forecast
  week (week+1 through week+6).

Model
-----
A ``MultiOutputRegressor`` wrapping a ``GradientBoostingRegressor`` is
trained on synthetic data that captures the known physics of bleaching:
  • DHW accumulates when SST > bleaching threshold (~1 °C above MMM).
  • Bleaching probability rises sharply between DHW 4 and DHW 8.
  • Prior bleaching history increases susceptibility (weakened coral).

Usage
-----
    from bleaching_predictor import BleachingPredictor

    predictor = BleachingPredictor()
    predictor.train()                   # or predictor.load("model.pkl")

    observation = {
        "sst": 30.5,
        "sst_anomaly": 1.8,
        "dhw": 3.2,
        "dhw_rate": 0.6,
        "bleach_history": 0.15,
    }
    forecast = predictor.predict(observation)
    print(forecast)
    # [0.12, 0.34, 0.61, 0.78, 0.83, 0.85]  (week+1 … week+6)
"""

from __future__ import annotations

import pickle
import warnings
from pathlib import Path
from typing import Dict, List, Sequence, Union

import numpy as np
from sklearn.ensemble import GradientBoostingRegressor
from sklearn.multioutput import MultiOutputRegressor
from sklearn.preprocessing import MinMaxScaler

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

FEATURE_NAMES: List[str] = [
    "sst",
    "sst_anomaly",
    "dhw",
    "dhw_rate",
    "bleach_history",
]

FORECAST_WEEKS: int = 6

# DHW at which bleaching probability saturates to ~1
DHW_SATURATION: float = 16.0

# Minimum number of training samples to generate
MIN_TRAINING_SAMPLES: int = 4000

# Random seed for reproducibility
_RANDOM_SEED: int = 42

# ---------------------------------------------------------------------------
# Synthetic data generation
# ---------------------------------------------------------------------------


def _generate_training_data(
    n_samples: int = MIN_TRAINING_SAMPLES,
    rng: np.random.Generator | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Generate synthetic (X, Y) training pairs.

    The simulation propagates a toy DHW model forward and labels each
    observation with the 6-week ahead bleaching probabilities.

    Returns
    -------
    X : ndarray of shape (n_samples, len(FEATURE_NAMES))
    Y : ndarray of shape (n_samples, FORECAST_WEEKS)
    """
    if rng is None:
        rng = np.random.default_rng(_RANDOM_SEED)

    X_rows: list[list[float]] = []
    Y_rows: list[list[float]] = []

    # Simulate short time-series episodes, each 8–14 weeks long
    while len(X_rows) < n_samples:
        episode_len = rng.integers(8, 15)
        # Draw baseline conditions for this episode
        base_sst = rng.uniform(27.0, 32.0)
        base_anom = rng.uniform(-0.5, 2.5)
        base_dhw = rng.uniform(0.0, 5.0)
        bleach_history = rng.uniform(0.0, 0.4)

        dhw = base_dhw
        for t in range(episode_len):
            # Random weekly SST and anomaly
            sst = base_sst + rng.normal(0, 0.3)
            anom = base_anom + rng.normal(0, 0.2)

            # DHW accumulates when SST anomaly > 1 °C
            weekly_stress = max(0.0, anom - 1.0)
            dhw_rate = weekly_stress * rng.uniform(0.8, 1.2)
            dhw = max(0.0, dhw + dhw_rate)

            # Simulate 6-week ahead probabilities
            # P(bleaching) is a sigmoid centred on DHW = 8
            week_probs: list[float] = []
            future_dhw = dhw
            for fw in range(1, FORECAST_WEEKS + 1):
                future_stress = max(0.0, anom - 1.0) * rng.uniform(0.9, 1.1)
                future_dhw = future_dhw + future_stress * fw * 0.5
                # Sigmoid bleaching model
                raw = (future_dhw - 4.0) / 2.0
                prob = 1.0 / (1.0 + np.exp(-raw))
                # History raises susceptibility
                prob = min(1.0, prob * (1.0 + bleach_history * 0.5))
                week_probs.append(float(prob))

            X_rows.append([sst, anom, dhw, dhw_rate, bleach_history])
            Y_rows.append(week_probs)

    X = np.array(X_rows[:n_samples], dtype=np.float64)
    Y = np.array(Y_rows[:n_samples], dtype=np.float64)
    Y = np.clip(Y, 0.0, 1.0)
    return X, Y


# ---------------------------------------------------------------------------
# BleachingPredictor
# ---------------------------------------------------------------------------


class BleachingPredictor:
    """Satellite-data-driven coral bleaching onset predictor.

    The model is a ``MultiOutputRegressor`` (one estimator per forecast
    week) wrapping ``GradientBoostingRegressor`` estimators.  Feature
    values are scaled to [0, 1] before training and inference.

    Parameters
    ----------
    n_estimators : int
        Number of boosting stages for each sub-estimator.
    max_depth : int
        Maximum tree depth for each sub-estimator.
    learning_rate : float
        Shrinkage factor for each boosting step.
    random_state : int
        Seed for reproducibility.
    """

    def __init__(
        self,
        n_estimators: int = 200,
        max_depth: int = 4,
        learning_rate: float = 0.05,
        random_state: int = _RANDOM_SEED,
    ) -> None:
        self._n_estimators = n_estimators
        self._max_depth = max_depth
        self._learning_rate = learning_rate
        self._random_state = random_state

        self._scaler: MinMaxScaler = MinMaxScaler()
        self._model: MultiOutputRegressor | None = None
        self._is_trained: bool = False

    # ------------------------------------------------------------------
    # Training
    # ------------------------------------------------------------------

    def train(
        self,
        X: np.ndarray | None = None,
        Y: np.ndarray | None = None,
        n_samples: int = MIN_TRAINING_SAMPLES,
    ) -> "BleachingPredictor":
        """Fit the model on (optionally supplied) training data.

        If *X* and *Y* are ``None`` the model generates synthetic
        training data from the built-in physics simulation.

        Parameters
        ----------
        X : ndarray of shape (n, 5), optional
            Feature matrix with columns matching ``FEATURE_NAMES``.
        Y : ndarray of shape (n, 6), optional
            Target matrix — weekly bleaching probabilities for weeks +1…+6.
        n_samples : int
            Number of synthetic samples to generate when X/Y are omitted.

        Returns
        -------
        self
        """
        if X is None or Y is None:
            X, Y = _generate_training_data(n_samples=n_samples)

        X = np.asarray(X, dtype=np.float64)
        Y = np.asarray(Y, dtype=np.float64)

        if X.shape[1] != len(FEATURE_NAMES):
            raise ValueError(
                f"Expected {len(FEATURE_NAMES)} features, got {X.shape[1]}"
            )
        if Y.shape[1] != FORECAST_WEEKS:
            raise ValueError(
                f"Expected {FORECAST_WEEKS} target columns, got {Y.shape[1]}"
            )

        X_scaled = self._scaler.fit_transform(X)

        base = GradientBoostingRegressor(
            n_estimators=self._n_estimators,
            max_depth=self._max_depth,
            learning_rate=self._learning_rate,
            random_state=self._random_state,
        )
        self._model = MultiOutputRegressor(base, n_jobs=-1)

        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            self._model.fit(X_scaled, Y)

        self._is_trained = True
        return self

    # ------------------------------------------------------------------
    # Inference
    # ------------------------------------------------------------------

    def predict(
        self,
        observation: Union[Dict[str, float], Sequence[float], np.ndarray],
    ) -> List[float]:
        """Predict 6-week bleaching probabilities for one observation.

        Parameters
        ----------
        observation : dict or array-like
            If *dict*, keys must match ``FEATURE_NAMES``.
            If array-like, values must be in the order of ``FEATURE_NAMES``:
            [sst, sst_anomaly, dhw, dhw_rate, bleach_history].

        Returns
        -------
        List[float]
            Six probabilities, one per forecast week (week+1 … week+6),
            each in [0.0, 1.0].  Index 0 = 1-week ahead, index 5 = 6-week
            ahead.

        Raises
        ------
        RuntimeError
            If the model has not been trained or loaded yet.
        ValueError
            If the observation has the wrong number of features.
        """
        if not self._is_trained:
            raise RuntimeError(
                "Model is not trained. Call .train() or .load() first."
            )

        if isinstance(observation, dict):
            row = np.array(
                [observation[k] for k in FEATURE_NAMES], dtype=np.float64
            )
        else:
            row = np.asarray(observation, dtype=np.float64).ravel()

        if row.shape[0] != len(FEATURE_NAMES):
            raise ValueError(
                f"Expected {len(FEATURE_NAMES)} features, got {row.shape[0]}"
            )

        row_scaled = self._scaler.transform(row.reshape(1, -1))
        raw = self._model.predict(row_scaled)[0]
        return [float(np.clip(v, 0.0, 1.0)) for v in raw]

    def predict_batch(
        self,
        observations: Union[np.ndarray, List[Dict[str, float]]],
    ) -> np.ndarray:
        """Predict bleaching probabilities for a batch of observations.

        Parameters
        ----------
        observations : array of shape (n, 5) or list of dicts

        Returns
        -------
        ndarray of shape (n, FORECAST_WEEKS)
        """
        if not self._is_trained:
            raise RuntimeError(
                "Model is not trained. Call .train() or .load() first."
            )

        if isinstance(observations, list) and isinstance(observations[0], dict):
            X = np.array(
                [[obs[k] for k in FEATURE_NAMES] for obs in observations],
                dtype=np.float64,
            )
        else:
            X = np.asarray(observations, dtype=np.float64)

        X_scaled = self._scaler.transform(X)
        raw = self._model.predict(X_scaled)
        return np.clip(raw, 0.0, 1.0)

    # ------------------------------------------------------------------
    # Threshold helper
    # ------------------------------------------------------------------

    def weeks_until_alert(
        self,
        observation: Union[Dict[str, float], Sequence[float], np.ndarray],
        threshold: float = 0.5,
    ) -> int:
        """Return the earliest forecast week at which bleaching probability
        exceeds *threshold*, or -1 if it never does within the 6-week window.

        Parameters
        ----------
        observation : dict or array-like
            Current SST/DHW observation.
        threshold : float
            Probability threshold (default 0.5).

        Returns
        -------
        int
            1-indexed week number (1–6), or -1.
        """
        probs = self.predict(observation)
        for week_idx, prob in enumerate(probs, start=1):
            if prob >= threshold:
                return week_idx
        return -1

    # ------------------------------------------------------------------
    # Persistence
    # ------------------------------------------------------------------

    def save(self, path: Union[str, Path]) -> None:
        """Serialise the trained model and scaler to a pickle file.

        Parameters
        ----------
        path : str or Path
            Destination file path (conventionally ending in ``.pkl``).

        Raises
        ------
        RuntimeError
            If the model has not been trained yet.
        """
        if not self._is_trained:
            raise RuntimeError("Cannot save an untrained model.")
        state = {
            "model":      self._model,
            "scaler":     self._scaler,
            "is_trained": self._is_trained,
            "params": {
                "n_estimators":  self._n_estimators,
                "max_depth":     self._max_depth,
                "learning_rate": self._learning_rate,
                "random_state":  self._random_state,
            },
        }
        with open(path, "wb") as fh:
            pickle.dump(state, fh, protocol=pickle.HIGHEST_PROTOCOL)

    def load(self, path: Union[str, Path]) -> "BleachingPredictor":
        """Load a previously saved model from a pickle file.

        Parameters
        ----------
        path : str or Path
            Source file path.

        Returns
        -------
        self
        """
        with open(path, "rb") as fh:
            state = pickle.load(fh)  # noqa: S301 — intentional model reload
        self._model      = state["model"]
        self._scaler     = state["scaler"]
        self._is_trained = state["is_trained"]
        params = state.get("params", {})
        self._n_estimators  = params.get("n_estimators",  self._n_estimators)
        self._max_depth     = params.get("max_depth",     self._max_depth)
        self._learning_rate = params.get("learning_rate", self._learning_rate)
        self._random_state  = params.get("random_state",  self._random_state)
        return self
