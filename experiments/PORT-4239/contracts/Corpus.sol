// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Original contracts for PORT-4239. Each one covers a language feature that Solidity developers use daily.

contract Counter {
    uint256 public count;
    address public immutable owner;

    constructor(uint256 start) {
        count = start;
        owner = msg.sender;
    }

    function increment() external {
        count++;
    }

    function add(uint256 amount) external returns (uint256) {
        count += amount;
        return count;
    }

    function subtract(uint256 amount) external {
        count -= amount;
    }
}

contract Points {
    event Moved(address indexed from, address indexed to, uint256 amount);
    error NotEnough(address holder, uint256 needed, uint256 available);

    string public name;
    mapping(address => uint256) public pointsOf;
    mapping(address => mapping(address => uint256)) public allowed;

    constructor(string memory label, uint256 supply) {
        name = label;
        pointsOf[msg.sender] = supply;
    }

    function move(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function allow(address spender, uint256 amount) external {
        allowed[msg.sender][spender] = amount;
    }

    function moveFor(address from, address to, uint256 amount) external {
        allowed[from][msg.sender] -= amount;
        _move(from, to, amount);
    }

    function _move(address from, address to, uint256 amount) private {
        uint256 available = pointsOf[from];
        if (available < amount) revert NotEnough(from, amount, available);
        unchecked {
            pointsOf[from] = available - amount;
        }
        pointsOf[to] += amount;
        emit Moved(from, to, amount);
    }
}

contract Notebook {
    struct Note {
        uint64 size;
        address author;
        string text;
    }
    event Written(uint256 indexed id, string text);

    Note[] private notes;

    function write(string calldata text) external returns (uint256 id) {
        require(bytes(text).length > 0, "empty note");
        id = notes.length;
        notes.push(Note(uint64(bytes(text).length), msg.sender, text));
        emit Written(id, text);
    }

    function read(uint256 id) external view returns (Note memory) {
        return notes[id];
    }

    function joined() external view returns (string memory all) {
        for (uint256 i = 0; i < notes.length; i++) all = string.concat(all, notes[i].text, ";");
    }
}

contract Arithmetic {
    function signedOps(int256 a, int256 b) external pure returns (int256, int256, int256, bool) {
        return (a / b, a % b, a >> 3, a < b);
    }

    function narrow(int8 a, int8 b) external pure returns (int8) {
        return a * b;
    }

    function modular(uint256 a, uint256 b, uint256 n) external pure returns (uint256, uint256) {
        return (addmod(a, b, n), mulmod(a, b, n));
    }

    function pow(uint256 base, uint256 exponent) external pure returns (uint256 r) {
        unchecked {
            r = base ** exponent;
        }
    }

    function digests(bytes calldata data) external pure returns (bytes32, bytes32) {
        return (keccak256(data), sha256(data));
    }

    function sorted(uint256[] memory xs) external pure returns (uint256[] memory) {
        for (uint256 i = 1; i < xs.length; i++) {
            uint256 x = xs[i];
            uint256 j = i;
            for (; j > 0 && xs[j - 1] > x; j--) xs[j] = xs[j - 1];
            xs[j] = x;
        }
        return xs;
    }
}

interface ICounter {
    function count() external view returns (uint256);
    function add(uint256 amount) external returns (uint256);
    function subtract(uint256 amount) external;
}

contract CounterLogic {
    uint256 public value;
    address public lastCaller;

    function set(uint256 v) external {
        value = v;
        lastCaller = msg.sender;
    }

    function setThenFail(uint256 v) external {
        value = v;
        revert("after write");
    }
}

contract Caller {
    uint256 public value;
    address public lastCaller;

    function peek(ICounter target) external view returns (uint256) {
        return target.count() + 1;
    }

    function addTwice(ICounter target, uint256 amount) external returns (uint256) {
        target.add(amount);
        return target.add(amount);
    }

    function trySubtract(ICounter target, uint256 amount) external returns (string memory) {
        try target.subtract(amount) {
            return "ok";
        } catch Panic(uint256 code) {
            return code == 0x11 ? "underflow" : "panic";
        } catch {
            return "other";
        }
    }

    function survivesFailure(CounterLogic target, uint256 v) external returns (string memory reason) {
        try target.setThenFail(v) {} catch Error(string memory why) {
            reason = why;
        }
    }

    function delegateSet(address logic, uint256 v) external {
        (bool ok, ) = logic.delegatecall(abi.encodeCall(CounterLogic.set, (v)));
        require(ok, "delegate failed");
    }
}

contract Vault {
    mapping(address => uint256) public deposits;
    bool transient locked;

    modifier guarded() {
        require(!locked, "locked");
        locked = true;
        _;
        locked = false;
    }

    function deposit() external payable guarded {
        deposits[msg.sender] += msg.value;
    }

    function holdings() external view returns (uint256) {
        return address(this).balance;
    }

    function withdraw(uint256 amount) external guarded {
        deposits[msg.sender] -= amount;
        (bool ok, ) = msg.sender.call{value: amount}("");
        require(ok, "send failed");
    }
}

contract Factory {
    Counter public latest;

    function make(uint256 start) external {
        latest = new Counter(start);
    }
}
