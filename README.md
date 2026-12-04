# WarOfLordsArena

Smart contract of War of Lords, a real-time strategy game on the DogeOS **testnet** (test DOGE only).

- Contract in scope: `contracts/WarOfLordsArena.sol` (Solidity 0.8.24, no external imports)
- Deployed on DogeOS testnet: `0x39D7D87099CD64b56517A16D7072e55a11B1f648`
- Tests: `npm install && npm test`

## How it works
- Players buy tickets in four price tiers (10 / 20 / 50 / 100 DOGE). Tickets are non-refundable.
- On purchase 30% of each ticket goes to the `bank` address and 70% to the prize pool of that tier.
- A match has 10 players. Only the `oracle` (game server) can start or finish a room. An unfinished room can be cancelled by the oracle, or by anybody after 7 days.
- Fixed prizes: 1st = 3x, 2nd = 2x, 3rd = 1x, best attacker = 1x the ticket price. Winners claim them.
- Owner and bank changes are two-step; ticket sales can be paused.

## Trust assumptions
The match result is computed off-chain by the game server, which is trusted to report it.
