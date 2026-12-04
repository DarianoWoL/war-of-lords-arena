# WarOfLordsArena

Smart contract of War of Lords, a real-time strategy game on the DogeOS **testnet** (test DOGE only).

- Contract in scope: `contracts/WarOfLordsArena.sol` (Solidity 0.8.24, no external imports)
- `contracts/test/RejectingWallet.sol` is a test helper, out of scope
- Tests: `npm install && npm test`

## How it works
- Players buy tickets in four price tiers (10 / 20 / 50 / 100 DOGE). Tickets are non-refundable.
- On purchase 30% of each ticket goes to the `bank` address and 70% to the prize pool of that tier.
- Before a match each player confirms from their own wallet (`setReady`, valid 3 hours, one match). The oracle cannot use a ticket without it.
- A match has 10 players. Only the `oracle` (game server) can start or finish a room. An unfinished room can be cancelled by the oracle, or by anybody after 7 days.
- Fixed prizes: 1st = 3x, 2nd = 2x, 3rd = 1x, best attacker = 1x the ticket price. Winners claim them.
- Owner and bank changes are two-step; ticket sales can be paused.

## Trust assumptions (accepted design)
- The match result is computed off-chain; the game server (oracle) is trusted to report the winners among the 10 players of a room.
- A result can only be reported within 7 days of the start; after that the room can only be cancelled (by anybody). Matches last at most 1 hour.
- The owner can pause ticket sales and new rooms; claims and cancellations keep working.
- `ticketsBought`, `totalToBank`, `totalWon` are statistics read by the off-chain app.
