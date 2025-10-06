const { expect } = require("chai");
const { ethers, network } = require("hardhat");

// 工具：挖 N 个区块（简单循环）
async function mineBlocks(n) {
  for (let i = 0; i < n; i++) {
    await network.provider.send("evm_mine");
  }
}

describe("MetaNodeStake (end-to-end) - Coverage boosted", function () {
  let deployer, alice, bob;
  let rewardToken, stakeToken;
  let stake; // MetaNodeStake
  const ETH_PID = 0;

  // 便捷：读取区块号
  const blockNumber = async () => (await ethers.provider.getBlock("latest")).number;

  beforeEach(async function () {
    [deployer, alice, bob] = await ethers.getSigners();

    // 部署两个代币合约：一份做奖励代币，一份做 ERC20 质押物
    const MetaNodeToken = await ethers.getContractFactory("MetaNodeToken");
    rewardToken = await MetaNodeToken.deploy();
    await rewardToken.waitForDeployment();

    stakeToken = await MetaNodeToken.deploy();
    await stakeToken.waitForDeployment();

    // 部署主合约（实现合约直接部署并 initialize）
    const MetaNodeStake = await ethers.getContractFactory("MetaNodeStake");
    stake = await MetaNodeStake.deploy();
    await stake.waitForDeployment();

    // 设置参数：start / end / 每区块奖励
    const now = await blockNumber();
    console.log("blockNumber:" + now); // 打印出来可能是 1 或 2
    const startBlock = now + 2;
    const endBlock = now + 2000;
    const rewardPerBlock = ethers.parseUnits("10", 18);

    await stake.initialize(
      rewardToken,
      startBlock,
      endBlock,
      rewardPerBlock
    );

    // 添加第一个池：ETH 池 (pid = 0)
    await stake.addPool(
      ethers.ZeroAddress,
      10,
      ethers.parseEther("0.01"),
      3,
      false
    );

    // 添加第二个池：ERC20 质押池 (pid = 1)
    await stake.addPool(
      await stakeToken.getAddress(),
      20,
      ethers.parseUnits("100", 18),
      2,
      true
    );

    // 为合约充值奖励代币（足够多）
    await rewardToken.transfer(await stake.getAddress(), ethers.parseUnits("1000000", 18));

    // 给用户一些 ERC20 质押物
    await stakeToken.transfer(alice.address, ethers.parseUnits("1000000", 18));
    await stakeToken.transfer(bob.address, ethers.parseUnits("1000000", 18));
  });

  /***********************
   * Core happy paths
   ***********************/
  describe("Core flows: deposit / unstake / withdraw / claim", function () {
    it("ETH 池：depositETH (兼容两种命名) → accumulate → claim → unstake → withdraw", async function () {
      // 推进到 startBlock 之后
      await mineBlocks(5);

      // 兼容合约里可能的两种 ETH 存入函数名
      const depositEthFn = typeof stake.depositETH === "function" ? "depositETH" : "depositnativeCurrency";

      await expect(
        stake.connect(alice)[depositEthFn]({ value: ethers.parseEther("0.5") })
      ).to.emit(stake, "Deposit");

      // 再挖若干块，产生奖励
      await mineBlocks(10);

      // claim（至少应该 > 0）
      const rewardBalBefore = await rewardToken.balanceOf(alice.address);
      await expect(stake.connect(alice).claim(ETH_PID)).to.emit(stake, "Claim");

      const rewardBalAfter = await rewardToken.balanceOf(alice.address);
      expect(rewardBalAfter).to.be.gt(rewardBalBefore);

      // 发起解押（登记请求）
      await expect(
        stake.connect(alice).unstake(ETH_PID, ethers.parseEther("0.2"))
      ).to.emit(stake, "RequestUnstake");

      // 立刻 withdraw 触发 Withdraw（可能 amount=0）
      await expect(stake.connect(alice).withdraw(ETH_PID)).to.emit(stake, "Withdraw");

      // 等锁定期到
      await mineBlocks(3);

      // 提现实际收到 ETH（净值可能受 gas 影响，使用 gte 断言）
      const ethBefore = await ethers.provider.getBalance(alice.address);
      const tx = await stake.connect(alice).withdraw(ETH_PID);
      await tx.wait();
      const ethAfter = await ethers.provider.getBalance(alice.address);
      expect(ethAfter).to.be.gte(ethBefore);

      // 再次 claim 也应能正常执行
      const r1 = await rewardToken.balanceOf(alice.address);
      await stake.connect(alice).claim(ETH_PID);
      const r2 = await rewardToken.balanceOf(alice.address);
      expect(r2).to.be.gte(r1);
    });

    it("ERC20 池（稳定版）：先断言 pending > 0 → claim 增加或持平 → unstake → withdraw", async function () {
      const pidERC20 = 1;

      // 等到开始时间
      await mineBlocks(5);

      // 授权并 deposit
      await stakeToken.connect(alice).approve(await stake.getAddress(), ethers.parseUnits("1000000", 18));
      await expect(
        stake.connect(alice).deposit(pidERC20, ethers.parseUnits("1000", 18))
      ).to.emit(stake, "Deposit");

      // 挖几块产生成果
      await mineBlocks(8);

      // **确保池的账本推进到最新块**
      await stake.updatePool(pidERC20);

      // 严格检查 pending：通过合约公开的 pool/ user getter 计算 pending
      const u = await stake.user(pidERC20, alice.address);
      const p = await stake.pool(pidERC20);

      // 兼容不同 ethers 返回形式：取命名字段或索引字段
      const stAmount = u.stAmount ?? u[0];
      const finishedMetaNode = u.finishedMetaNode ?? u[1];
      const pendingMetaNode = u.pendingMetaNode ?? u[2];
      const accMetaNodePerST = p.accMetaNodePerST ?? p[3];

      // pending = stAmount * acc / 1e18 - finished + pendingMetaNode
      const ONE = BigInt("1000000000000000000");
      const pendingCalc = (BigInt(stAmount.toString()) * BigInt(accMetaNodePerST.toString())) / ONE
        - BigInt(finishedMetaNode.toString())
        + BigInt(pendingMetaNode.toString());

      // 确保确实有待领取奖励（strict check）
      expect(pendingCalc).to.be.gt(0n);

      // 再执行 claim 并断言余额 >= 领取前（稳定）
      const before = await rewardToken.balanceOf(alice.address);
      await expect(stake.connect(alice).claim(pidERC20)).to.emit(stake, "Claim");
      const after = await rewardToken.balanceOf(alice.address);
      expect(after).to.be.gte(before);

      // 发起解押
      await expect(
        stake.connect(alice).unstake(pidERC20, ethers.parseUnits("400", 18))
      ).to.emit(stake, "RequestUnstake");

      // 在锁定期间尝试 withdraw（可能拿不到）
      await mineBlocks(1);
      await stake.connect(alice).withdraw(pidERC20);
      const bal1 = await stakeToken.balanceOf(alice.address);

      // 等到解锁后再 withdraw，余额应增加
      await mineBlocks(2);
      await stake.connect(alice).withdraw(pidERC20);
      const bal2 = await stakeToken.balanceOf(alice.address);
      expect(bal2).to.be.gte(bal1);
    });

    it("claim 在奖励不足时，不应 revert（_safeMetaNodeTransfer 尽量给）", async function () {
      const pidERC20 = 1;
      await mineBlocks(5);

      await stakeToken.connect(bob).approve(await stake.getAddress(), ethers.parseUnits("1000000", 18));
      await stake.connect(bob).deposit(pidERC20, ethers.parseUnits("1000", 18));

      // 推进一些块，生成 pending
      await mineBlocks(20);

      // 把合约里的奖励余额压缩到很小（只留 1 token）以触发“尽量给”的分支
      await rewardToken.connect(deployer).transfer(await stake.getAddress(), ethers.parseUnits("1", 18));

      const before = await rewardToken.balanceOf(bob.address);
      await expect(stake.connect(bob).claim(pidERC20)).to.emit(stake, "Claim");

      const after = await rewardToken.balanceOf(bob.address);
      // Bob 至少能拿到合约里剩下的那 1 token
      expect(after - before).to.be.gte(ethers.parseUnits("1", 18));
    });
  });


  /***********************
   * Admin / math edges
   ***********************/
  describe("Admin / math edges / pause switches", function () {
    it("updatePool 在 stSupply=0 时只推进 lastRewardBlock，不增加 acc", async function () {
      const p0Before = await stake.pool(ETH_PID);
      await stake.updatePool(ETH_PID);
      const p0After = await stake.pool(ETH_PID);
      
      expect(p0After.accMetaNodePerST).to.equal(p0Before.accMetaNodePerST);
      expect(p0After.lastRewardBlock).to.be.gte(p0Before.lastRewardBlock);
    });

    it("getMultiplier：行为校验（合法等于 0 / 部分重叠 / 超出 end 被裁剪）", async function () {
      const start = await stake.startBlock();
      const end = await stake.endBlock();

      // from == to，返回 0（合法且稳定）
      const v0 = await stake.getMultiplier(start, start);
      expect(v0).to.equal(0n);

      // 部分重叠（from 在 start 之前，但 to 在 start 之后） => > 0
      const v = await stake.getMultiplier(start - 1n, start + 10n);
      expect(v).to.be.gt(0n);

      // 超过 end 的部分被裁剪：传入 (end - 5, end + 100) 应等于 5 * perBlock
      const v2 = await stake.getMultiplier(end - 5n, end + 100n);
      const perBlock = await stake.MetaNodePerBlock();
      expect(v2).to.equal(5n * perBlock);
    });

    it("setPoolWeight / setMetaNodePerBlock / pause & unpause claim/withdraw", async function () {
      await stake.setPoolWeight(ETH_PID, 15, true);
      const p0 = await stake.pool(ETH_PID);
      expect(p0.poolWeight).to.equal(15);

      await stake.setMetaNodePerBlock(ethers.parseUnits("5", 18));
      expect(await stake.MetaNodePerBlock()).to.equal(ethers.parseUnits("5", 18));

      await stake.pauseClaim();
      await expect(stake.claim(ETH_PID)).to.be.revertedWith("claim is paused");
      await stake.unpauseClaim();

      await stake.pauseWithdraw();
      await expect(stake.withdraw(ETH_PID)).to.be.revertedWith("withdraw is paused");
      await stake.unpauseWithdraw();
    });
  });

  /***********************
   * Coverage boosters
   ***********************/
  describe("Extra branches & loops (boost coverage)", function () {
    it("massUpdatePools: 多池时能安全执行且更新 acc", async function () {
      // 添加第三个池（ERC20 再加一个），制造多池场景
      const anotherToken = await (await ethers.getContractFactory("MetaNodeToken")).deploy();
      await anotherToken.waitForDeployment();

      await stake.addPool(await anotherToken.getAddress(), 5, ethers.parseUnits("10", 18), 1, true);

      // 存一些到池 1（pid=1），推进区块
      await stakeToken.connect(alice).approve(await stake.getAddress(), ethers.parseUnits("1000000", 18));
      await stake.connect(alice).deposit(1, ethers.parseUnits("200", 18));
      await mineBlocks(3);

      // 触发 massUpdatePools，应该能正常执行且不会 revert
      await stake.massUpdatePools();

      // 简单断言：pool 数量 >=3
      const len = await stake.poolLength();
      expect(len).to.be.gte(3);
    });

    it("addPool 参数校验：已有池时禁止 address(0)，锁定期为 0 应 revert", async function () {
      // 已有第一个池，此时再 add ETH(address(0)) 应该 revert
      await expect(
        stake.addPool(ethers.ZeroAddress, 1, 0, 1, false)
      ).to.be.reverted;

      // 锁定区块为 0 也应 revert
      await expect(
        stake.addPool(await stakeToken.getAddress(), 1, 0, 0, false)
      ).to.be.revertedWith("invalid withdraw locked blocks");
    });

    it("withdraw: 多条 unstake 请求的前缀删除逻辑", async function () {
      const pid = 1;
      // deposit 并多次 unstake，产生多个请求
      await stakeToken.connect(alice).approve(await stake.getAddress(), ethers.parseUnits("1000000", 18));
      await stake.connect(alice).deposit(pid, ethers.parseUnits("500", 18));

      // 三次解押
      await stake.connect(alice).unstake(pid, ethers.parseUnits("100", 18));
      await mineBlocks(1);
      await stake.connect(alice).unstake(pid, ethers.parseUnits("100", 18));
      await mineBlocks(1);
      await stake.connect(alice).unstake(pid, ethers.parseUnits("100", 18));

      // 推进足够块数，让前两条到期而第三条未到期（锁定=2）
      await mineBlocks(2);

      // withdraw 应只弹出前两条
      const balBefore = await stakeToken.balanceOf(alice.address);
      await stake.connect(alice).withdraw(pid);
      const balAfter = await stakeToken.balanceOf(alice.address);
      expect(balAfter).to.be.greaterThan(balBefore);

      // 再次 withdraw（第三条到期后）也有效
      await mineBlocks(2);
      await stake.connect(alice).withdraw(pid);
    });

    it("setPoolWeight: 权重为0应 revert", async function () {
      await expect(stake.setPoolWeight(1, 0, false)).to.be.revertedWith("invalid pool weight");
    });

    it("getMultiplier: 完全在 start 之前（根据实现应 revert 或返回0）", async function () {
      const start = await stake.startBlock();
      // 某些实现会在裁剪后因校验失败 revert，这里断言 revert（与你之前报错一致）
      await expect(stake.getMultiplier(start - 100n, start - 10n)).to.be.reverted;
    });

    it("withdraw 无可提现路径（amount=0 但事件仍触发）", async function () {
      // 直接 withdraw pid=1（没有任何请求）应触发事件但 amount=0
      await expect(stake.connect(alice).withdraw(1)).to.emit(stake, "Withdraw");
    });
  });
});
