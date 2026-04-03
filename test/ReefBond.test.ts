import { expect } from "chai";
import { network } from "hardhat";

/**
 * ReefBond test suite
 *
 * Covers:
 *  - SSTOracle: deployment, reading submission, access control
 *  - ReefBond: deployment, policy creation, capital deposits,
 *              payout triggering, cooldown, expiry, edge cases
 */
describe("ReefBond Protocol", function () {
  // -----------------------------------------------------------------------
  // Fixtures / helpers
  // -----------------------------------------------------------------------

  /** Keccak-256 of a reef name, mirroring what an operator would pass */
  function locationId(name: string): string {
    const { ethers } = network.connect_sync();
    return ethers.keccak256(ethers.toUtf8Bytes(name));
  }

  /** DHW value scaled by 100 (matching oracle storage) */
  const dhw = (value: number): number => Math.round(value * 100);

  /** Pro-rated 10% annual premium for a given coverage and duration in days */
  const proratedPremium = (coverage: bigint, durationDays: bigint): bigint =>
    (coverage * durationDays) / (10n * 365n);

  async function deployAll() {
    const { ethers } = await network.connect();
    const [owner, submitter, operator1, operator2, stranger] =
      await ethers.getSigners();

    const oracle = await ethers.deployContract("SSTOracle", [submitter.address]);
    const reefBond = await ethers.deployContract("ReefBond", [
      await oracle.getAddress(),
    ]);

    return {
      ethers,
      owner,
      submitter,
      operator1,
      operator2,
      stranger,
      oracle,
      reefBond,
    };
  }

  // -----------------------------------------------------------------------
  // SSTOracle
  // -----------------------------------------------------------------------

  describe("SSTOracle", function () {
    describe("Deployment", function () {
      it("should set the owner and submitter correctly", async function () {
        const { owner, submitter, oracle } = await deployAll();
        expect(await oracle.owner()).to.equal(owner.address);
        expect(await oracle.submitter()).to.equal(submitter.address);
      });

      it("should revert with zero submitter address", async function () {
        const { ethers } = await network.connect();
        await expect(
          ethers.deployContract("SSTOracle", [ethers.ZeroAddress])
        ).to.be.revertedWith("SSTOracle: zero submitter");
      });
    });

    describe("Reading submission", function () {
      it("should allow the submitter to push a reading", async function () {
        const { ethers, submitter, oracle } = await deployAll();
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));
        await expect(
          oracle.connect(submitter).submitReading(loc, dhw(7.5), 150)
        ).to.emit(oracle, "ReadingUpdated");
      });

      it("should reject a reading from a non-submitter", async function () {
        const { ethers, stranger, oracle } = await deployAll();
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));
        await expect(
          oracle.connect(stranger).submitReading(loc, dhw(5), 100)
        ).to.be.revertedWith("SSTOracle: not submitter");
      });

      it("should return the latest DHW after submission", async function () {
        const { ethers, submitter, oracle } = await deployAll();
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));
        await oracle.connect(submitter).submitReading(loc, dhw(8.5), 200);
        const [d] = await oracle.getLatestDHW(loc);
        expect(d).to.equal(dhw(8.5));
      });

      it("should return the latest SST anomaly after submission", async function () {
        const { ethers, submitter, oracle } = await deployAll();
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));
        await oracle.connect(submitter).submitReading(loc, dhw(8.5), 175);
        const [anom] = await oracle.getSSTAnomaly(loc);
        expect(anom).to.equal(175);
      });

      it("should update readings correctly on second submission", async function () {
        const { ethers, submitter, oracle } = await deployAll();
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Great Basses"));
        await oracle.connect(submitter).submitReading(loc, dhw(4), 80);
        await oracle.connect(submitter).submitReading(loc, dhw(9), 220);
        const [d] = await oracle.getLatestDHW(loc);
        expect(d).to.equal(dhw(9));
      });
    });

    describe("Admin", function () {
      it("should allow the owner to change submitter", async function () {
        const { owner, stranger, oracle } = await deployAll();
        await oracle.connect(owner).setSubmitter(stranger.address);
        expect(await oracle.submitter()).to.equal(stranger.address);
      });

      it("should prevent non-owners from changing submitter", async function () {
        const { stranger, oracle } = await deployAll();
        await expect(
          oracle.connect(stranger).setSubmitter(stranger.address)
        ).to.be.revertedWith("SSTOracle: not owner");
      });

      it("should allow ownership transfer", async function () {
        const { owner, stranger, oracle } = await deployAll();
        await oracle.connect(owner).transferOwnership(stranger.address);
        expect(await oracle.owner()).to.equal(stranger.address);
      });

      it("should prevent zero-address ownership transfer", async function () {
        const { owner, oracle, ethers } = await deployAll();
        await expect(
          oracle.connect(owner).transferOwnership(ethers.ZeroAddress)
        ).to.be.revertedWith("SSTOracle: zero address");
      });
    });
  });

  // -----------------------------------------------------------------------
  // ReefBond
  // -----------------------------------------------------------------------

  describe("ReefBond", function () {
    describe("Deployment", function () {
      it("should set owner and oracle", async function () {
        const { owner, oracle, reefBond } = await deployAll();
        expect(await reefBond.owner()).to.equal(owner.address);
        expect(await reefBond.oracle()).to.equal(await oracle.getAddress());
      });

      it("should revert with zero oracle address", async function () {
        const { ethers } = await network.connect();
        await expect(
          ethers.deployContract("ReefBond", [ethers.ZeroAddress])
        ).to.be.revertedWith("ReefBond: zero oracle address");
      });
    });

    describe("Capital deposits", function () {
      it("should accept ETH deposits and update poolBalance", async function () {
        const { owner, reefBond, ethers } = await deployAll();
        await reefBond
          .connect(owner)
          .depositCapital({ value: ethers.parseEther("1") });
        expect(await reefBond.poolBalance()).to.equal(
          ethers.parseEther("1")
        );
      });

      it("should emit CapitalDeposited event", async function () {
        const { owner, reefBond, ethers } = await deployAll();
        await expect(
          reefBond
            .connect(owner)
            .depositCapital({ value: ethers.parseEther("1") })
        )
          .to.emit(reefBond, "CapitalDeposited")
          .withArgs(owner.address, ethers.parseEther("1"));
      });

      it("should revert on zero deposit", async function () {
        const { owner, reefBond } = await deployAll();
        await expect(
          reefBond.connect(owner).depositCapital({ value: 0n })
        ).to.be.revertedWith("ReefBond: zero deposit");
      });
    });

    describe("Policy creation", function () {
      it("should create a policy with correct premium (10 %)", async function () {
        const { owner, operator1, reefBond, ethers } = await deployAll();
        const coverage = ethers.parseEther("10");
        const premium = proratedPremium(coverage, 365n); // = coverage / 10 for annual
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));

        await reefBond
          .connect(owner)
          .depositCapital({ value: ethers.parseEther("100") });

        await expect(
          reefBond
            .connect(operator1)
            .createPolicy(loc, coverage, 365, { value: premium })
        ).to.emit(reefBond, "PolicyCreated");
      });

      it("should revert when premium sent is incorrect", async function () {
        const { owner, operator1, reefBond, ethers } = await deployAll();
        const coverage = ethers.parseEther("10");
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));
        await reefBond
          .connect(owner)
          .depositCapital({ value: ethers.parseEther("100") });

        await expect(
          reefBond
            .connect(operator1)
            .createPolicy(loc, coverage, 365, {
              value: ethers.parseEther("2"),
            })
        ).to.be.revertedWith("ReefBond: incorrect premium");
      });

      it("should revert when duration is out of range", async function () {
        const { owner, operator1, reefBond, ethers } = await deployAll();
        const coverage = ethers.parseEther("10");
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));
        await reefBond
          .connect(owner)
          .depositCapital({ value: ethers.parseEther("100") });

        await expect(
          reefBond
            .connect(operator1)
            .createPolicy(loc, coverage, 0, { value: proratedPremium(coverage, 1n) })
        ).to.be.revertedWith("ReefBond: invalid duration");

        await expect(
          reefBond
            .connect(operator1)
            .createPolicy(loc, coverage, 366, { value: proratedPremium(coverage, 366n) })
        ).to.be.revertedWith("ReefBond: invalid duration");
      });

      it("should revert when pool has insufficient liquidity", async function () {
        const { operator1, reefBond, ethers } = await deployAll();
        const coverage = ethers.parseEther("100");
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));

        await expect(
          reefBond
            .connect(operator1)
            .createPolicy(loc, coverage, 365, { value: proratedPremium(coverage, 365n) })
        ).to.be.revertedWith("ReefBond: insufficient pool liquidity");
      });

      it("should add premium to pool balance", async function () {
        const { owner, operator1, reefBond, ethers } = await deployAll();
        const coverage = ethers.parseEther("10");
        const premium = proratedPremium(coverage, 365n);
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));
        await reefBond
          .connect(owner)
          .depositCapital({ value: ethers.parseEther("100") });

        const poolBefore = await reefBond.poolBalance();
        await reefBond
          .connect(operator1)
          .createPolicy(loc, coverage, 365, { value: premium });
        expect(await reefBond.poolBalance()).to.equal(poolBefore + premium);
      });

      it("should track policies by operator", async function () {
        const { owner, operator1, reefBond, ethers } = await deployAll();
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));
        await reefBond
          .connect(owner)
          .depositCapital({ value: ethers.parseEther("200") });

        for (let i = 0; i < 3; i++) {
          const cov = ethers.parseEther("10");
          await reefBond
            .connect(operator1)
            .createPolicy(loc, cov, 365, { value: proratedPremium(cov, 365n) });
        }
        const ids = await reefBond.getPoliciesByOperator(operator1.address);
        expect(ids.length).to.equal(3);
      });
    });

    describe("Payout logic", function () {
      async function setupWithPolicy(dhwValue: number, staleOracle = false) {
        const { ethers, networkHelpers } = await network.connect();
        const [owner, submitter, operator1] = await ethers.getSigners();
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));

        const oracle = await ethers.deployContract("SSTOracle", [
          submitter.address,
        ]);
        const reefBond = await ethers.deployContract("ReefBond", [
          await oracle.getAddress(),
        ]);

        await reefBond
          .connect(owner)
          .depositCapital({ value: ethers.parseEther("100") });

        const coverage = ethers.parseEther("10");
        await reefBond
          .connect(operator1)
          .createPolicy(loc, coverage, 365, { value: proratedPremium(coverage, 365n) });

        if (!staleOracle) {
          await oracle
            .connect(submitter)
            .submitReading(loc, dhw(dhwValue), 200);
        }

        return {
          ethers,
          networkHelpers,
          owner,
          submitter,
          operator1,
          oracle,
          reefBond,
          loc,
          coverage,
        };
      }

      it("should NOT trigger payout when DHW is below threshold", async function () {
        const { operator1, reefBond } = await setupWithPolicy(5.0);
        const triggered = await reefBond
          .connect(operator1)
          .checkAndPayout.staticCall(0n);
        expect(triggered).to.be.false;
      });

      it("should trigger payout when DHW >= alert threshold (8 DHW)", async function () {
        const { operator1, reefBond, ethers } = await setupWithPolicy(9.0);
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));
        await expect(reefBond.connect(operator1).checkAndPayout(0n))
          .to.emit(reefBond, "PayoutTriggered")
          .withArgs(
            0n,
            operator1.address,
            loc,
            dhw(9.0),
            ethers.parseEther("10") * 900n / 2000n
          );
      });

      it("should reduce pool balance by payout amount", async function () {
        const { operator1, reefBond } = await setupWithPolicy(9.0);
        const poolBefore = await reefBond.poolBalance();
        await reefBond.connect(operator1).checkAndPayout(0n);
        expect(await reefBond.poolBalance()).to.be.lt(poolBefore);
      });

      it("should send ETH to the operator", async function () {
        const { operator1, reefBond, ethers } = await setupWithPolicy(9.0);
        const expectedPayout = ethers.parseEther("10") * 900n / 2000n;
        const balBefore = await ethers.provider.getBalance(operator1.address);
        const tx = await reefBond.connect(operator1).checkAndPayout(0n);
        const receipt = await tx.wait();
        const gasUsed = receipt!.gasUsed * receipt!.gasPrice;
        const balAfter = await ethers.provider.getBalance(operator1.address);
        expect(balAfter).to.equal(balBefore + expectedPayout - gasUsed);
      });

      it("should enforce the cooldown after a payout", async function () {
        const { operator1, oracle, submitter, reefBond, loc } =
          await setupWithPolicy(9.0);
        await reefBond.connect(operator1).checkAndPayout(0n);
        await oracle.connect(submitter).submitReading(loc, dhw(10), 210);
        await expect(
          reefBond.connect(operator1).checkAndPayout(0n)
        ).to.be.revertedWith("ReefBond: cooldown active");
      });

      it("should allow a payout again after cooldown expires", async function () {
        const { operator1, oracle, submitter, reefBond, loc, networkHelpers } =
          await setupWithPolicy(9.0);
        await reefBond.connect(operator1).checkAndPayout(0n);
        await networkHelpers.time.increase(31 * 24 * 60 * 60);
        await oracle.connect(submitter).submitReading(loc, dhw(10), 220);
        await expect(
          reefBond.connect(operator1).checkAndPayout(0n)
        ).to.emit(reefBond, "PayoutTriggered");
      });

      it("should revert on stale oracle data", async function () {
        const { operator1, reefBond } = await setupWithPolicy(9.0, true);
        await expect(
          reefBond.connect(operator1).checkAndPayout(0n)
        ).to.be.revertedWith("ReefBond: stale oracle data");
      });

      it("should revert when policy is expired", async function () {
        const { ethers, networkHelpers } = await network.connect();
        const [owner, submitter, operator1] = await ethers.getSigners();
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));
        const oracle = await ethers.deployContract("SSTOracle", [
          submitter.address,
        ]);
        const reefBond = await ethers.deployContract("ReefBond", [
          await oracle.getAddress(),
        ]);
        await reefBond
          .connect(owner)
          .depositCapital({ value: ethers.parseEther("100") });
        const cov = ethers.parseEther("10");
        await reefBond
          .connect(operator1)
          .createPolicy(loc, cov, 1, { value: proratedPremium(cov, 1n) });

        await networkHelpers.time.increase(2 * 24 * 60 * 60);
        await reefBond.expirePolicy(0n);

        await expect(
          reefBond.connect(operator1).checkAndPayout(0n)
        ).to.be.revertedWith("ReefBond: policy not active");
      });

      it("should cap payout at DHW_PAYOUT_CAP (20 DHW)", async function () {
        const { operator1, reefBond, ethers } = await setupWithPolicy(25.0);
        const coverage = ethers.parseEther("10");
        const balBefore = await ethers.provider.getBalance(operator1.address);
        const tx = await reefBond.connect(operator1).checkAndPayout(0n);
        const receipt = await tx.wait();
        const gasUsed = receipt!.gasUsed * receipt!.gasPrice;
        const balAfter = await ethers.provider.getBalance(operator1.address);
        expect(balAfter).to.equal(balBefore + coverage - gasUsed);
      });
    });

    describe("Policy expiry", function () {
      it("should expire policy and free coverage liability", async function () {
        const { ethers, networkHelpers } = await network.connect();
        const [owner, submitter, operator1] = await ethers.getSigners();
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));
        const oracle = await ethers.deployContract("SSTOracle", [
          submitter.address,
        ]);
        const reefBond = await ethers.deployContract("ReefBond", [
          await oracle.getAddress(),
        ]);
        await reefBond
          .connect(owner)
          .depositCapital({ value: ethers.parseEther("100") });
        const cov = ethers.parseEther("10");
        await reefBond
          .connect(operator1)
          .createPolicy(loc, cov, 1, { value: proratedPremium(cov, 1n) });

        const coverageBefore = await reefBond.totalActiveCoverage();
        await networkHelpers.time.increase(2 * 24 * 60 * 60);
        await reefBond.expirePolicy(0n);
        expect(await reefBond.totalActiveCoverage()).to.equal(
          coverageBefore - cov
        );
      });

      it("should revert expiry on non-expired policy", async function () {
        const { ethers } = await network.connect();
        const [owner, submitter, operator1] = await ethers.getSigners();
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));
        const oracle = await ethers.deployContract("SSTOracle", [
          submitter.address,
        ]);
        const reefBond = await ethers.deployContract("ReefBond", [
          await oracle.getAddress(),
        ]);
        await reefBond
          .connect(owner)
          .depositCapital({ value: ethers.parseEther("100") });
        const cov = ethers.parseEther("10");
        await reefBond
          .connect(operator1)
          .createPolicy(loc, cov, 365, { value: proratedPremium(cov, 365n) });

        await expect(reefBond.expirePolicy(0n)).to.be.revertedWith(
          "ReefBond: policy not yet expired"
        );
      });
    });

    describe("View helpers", function () {
      it("isInCooldown returns false before any payout", async function () {
        const { ethers } = await network.connect();
        const [owner, submitter, operator1] = await ethers.getSigners();
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));
        const oracle = await ethers.deployContract("SSTOracle", [
          submitter.address,
        ]);
        const reefBond = await ethers.deployContract("ReefBond", [
          await oracle.getAddress(),
        ]);
        await reefBond
          .connect(owner)
          .depositCapital({ value: ethers.parseEther("100") });
        const cov = ethers.parseEther("10");
        await reefBond
          .connect(operator1)
          .createPolicy(loc, cov, 365, { value: proratedPremium(cov, 365n) });
        expect(await reefBond.isInCooldown(0n)).to.be.false;
      });

      it("isInCooldown returns true immediately after payout", async function () {
        const { ethers } = await network.connect();
        const [owner, submitter, operator1] = await ethers.getSigners();
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));
        const oracle = await ethers.deployContract("SSTOracle", [
          submitter.address,
        ]);
        const reefBond = await ethers.deployContract("ReefBond", [
          await oracle.getAddress(),
        ]);
        await reefBond
          .connect(owner)
          .depositCapital({ value: ethers.parseEther("100") });
        const cov = ethers.parseEther("10");
        await reefBond
          .connect(operator1)
          .createPolicy(loc, cov, 365, { value: proratedPremium(cov, 365n) });
        await oracle.connect(submitter).submitReading(loc, dhw(9), 200);
        await reefBond.connect(operator1).checkAndPayout(0n);
        expect(await reefBond.isInCooldown(0n)).to.be.true;
      });

      it("getCurrentDHW returns freshness correctly", async function () {
        const { ethers } = await network.connect();
        const [owner, submitter, operator1] = await ethers.getSigners();
        const loc = ethers.keccak256(ethers.toUtf8Bytes("Bar Reef"));
        const oracle = await ethers.deployContract("SSTOracle", [
          submitter.address,
        ]);
        const reefBond = await ethers.deployContract("ReefBond", [
          await oracle.getAddress(),
        ]);
        await reefBond
          .connect(owner)
          .depositCapital({ value: ethers.parseEther("100") });
        const cov = ethers.parseEther("10");
        await reefBond
          .connect(operator1)
          .createPolicy(loc, cov, 365, { value: proratedPremium(cov, 365n) });
        await oracle.connect(submitter).submitReading(loc, dhw(6), 120);
        const [d, , fresh] = await reefBond.getCurrentDHW(0n);
        expect(d).to.equal(dhw(6));
        expect(fresh).to.be.true;
      });
    });

    describe("Admin", function () {
      it("should allow owner to update oracle", async function () {
        const { owner, reefBond, oracle } = await deployAll();
        const addr = await oracle.getAddress();
        await reefBond.connect(owner).setOracle(addr);
        expect(await reefBond.oracle()).to.equal(addr);
      });

      it("should prevent non-owners from updating oracle", async function () {
        const { stranger, reefBond, oracle } = await deployAll();
        await expect(
          reefBond.connect(stranger).setOracle(await oracle.getAddress())
        ).to.be.revertedWith("ReefBond: not owner");
      });
    });
  });
});
