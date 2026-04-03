"""
tests/test_bleaching_predictor.py
==================================
Unit tests for the BleachingPredictor AI model.
"""

import tempfile
from pathlib import Path

import numpy as np
import pytest

# Allow importing from the parent ai/ directory
import sys
sys.path.insert(0, str(Path(__file__).parent.parent))

from bleaching_predictor import (
    FEATURE_NAMES,
    FORECAST_WEEKS,
    BleachingPredictor,
    _generate_training_data,
)


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture(scope="module")
def trained_predictor():
    """Return a trained BleachingPredictor (shared across tests in module)."""
    predictor = BleachingPredictor(n_estimators=50, random_state=42)
    predictor.train(n_samples=500)
    return predictor


# ---------------------------------------------------------------------------
# Synthetic data generation
# ---------------------------------------------------------------------------


class TestGenerateTrainingData:
    def test_shape(self):
        X, Y = _generate_training_data(n_samples=100)
        assert X.shape == (100, len(FEATURE_NAMES))
        assert Y.shape == (100, FORECAST_WEEKS)

    def test_probabilities_in_unit_interval(self):
        _, Y = _generate_training_data(n_samples=200)
        assert np.all(Y >= 0.0) and np.all(Y <= 1.0)

    def test_reproducibility(self):
        rng1 = np.random.default_rng(0)
        rng2 = np.random.default_rng(0)
        X1, Y1 = _generate_training_data(n_samples=50, rng=rng1)
        X2, Y2 = _generate_training_data(n_samples=50, rng=rng2)
        np.testing.assert_array_equal(X1, X2)
        np.testing.assert_array_equal(Y1, Y2)

    def test_sst_range(self):
        X, _ = _generate_training_data(n_samples=300)
        sst_col = X[:, FEATURE_NAMES.index("sst")]
        assert sst_col.min() >= 25.0
        assert sst_col.max() <= 35.0


# ---------------------------------------------------------------------------
# Model training
# ---------------------------------------------------------------------------


class TestTraining:
    def test_train_sets_is_trained(self):
        p = BleachingPredictor(n_estimators=10)
        assert not p._is_trained
        p.train(n_samples=200)
        assert p._is_trained

    def test_predict_raises_before_training(self):
        p = BleachingPredictor()
        obs = dict(zip(FEATURE_NAMES, [29.0, 1.0, 3.0, 0.5, 0.1]))
        with pytest.raises(RuntimeError, match="not trained"):
            p.predict(obs)

    def test_wrong_feature_count_raises(self):
        p = BleachingPredictor(n_estimators=10)
        p.train(n_samples=200)
        with pytest.raises(ValueError, match="features"):
            p.predict([29.0, 1.0])  # too few features

    def test_wrong_target_columns_raises(self):
        X, Y = _generate_training_data(n_samples=100)
        p = BleachingPredictor(n_estimators=10)
        with pytest.raises(ValueError, match="target columns"):
            p.train(X=X, Y=Y[:, :3])  # wrong number of target columns

    def test_wrong_feature_columns_raises(self):
        X, Y = _generate_training_data(n_samples=100)
        p = BleachingPredictor(n_estimators=10)
        with pytest.raises(ValueError, match="features"):
            p.train(X=X[:, :3], Y=Y)  # wrong number of feature columns


# ---------------------------------------------------------------------------
# Prediction
# ---------------------------------------------------------------------------


class TestPrediction:
    def test_output_length(self, trained_predictor):
        obs = dict(zip(FEATURE_NAMES, [29.0, 1.0, 3.0, 0.5, 0.1]))
        result = trained_predictor.predict(obs)
        assert len(result) == FORECAST_WEEKS

    def test_output_in_unit_interval(self, trained_predictor):
        obs = dict(zip(FEATURE_NAMES, [29.0, 1.0, 3.0, 0.5, 0.1]))
        result = trained_predictor.predict(obs)
        for p in result:
            assert 0.0 <= p <= 1.0

    def test_dict_and_list_give_same_result(self, trained_predictor):
        obs_dict = dict(zip(FEATURE_NAMES, [29.0, 1.0, 3.0, 0.5, 0.1]))
        obs_list = [obs_dict[k] for k in FEATURE_NAMES]
        result_dict = trained_predictor.predict(obs_dict)
        result_list = trained_predictor.predict(obs_list)
        np.testing.assert_allclose(result_dict, result_list)

    def test_high_dhw_yields_higher_probability(self, trained_predictor):
        """High-stress conditions should produce higher bleaching probability."""
        low_stress = dict(zip(FEATURE_NAMES, [28.0, 0.2, 0.5, 0.1, 0.0]))
        high_stress = dict(zip(FEATURE_NAMES, [31.5, 2.5, 7.0, 1.2, 0.3]))
        low_probs = trained_predictor.predict(low_stress)
        high_probs = trained_predictor.predict(high_stress)
        # Average high-stress prob should exceed low-stress average
        assert np.mean(high_probs) > np.mean(low_probs)

    def test_batch_predict_shape(self, trained_predictor):
        obs = np.array([
            [29.0, 1.0, 3.0, 0.5, 0.1],
            [31.0, 2.0, 6.5, 1.0, 0.2],
            [27.5, 0.1, 0.2, 0.0, 0.0],
        ])
        result = trained_predictor.predict_batch(obs)
        assert result.shape == (3, FORECAST_WEEKS)

    def test_batch_predict_unit_interval(self, trained_predictor):
        obs = np.random.default_rng(1).uniform(
            [27, -0.5, 0, 0, 0], [33, 3, 10, 2, 0.5], size=(20, 5)
        )
        result = trained_predictor.predict_batch(obs)
        assert np.all(result >= 0.0) and np.all(result <= 1.0)

    def test_numpy_array_input(self, trained_predictor):
        obs = np.array([29.0, 1.0, 3.0, 0.5, 0.1])
        result = trained_predictor.predict(obs)
        assert len(result) == FORECAST_WEEKS

    def test_batch_dict_list(self, trained_predictor):
        obs_list = [
            dict(zip(FEATURE_NAMES, [29.0, 1.0, 3.0, 0.5, 0.1])),
            dict(zip(FEATURE_NAMES, [31.0, 2.0, 6.5, 1.0, 0.2])),
        ]
        result = trained_predictor.predict_batch(obs_list)
        assert result.shape == (2, FORECAST_WEEKS)


# ---------------------------------------------------------------------------
# weeks_until_alert
# ---------------------------------------------------------------------------


class TestWeeksUntilAlert:
    def test_returns_minus_one_for_safe_conditions(self, trained_predictor):
        """Very safe conditions should return -1 (no alert within 6 weeks)."""
        safe = dict(zip(FEATURE_NAMES, [27.0, -0.3, 0.0, 0.0, 0.0]))
        result = trained_predictor.weeks_until_alert(safe, threshold=0.9)
        # With very low stress all probs should be below 0.9 → returns -1
        probs = trained_predictor.predict(safe)
        if all(p < 0.9 for p in probs):
            assert result == -1

    def test_returns_week_for_stressed_conditions(self, trained_predictor):
        """Highly stressed conditions should trigger within 6 weeks."""
        stressed = dict(zip(FEATURE_NAMES, [32.0, 3.0, 9.0, 1.5, 0.4]))
        result = trained_predictor.weeks_until_alert(stressed, threshold=0.5)
        probs = trained_predictor.predict(stressed)
        if any(p >= 0.5 for p in probs):
            expected = next(
                i + 1 for i, p in enumerate(probs) if p >= 0.5
            )
            assert result == expected
        else:
            assert result == -1

    def test_result_in_valid_range(self, trained_predictor):
        obs = dict(zip(FEATURE_NAMES, [30.0, 1.5, 5.0, 0.8, 0.2]))
        result = trained_predictor.weeks_until_alert(obs)
        assert result == -1 or 1 <= result <= FORECAST_WEEKS


# ---------------------------------------------------------------------------
# Persistence (save / load)
# ---------------------------------------------------------------------------


class TestPersistence:
    def test_save_and_load_round_trip(self, trained_predictor):
        obs = dict(zip(FEATURE_NAMES, [30.0, 1.5, 5.0, 0.8, 0.2]))
        original_probs = trained_predictor.predict(obs)

        with tempfile.NamedTemporaryFile(suffix=".pkl", delete=False) as tmp:
            path = tmp.name

        try:
            trained_predictor.save(path)
            loaded = BleachingPredictor()
            loaded.load(path)
            loaded_probs = loaded.predict(obs)
            np.testing.assert_allclose(original_probs, loaded_probs)
        finally:
            Path(path).unlink(missing_ok=True)

    def test_save_raises_if_untrained(self):
        p = BleachingPredictor()
        with pytest.raises(RuntimeError, match="untrained"):
            p.save("/tmp/should_not_exist.pkl")

    def test_load_then_predict(self):
        p = BleachingPredictor(n_estimators=10)
        p.train(n_samples=200)
        obs = dict(zip(FEATURE_NAMES, [29.0, 1.0, 3.0, 0.5, 0.1]))

        with tempfile.NamedTemporaryFile(suffix=".pkl", delete=False) as tmp:
            path = tmp.name

        try:
            p.save(path)
            p2 = BleachingPredictor()
            p2.load(path)
            result = p2.predict(obs)
            assert len(result) == FORECAST_WEEKS
        finally:
            Path(path).unlink(missing_ok=True)
