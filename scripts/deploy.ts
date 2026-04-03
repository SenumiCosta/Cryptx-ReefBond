/**
 * deploy.ts
 * ---------
 * Hardhat deployment script for the ReefBond parametric insurance protocol.
 *
 * Deploys:
 *   1. SSTOracle   – satellite SST / DHW data oracle
 *   2. ReefBond    – main parametric insurance contract
 *
 * Usage:
 *   npx hardhat run scripts/deploy.ts --network <network>
 *
 * Environment variables:
 *   SUBMITTER_ADDRESS   – address authorised to push oracle readings
 *                         (defaults to the deployer if not set)
 *   INITIAL_CAPITAL_ETH – ETH to seed the liquidity pool on deployment
 *                         (default: "0")
 */

import { network } from "hardhat";

async function main(): Promise<void> {
  const { ethers } = await network.connect();

  const [deployer] = await ethers.getSigners();

  console.log("ReefBond Protocol — deployment");
  console.log("================================");
  console.log("Deployer        :", deployer.address);
  console.log(
    "Deployer balance:",
    ethers.formatEther(await ethers.provider.getBalance(deployer.address)),
    "ETH"
  );

  // -----------------------------------------------------------------------
  // 1.  SSTOracle
  // -----------------------------------------------------------------------
  const submitterAddress = process.env["SUBMITTER_ADDRESS"] ?? deployer.address;
  console.log("\nDeploying SSTOracle...");
  console.log("  Submitter:", submitterAddress);

  const oracle = await ethers.deployContract("SSTOracle", [submitterAddress]);
  await oracle.waitForDeployment();
  const oracleAddress = await oracle.getAddress();
  console.log("  SSTOracle deployed at:", oracleAddress);

  // -----------------------------------------------------------------------
  // 2.  ReefBond
  // -----------------------------------------------------------------------
  console.log("\nDeploying ReefBond...");
  const reefBond = await ethers.deployContract("ReefBond", [oracleAddress]);
  await reefBond.waitForDeployment();
  const reefBondAddress = await reefBond.getAddress();
  console.log("  ReefBond deployed at:", reefBondAddress);

  // -----------------------------------------------------------------------
  // 3.  Optional: seed the liquidity pool
  // -----------------------------------------------------------------------
  const seedCapitalEth = process.env["INITIAL_CAPITAL_ETH"] ?? "0";
  if (parseFloat(seedCapitalEth) > 0) {
    console.log("\nSeeding liquidity pool with", seedCapitalEth, "ETH...");
    const tx = await reefBond.depositCapital({
      value: ethers.parseEther(seedCapitalEth),
    });
    await tx.wait();
    console.log(
      "  Pool balance:",
      ethers.formatEther(await reefBond.poolBalance()),
      "ETH"
    );
  }

  // -----------------------------------------------------------------------
  // Summary
  // -----------------------------------------------------------------------
  console.log("\n========= Deployment summary =========");
  console.log("SSTOracle  :", oracleAddress);
  console.log("ReefBond   :", reefBondAddress);
  console.log("======================================\n");
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
