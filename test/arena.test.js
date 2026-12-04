const { expect } = require('chai');
const { ethers } = require('hardhat');
const { time } = require('@nomicfoundation/hardhat-network-helpers');

const E = (n) => ethers.parseEther(String(n));
const rid = (s) => ethers.id(s);

describe('WarOfLordsArena v3', () => {
  let arena, owner, oracle, bank, players, stranger;
  const PRICES = [10, 20, 50, 100];

  beforeEach(async () => {
    const s = await ethers.getSigners();
    [owner, oracle, bank, stranger] = s;
    players = s.slice(4, 16); // 12 players
    arena = await (await ethers.getContractFactory('WarOfLordsArena')).deploy(oracle.address, bank.address);
    for (const p of PRICES) await arena.addTier(E(p));
  });

  const buy = (who, tier, qty, price) => arena.connect(who).buyTickets(tier, qty, { value: E(price * qty) });
  const ready = async (tier, n = 10) => { for (let i = 0; i < n; i++) await arena.connect(players[i]).setReady(tier); };
  async function fillRoom(tier, price, n = 10) {
    for (let i = 0; i < n; i++) { await buy(players[i], tier, 1, price); await arena.connect(players[i]).setReady(tier); }
    return players.slice(0, n).map((p) => p.address);
  }

  describe('tickets', () => {
    it('sends 30% to the bank at once and 70% to the pool of that tier', async () => {
      const before = await ethers.provider.getBalance(bank.address);
      await buy(players[0], 3, 2, 50);
      expect((await ethers.provider.getBalance(bank.address)) - before).to.equal(E(30)); // 30% of 100
      expect(await arena.pool(3)).to.equal(E(70));
      expect(await arena.pool(1)).to.equal(0);
      expect(await arena.tickets(players[0].address, 3)).to.equal(2);
      expect(await ethers.provider.getBalance(await arena.getAddress())).to.equal(E(70));
    });
    it('has no limit of tickets per player or per time and rejects wrong amounts / tiers', async () => {
      for (let i = 0; i < 5; i++) await buy(players[0], 1, 1, 10);
      expect(await arena.ticketsBought(players[0].address)).to.equal(5);
      await expect(arena.connect(players[0]).buyTickets(1, 1, { value: E(9) })).to.be.revertedWith('wrong amount');
      await expect(arena.connect(players[0]).buyTickets(9, 1, { value: E(10) })).to.be.revertedWith('tier not available');
      await expect(arena.connect(players[0]).buyTickets(1, 0, { value: 0 })).to.be.revertedWith('bad quantity');
    });
    it('switched-off tier cannot be bought but old tickets stay valid', async () => {
      await buy(players[0], 1, 1, 10);
      await arena.setTierActive(1, false);
      await expect(buy(players[1], 1, 1, 10)).to.be.revertedWith('tier not available');
      expect(await arena.tickets(players[0].address, 1)).to.equal(1);
    });
    it('only the owner manages tiers; paused stops buying', async () => {
      await expect(arena.connect(stranger).addTier(E(5))).to.be.revertedWith('not owner');
      await arena.setPaused(true);
      await expect(buy(players[0], 1, 1, 10)).to.be.revertedWith('paused');
    });
    it('plain transfers to the contract are rejected', async () => {
      await expect(stranger.sendTransaction({ to: await arena.getAddress(), value: 1 })).to.be.reverted;
    });
  });

  describe('rooms', () => {
    it('fixed prize table is 30/20/10/10 of price*10 and sums to what 10 tickets put in the pool', async () => {
      const [a, b, c, d] = await arena.prizeAmounts(3);
      expect([a, b, c, d]).to.deep.equal([E(150), E(100), E(50), E(50)]);
      await fillRoom(3, 50);
      expect(await arena.pool(3)).to.equal(E(350)); // 10 tickets * 35
      await arena.connect(oracle).startRoom(rid('r1'), 3, players.slice(0, 10).map((p) => p.address));
      expect(await arena.pool(3)).to.equal(0); // 350 reserved = 150+100+50+50
    });
    it('start consumes one ticket of each player and needs 10 distinct ticket holders', async () => {
      const addrs = await fillRoom(1, 10);
      await expect(arena.connect(stranger).startRoom(rid('x'), 1, addrs)).to.be.revertedWith('not oracle');
      await expect(arena.connect(oracle).startRoom(rid('x'), 1, addrs.slice(0, 9))).to.be.revertedWith('need 10 players');
      const dup = [...addrs.slice(0, 9), addrs[0]];
      await expect(arena.connect(oracle).startRoom(rid('x'), 1, dup)).to.be.revertedWith('bad or duplicate player');
      const noTicket = [...addrs.slice(0, 9), players[11].address];
      await expect(arena.connect(oracle).startRoom(rid('x'), 1, noTicket)).to.be.revertedWith('player has no ticket');
      await expect(arena.connect(oracle).startRoom(rid('x'), 2, addrs)).to.be.revertedWith('player has no ticket'); // wrong tier
      await arena.connect(oracle).startRoom(rid('x'), 1, addrs);
      expect(await arena.tickets(addrs[0], 1)).to.equal(0);
      await expect(arena.connect(oracle).startRoom(rid('x'), 1, addrs)).to.be.revertedWith('room exists');
    });
    it('finishRoom pays only the fixed amounts, the aggressor bonus stacks, claim pays out', async () => {
      const addrs = await fillRoom(2, 20);
      await arena.connect(oracle).startRoom(rid('r'), 2, addrs);
      await arena.connect(oracle).finishRoom(rid('r'), addrs[3], addrs[1], addrs[7], addrs[3]);
      expect(await arena.claimable(addrs[3])).to.equal(E(60 + 20)); // 30% of 200 + 10% of 200
      expect(await arena.claimable(addrs[1])).to.equal(E(40));
      expect(await arena.claimable(addrs[7])).to.equal(E(20));
      expect(await arena.winCount(addrs[3])).to.equal(1);
      const before = await ethers.provider.getBalance(addrs[1]);
      const tx = await arena.connect(players[1]).claim();
      const rc = await tx.wait();
      expect((await ethers.provider.getBalance(addrs[1])) - before + rc.gasUsed * rc.gasPrice).to.equal(E(40));
      await expect(arena.connect(players[1]).claim()).to.be.revertedWith('nothing to claim');
      // contract keeps exactly what is still claimable
      const left = (await arena.claimable(addrs[3])) + (await arena.claimable(addrs[7]));
      expect(await ethers.provider.getBalance(await arena.getAddress())).to.equal(left);
    });
    it('rejects forged results: stranger, podium duplicates, players outside the room, second finish', async () => {
      const addrs = await fillRoom(1, 10);
      await arena.connect(oracle).startRoom(rid('r'), 1, addrs);
      await expect(arena.connect(stranger).finishRoom(rid('r'), addrs[0], addrs[1], addrs[2], addrs[3])).to.be.revertedWith('not oracle');
      await expect(arena.connect(oracle).finishRoom(rid('r'), addrs[0], addrs[0], addrs[2], addrs[3])).to.be.revertedWith('podium must differ');
      await expect(arena.connect(oracle).finishRoom(rid('r'), stranger.address, addrs[1], addrs[2], addrs[3])).to.be.revertedWith('not in room');
      await expect(arena.connect(oracle).finishRoom(rid('r'), addrs[0], addrs[1], addrs[2], stranger.address)).to.be.revertedWith('not in room');
      await expect(arena.connect(oracle).finishRoom(rid('nope'), addrs[0], addrs[1], addrs[2], addrs[3])).to.be.revertedWith('room not running');
      await arena.connect(oracle).finishRoom(rid('r'), addrs[0], addrs[1], addrs[2], addrs[3]);
      await expect(arena.connect(oracle).finishRoom(rid('r'), addrs[0], addrs[1], addrs[2], addrs[3])).to.be.revertedWith('room not running');
    });
    it('a tier can never pay from another tier (fabricated room cannot drain the pool)', async () => {
      await fillRoom(4, 100); // rich pool in tier 4
      for (let i = 0; i < 10; i++) await buy(players[i], 1, 1, 10);
      await ready(1);
      await arena.connect(oracle).startRoom(rid('a'), 1, players.slice(0, 10).map((p) => p.address));
      // second tier-1 room: players have no tickets left -> impossible to register
      await expect(arena.connect(oracle).startRoom(rid('b'), 1, players.slice(0, 10).map((p) => p.address))).to.be.revertedWith('player has no ticket');
      expect(await arena.pool(4)).to.equal(E(700));
    });
    it('cancelRoom by the oracle returns tickets and the reservation; anybody can after the timeout', async () => {
      const addrs = await fillRoom(1, 10);
      await arena.connect(oracle).startRoom(rid('c'), 1, addrs);
      await expect(arena.connect(stranger).cancelRoom(rid('c'), addrs)).to.be.revertedWith('too early');
      await arena.connect(oracle).cancelRoom(rid('c'), addrs);
      expect(await arena.tickets(addrs[0], 1)).to.equal(1);
      expect(await arena.pool(1)).to.equal(E(70));
      await expect(arena.connect(oracle).cancelRoom(rid('c'), addrs)).to.be.revertedWith('room not running');
      // timeout path (returned tickets need a new confirmation)
      await ready(1);
      await arena.connect(oracle).startRoom(rid('d'), 1, addrs);
      await time.increase(7 * 24 * 3600 + 1);
      await arena.connect(stranger).cancelRoom(rid('d'), addrs);
      expect(await arena.tickets(addrs[5], 1)).to.equal(1);
    });
    it('a result can not be reported after the timeout, so a public cancel never races with it', async () => {
      const addrs = await fillRoom(1, 10);
      await arena.connect(oracle).startRoom(rid('late'), 1, addrs);
      await time.increase(7 * 24 * 3600);
      await expect(arena.connect(oracle).finishRoom(rid('late'), addrs[0], addrs[1], addrs[2], addrs[3])).to.be.revertedWith('too late');
      await arena.connect(stranger).cancelRoom(rid('late'), addrs);
      expect(await arena.tickets(addrs[0], 1)).to.equal(1);
    });
    it('cancelRoom rejects lists with duplicates or outsiders', async () => {
      const addrs = await fillRoom(1, 10);
      await arena.connect(oracle).startRoom(rid('c'), 1, addrs);
      await expect(arena.connect(oracle).cancelRoom(rid('c'), [...addrs.slice(0, 9), addrs[0]])).to.be.revertedWith('not in room');
      await expect(arena.connect(oracle).cancelRoom(rid('c'), [...addrs.slice(0, 9), stranger.address])).to.be.revertedWith('not in room');
    });
    it('conservation: contract balance = pools + claimable after a mixed history', async () => {
      const addrs = await fillRoom(2, 20);
      await buy(players[11], 3, 1, 50);
      await arena.fundTier(1, { value: E(5) });
      await arena.connect(oracle).startRoom(rid('m'), 2, addrs);
      await arena.connect(oracle).finishRoom(rid('m'), addrs[0], addrs[1], addrs[2], addrs[3]);
      let claim = 0n;
      for (const a of addrs) claim += await arena.claimable(a);
      let pools = 0n;
      for (const t of [1, 2, 3, 4]) pools += await arena.pool(t);
      expect(await ethers.provider.getBalance(await arena.getAddress())).to.equal(pools + claim);
    });
  });

  describe('player consent', () => {
    it('the oracle can not use a ticket without setReady, after it expired or after cancelReady', async () => {
      for (let i = 0; i < 10; i++) await buy(players[i], 1, 1, 10);
      const addrs = players.slice(0, 10).map((p) => p.address);
      const start = () => arena.connect(oracle).startRoom(rid('s'), 1, addrs);
      await expect(start()).to.be.revertedWith('player not ready');
      await ready(1, 9);
      await expect(start()).to.be.revertedWith('player not ready');
      await arena.connect(players[9]).setReady(1);
      await time.increase(3 * 3600 + 1);
      await expect(start()).to.be.revertedWith('player not ready');
      await ready(1);
      await arena.connect(players[4]).cancelReady(1);
      await expect(start()).to.be.revertedWith('player not ready');
      await arena.connect(players[4]).setReady(1);
      await start();
      expect(await arena.readyUntil(addrs[0], 1)).to.equal(0);
    });
    it('one confirmation is good for one match only', async () => {
      for (let i = 0; i < 10; i++) await buy(players[i], 1, 2, 10);
      const addrs = players.slice(0, 10).map((p) => p.address);
      await ready(1);
      await arena.connect(oracle).startRoom(rid('one'), 1, addrs);
      await expect(arena.connect(oracle).startRoom(rid('two'), 1, addrs)).to.be.revertedWith('player not ready');
    });
    it('setReady needs a ticket', async () => {
      await expect(arena.connect(stranger).setReady(1)).to.be.revertedWith('player has no ticket');
    });
  });

  describe('payments that can not get stuck', () => {
    it('a bank that rejects money does not stop sales, its share waits and can be claimed elsewhere', async () => {
      const bad = await (await ethers.getContractFactory('RejectingWallet')).deploy();
      await arena.proposeBank(await bad.getAddress());
      await bad.run(await arena.getAddress(), arena.interface.encodeFunctionData('acceptBank'));
      await buy(players[0], 1, 1, 10);
      expect(await arena.claimable(await bad.getAddress())).to.equal(E(3));
      const before = await ethers.provider.getBalance(stranger.address);
      await bad.run(await arena.getAddress(), arena.interface.encodeFunctionData('claimTo', [stranger.address]));
      expect((await ethers.provider.getBalance(stranger.address)) - before).to.equal(E(3));
    });
    it('withdrawSurplus takes only what is above the share of unused tickets', async () => {
      await buy(players[0], 1, 3, 10);
      await expect(arena.withdrawSurplus(1)).to.be.revertedWith('no surplus');
      await arena.fundTier(1, { value: E(5) });
      await expect(arena.connect(stranger).withdrawSurplus(1)).to.be.revertedWith('not owner');
      await arena.withdrawSurplus(1);
      expect(await arena.pool(1)).to.equal(E(21));
      expect(await arena.claimable(bank.address)).to.equal(E(5));
    });
    it('surplus can not touch reserved prizes or the pool after a room', async () => {
      const addrs = await fillRoom(1, 10);
      await arena.connect(oracle).startRoom(rid('p'), 1, addrs);
      expect(await arena.unusedTickets(1)).to.equal(0);
      await expect(arena.withdrawSurplus(1)).to.be.revertedWith('no surplus');
      await arena.connect(oracle).cancelRoom(rid('p'), addrs);
      expect(await arena.unusedTickets(1)).to.equal(10);
      await expect(arena.withdrawSurplus(1)).to.be.revertedWith('no surplus');
    });
  });

  describe('ownership and bank', () => {
    it('owner and bank change in two steps; oracle rotates', async () => {
      await expect(arena.connect(stranger).proposeOwner(stranger.address)).to.be.revertedWith('not owner');
      await arena.proposeOwner(stranger.address);
      await expect(arena.connect(players[0]).acceptOwnership()).to.be.revertedWith('not pending owner');
      await arena.connect(stranger).acceptOwnership();
      expect(await arena.owner()).to.equal(stranger.address);
      await arena.connect(stranger).proposeBank(players[0].address);
      expect(await arena.bank()).to.equal(bank.address); // not yet
      await arena.connect(players[0]).acceptBank();
      const before = await ethers.provider.getBalance(players[0].address);
      await buy(players[1], 1, 1, 10);
      expect((await ethers.provider.getBalance(players[0].address)) - before).to.equal(E(3));
      await arena.connect(stranger).setOracle(players[2].address);
      await expect(arena.connect(oracle).startRoom(rid('z'), 1, [])).to.be.revertedWith('not oracle');
    });
  });
});
