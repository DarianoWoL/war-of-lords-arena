// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * War of Lords Arena v3 - fixed-prize tournament tickets (DogeOS).
 *
 * Money flow (all amounts are native DOGE):
 *   1. A player buys any number of tickets of a price tier directly from his wallet.
 *      30% of the price goes IMMEDIATELY to the `bank` wallet (the game's earnings), 70% goes to the
 *      prize pool of that tier. Tickets are not refundable and never expire.
 *   2. Before looking for a match a player confirms it from his own wallet (`setReady`, valid READY_TIME,
 *      good for one match). When 10 such players are matched, the server (`oracle`) registers the room
 *      (`startRoom`): the contract
 *      consumes one ticket of that tier from each of the 10 players and reserves the FIXED prizes from the
 *      tier's pool. Prizes are not a share of "this room's money": they are a fixed table per tier
 *      (1st 3x, 2nd 2x, 3rd 1x, best aggressor 1x the ticket price) and the sum is exactly what the
 *      10 consumed tickets put into the pool (7x price).
 *   3. After the round the server reports the winners (`finishRoom`). The contract pays ONLY the fixed
 *      amounts and ONLY to players registered in that room; each room can be finished once.
 *      Winners withdraw with `claim()`.
 *   4. A room that is never finished is cancelled by the oracle, or by anybody after ROOM_TIMEOUT: tickets
 *      are given back to the players and the reservation returns to the pool.
 *
 * What the oracle (game server key) can NOT do: choose prize amounts, pay anybody outside a registered
 * room, use the ticket of a player who did not confirm with setReady, touch the bank or players' claimable
 * balance. It IS trusted to report the match result: with a stolen oracle key the winners of a room could
 * be chosen wrongly among its 10 players.
 */
contract WarOfLordsArena {
    // ------------------------------------------------------------------ constants
    uint256 public constant ROOM_SIZE = 10;
    uint256 public constant BANK_BPS = 3000; // 30% of every ticket -> bank wallet
    uint256 public constant FIRST_BPS = 3000; // of (price * ROOM_SIZE)
    uint256 public constant SECOND_BPS = 2000;
    uint256 public constant THIRD_BPS = 1000;
    uint256 public constant AGGRESSOR_BPS = 1000;
    uint256 public constant ROOM_TIMEOUT = 7 days; // unfinished room can be cancelled by anybody after this
    uint256 public constant READY_TIME = 3 hours; // how long a player's confirmation for a match is valid

    // ------------------------------------------------------------------ access
    address public owner;
    address public pendingOwner;
    address public oracle;
    address public bank;
    address public pendingBank;
    bool public paused; // blocks buying tickets and starting rooms; claims and refunds always work

    uint256 private _lock = 1;

    event OracleChanged(address indexed oracle);
    event OwnershipProposed(address indexed newOwner);
    event OwnershipTransferred(address indexed newOwner);
    event BankProposed(address indexed newBank);
    event BankChanged(address indexed newBank);
    event Paused(bool paused);

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }
    modifier onlyOracle() {
        require(msg.sender == oracle, "not oracle");
        _;
    }
    modifier nonReentrant() {
        require(_lock == 1, "reentrancy");
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address _oracle, address _bank) {
        require(_oracle != address(0) && _bank != address(0), "zero address");
        owner = msg.sender;
        oracle = _oracle;
        bank = _bank;
    }

    function setOracle(address _oracle) external onlyOwner {
        require(_oracle != address(0), "oracle=0");
        oracle = _oracle;
        emit OracleChanged(_oracle);
    }

    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit Paused(p);
    }

    /// Two-step: the new owner must accept, so a typo can not lock the contract.
    function proposeOwner(address newOwner) external onlyOwner {
        require(newOwner != address(0), "owner=0");
        pendingOwner = newOwner;
        emit OwnershipProposed(newOwner);
    }

    function acceptOwnership() external {
        require(msg.sender == pendingOwner, "not pending owner");
        owner = pendingOwner;
        pendingOwner = address(0);
        emit OwnershipTransferred(owner);
    }

    /// Two-step too: the new bank wallet must confirm it is reachable before it receives money.
    function proposeBank(address newBank) external onlyOwner {
        require(newBank != address(0), "bank=0");
        pendingBank = newBank;
        emit BankProposed(newBank);
    }

    function acceptBank() external {
        require(msg.sender == pendingBank, "not pending bank");
        bank = pendingBank;
        pendingBank = address(0);
        emit BankChanged(bank);
    }

    // ------------------------------------------------------------------ tiers
    struct Tier {
        uint256 price; // wei per ticket
        bool active; // can be bought; old tickets stay valid when switched off
    }

    uint8 public tierCount;
    mapping(uint8 => Tier) public tiers;
    mapping(uint8 => uint256) public pool; // prize pool of each tier (isolated: a tier can never pay from another)

    event TierAdded(uint8 indexed tier, uint256 price);
    event TierActive(uint8 indexed tier, bool active);

    /// Prices are immutable once added (so the pool accounting of existing tickets always holds).
    function addTier(uint256 price) external onlyOwner returns (uint8 id) {
        require(price >= 10000 && price % 10000 == 0 && tierCount < 20, "bad tier");
        id = ++tierCount;
        tiers[id] = Tier(price, true);
        emit TierAdded(id, price);
    }

    function setTierActive(uint8 tier, bool active) external onlyOwner {
        require(tiers[tier].price > 0, "no tier");
        tiers[tier].active = active;
        emit TierActive(tier, active);
    }

    function prizeAmounts(uint8 tier)
        public
        view
        returns (uint256 first, uint256 second, uint256 third, uint256 aggressor)
    {
        uint256 base = tiers[tier].price * ROOM_SIZE;
        first = (base * FIRST_BPS) / 10000;
        second = (base * SECOND_BPS) / 10000;
        third = (base * THIRD_BPS) / 10000;
        aggressor = (base * AGGRESSOR_BPS) / 10000;
    }

    // ------------------------------------------------------------------ tickets
    mapping(address => mapping(uint8 => uint256)) public tickets; // player => tier => unused tickets
    mapping(address => uint256) public ticketsBought;
    uint256 public totalToBank;
    mapping(uint8 => uint256) public unusedTickets; // tickets of a tier not yet used in a room
    mapping(address => mapping(uint8 => uint256)) public readyUntil; // player => tier => confirmation expiry

    event PlayerReady(address indexed player, uint8 indexed tier, uint256 until);
    event SurplusWithdrawn(uint8 indexed tier, uint256 amount);
    event TicketsPurchased(address indexed buyer, uint8 indexed tier, uint256 quantity, uint256 paid, uint256 toBank);

    function buyTickets(uint8 tier, uint256 quantity) external payable nonReentrant {
        require(!paused, "paused");
        Tier memory t = tiers[tier];
        require(t.active, "tier not available");
        require(quantity > 0 && quantity <= 100, "bad quantity");
        require(msg.value == t.price * quantity, "wrong amount");
        uint256 toBank = (msg.value * BANK_BPS) / 10000;
        pool[tier] += msg.value - toBank;
        tickets[msg.sender][tier] += quantity;
        ticketsBought[msg.sender] += quantity;
        unusedTickets[tier] += quantity;
        totalToBank += toBank;
        emit TicketsPurchased(msg.sender, tier, quantity, msg.value, toBank);
        // A bank wallet that can not receive must not stop ticket sales: its share then waits in claimable.
        (bool ok,) = bank.call{value: toBank}("");
        if (!ok) claimable[bank] += toBank;
    }

    /// "I want to play a match of this tier now." Without it the oracle can not use the caller's ticket.
    function setReady(uint8 tier) external nonReentrant {
        require(tickets[msg.sender][tier] > 0, "player has no ticket");
        uint256 until = block.timestamp + READY_TIME;
        readyUntil[msg.sender][tier] = until;
        emit PlayerReady(msg.sender, tier, until);
    }

    /// Takes the confirmation back (for a player who stopped looking for a match).
    function cancelReady(uint8 tier) external nonReentrant {
        readyUntil[msg.sender][tier] = 0;
        emit PlayerReady(msg.sender, tier, 0);
    }

    // ------------------------------------------------------------------ rooms
    enum RoomStatus {
        None,
        Started,
        Finished,
        Cancelled
    }

    struct Room {
        RoomStatus status;
        uint8 tier;
        uint64 startedAt;
        uint256 reserved; // prizes reserved from the tier pool
    }

    mapping(bytes32 => Room) public rooms;
    mapping(bytes32 => mapping(address => bool)) public inRoom;

    mapping(address => uint256) public claimable;
    mapping(address => uint256) public totalWon;
    mapping(address => uint256) public winCount; // first places

    event RoomStarted(bytes32 indexed roomId, uint8 indexed tier, address[] players);
    event RoomFinished(bytes32 indexed roomId, address first, address second, address third, address aggressor);
    event RoomCancelled(bytes32 indexed roomId);
    event PrizeCredited(bytes32 indexed roomId, address indexed winner, uint256 amount);
    event PrizeClaimed(address indexed winner, uint256 amount);
    event PoolFunded(address indexed from, uint8 indexed tier, uint256 amount);

    /// Optional top-up of a tier's pool (the owner can seed a safety buffer).
    function fundTier(uint8 tier) external payable nonReentrant {
        require(tiers[tier].price > 0 && msg.value > 0, "bad fund");
        pool[tier] += msg.value;
        emit PoolFunded(msg.sender, tier, msg.value);
    }

    /// Moves to the bank only what the pool holds above the share of all unused tickets (top-ups, extras),
    /// so such money is not locked forever. The players' part of the pool can not be taken.
    function withdrawSurplus(uint8 tier) external onlyOwner nonReentrant {
        uint256 price = tiers[tier].price;
        uint256 owed = unusedTickets[tier] * (price - (price * BANK_BPS) / 10000);
        require(pool[tier] > owed, "no surplus");
        uint256 amount = pool[tier] - owed;
        pool[tier] = owed;
        claimable[bank] += amount;
        emit SurplusWithdrawn(tier, amount);
    }

    /// Registers a matched room: consumes one ticket from each of the ROOM_SIZE distinct players
    /// and reserves the fixed prizes from the tier pool.
    function startRoom(bytes32 roomId, uint8 tier, address[] calldata players) external onlyOracle nonReentrant {
        require(!paused, "paused");
        require(rooms[roomId].status == RoomStatus.None, "room exists");
        require(tiers[tier].price > 0, "no tier");
        require(players.length == ROOM_SIZE, "need 10 players");
        for (uint256 i = 0; i < players.length; i++) {
            address p = players[i];
            require(p != address(0) && !inRoom[roomId][p], "bad or duplicate player");
            require(tickets[p][tier] > 0, "player has no ticket");
            require(readyUntil[p][tier] >= block.timestamp, "player not ready");
            readyUntil[p][tier] = 0; // one confirmation = one match
            tickets[p][tier] -= 1;
            inRoom[roomId][p] = true;
        }
        (uint256 a, uint256 b, uint256 c, uint256 d) = prizeAmounts(tier);
        uint256 total = a + b + c + d;
        require(pool[tier] >= total, "pool too small");
        pool[tier] -= total;
        unusedTickets[tier] -= ROOM_SIZE;
        rooms[roomId] = Room(RoomStatus.Started, tier, uint64(block.timestamp), total);
        emit RoomStarted(roomId, tier, players);
    }

    /// Pays the fixed prizes. Podium places must be three different players of the room; the best
    /// aggressor may be the same player as one of them (prizes add up).
    function finishRoom(bytes32 roomId, address first, address second, address third, address aggressor)
        external
        onlyOracle
        nonReentrant
    {
        Room storage r = rooms[roomId];
        require(r.status == RoomStatus.Started, "room not running");
        // Finishing and the public cancel never overlap in time, so a result can not be front-run by a cancel.
        require(block.timestamp < uint256(r.startedAt) + ROOM_TIMEOUT, "too late");
        require(first != second && first != third && second != third, "podium must differ");
        require(
            inRoom[roomId][first] && inRoom[roomId][second] && inRoom[roomId][third] && inRoom[roomId][aggressor],
            "not in room"
        );
        r.status = RoomStatus.Finished;
        (uint256 a, uint256 b, uint256 c, uint256 d) = prizeAmounts(r.tier);
        _credit(roomId, first, a);
        _credit(roomId, second, b);
        _credit(roomId, third, c);
        _credit(roomId, aggressor, d);
        winCount[first] += 1;
        uint256 dust = r.reserved - (a + b + c + d);
        if (dust > 0) pool[r.tier] += dust;
        emit RoomFinished(roomId, first, second, third, aggressor);
    }

    function _credit(bytes32 roomId, address to, uint256 amount) private {
        claimable[to] += amount;
        totalWon[to] += amount;
        emit PrizeCredited(roomId, to, amount);
    }

    /// Room that can not be finished: the players get their tickets back, the reservation returns to the pool.
    function cancelRoom(bytes32 roomId, address[] calldata players) external nonReentrant {
        Room storage r = rooms[roomId];
        require(r.status == RoomStatus.Started, "room not running");
        require(msg.sender == oracle || block.timestamp >= uint256(r.startedAt) + ROOM_TIMEOUT, "too early");
        require(players.length == ROOM_SIZE, "need 10 players");
        r.status = RoomStatus.Cancelled;
        for (uint256 i = 0; i < players.length; i++) {
            address p = players[i];
            require(inRoom[roomId][p], "not in room");
            inRoom[roomId][p] = false; // also rejects duplicates in the list
            tickets[p][r.tier] += 1;
        }
        pool[r.tier] += r.reserved;
        unusedTickets[r.tier] += ROOM_SIZE;
        emit RoomCancelled(roomId);
    }

    // ------------------------------------------------------------------ claims
    function claim() external nonReentrant {
        _claim(msg.sender);
    }

    /// Same, but paid to another address (for a winner whose own wallet can not receive).
    function claimTo(address to) external nonReentrant {
        require(to != address(0) && to != address(this), "bad address");
        _claim(to);
    }

    function _claim(address to) private {
        uint256 amount = claimable[msg.sender];
        require(amount > 0, "nothing to claim");
        claimable[msg.sender] = 0;
        _send(to, amount);
        emit PrizeClaimed(msg.sender, amount);
    }

    function _send(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount}("");
        require(ok, "transfer failed");
    }
}
